import type { Response } from "express";
import { GoogleGenAI } from "@google/genai";
import type {
  Browser,
  BrowserContext,
  Locator,
  Page
} from "playwright";
import path from "path";
import fs from "fs";
import os from "os";
import { execFileSync } from "child_process";
import {
  BROWSER_CATALOG,
  BROWSER_IDS,
  DEFAULT_BROWSER_ID,
  PROVIDER_CATALOG,
  normalizeBrowserId
} from "../shared/providers";
import {
  buildPersonalizedProfileBlock,
  buildPromptSetupSnapshot,
  buildTurnPrompt,
  composeScreenImageAndOcrPrompt,
  couldBeGreetingNonAnswerPrefix,
  isGreetingNonAnswer,
  parseImageDataUrl,
  sanitizeAssistantIdentityText,
  type BuildTurnPromptOptions,
  type NormalizedImageAttachment,
  type PromptSetupSnapshot
} from "../shared/interview-helpers";
import type {
  BridgeRuntimeStatus,
  BrowserId,
  ChatMessage,
  InterviewProfile,
  ProviderId
} from "../shared/types";
import { enrichScreenPrompt, extractTextFromImageBuffer } from "./ocr.service";
import { logger } from "../utils/logger";
import { getAiBridgeHeadless } from "../config/env";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  MAX_ACTIVE_BRIDGE_SESSIONS,
  doesBridgeModeConflictWithHeadless,
  isBlankOrNewTabUrl,
  isPrewarmedPageFresh,
  pickIdleSessionKeyToEvict,
  planProviderPageSelection
} from "../shared/bridge-warmup";

export class BridgeGateError extends Error {
  readonly isBridgeGate = true;
  constructor(message: string) {
    super(message);
    this.name = "BridgeGateError";
  }
}

export function getBrowserBridgeFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || "");
  if (error instanceof BridgeGateError) return message;
  if (/\b(?:EACCES|EPERM)\b/i.test(message)) {
    return "The AI browser profile is not writable. Set AI_BRIDGE_PROFILE_ROOT to a writable folder, then restart Quick Round AI.";
  }
  if (/ERR_NETWORK_ACCESS_DENIED|ERR_INTERNET_DISCONNECTED|ERR_PROXY_CONNECTION_FAILED|ENOTFOUND|ETIMEDOUT/i.test(message)) {
    return "The AI provider is unreachable from this network. Check your internet, proxy, or firewall settings, then retry.";
  }
  if (/error while loading shared libraries|cannot open shared object file/i.test(message)) {
    return "Cloud AI browser is missing Linux system libraries required by Chromium on this server. Add a GEMINI_API_KEY on the backend or save an API key in Direct API settings, or deploy the server with Docker (`npx playwright install --with-deps chromium`).";
  }
  if (/Executable doesn't exist|browserType\.launch|Failed to launch/i.test(message)) {
    return "No supported AI browser could be started. Ensure Chrome or `npx playwright install chromium` is available on the server, or save an API key in Direct API settings.";
  }
  if (/AI service runtime is temporarily unavailable/i.test(message)) {
    return "Cloud AI browser could not start on the server. Check the server logs for Chromium details, or use Direct API settings with your own API key.";
  }
  return "The AI browser could not reach a ready provider session. Check the server log, confirm the browser is signed in if needed, and try again.";
}

export function getServerFallbackGeminiKey(): string {
  return process.env.GEMINI_API_KEY?.trim() || "";
}

export interface ProviderWindowSeedState {
  chatId: string;
  setup: PromptSetupSnapshot;
  interviewSetupSeeded: boolean;
  seededAt: number;
}

interface BridgeSessionState {
  key: string;
  context: BrowserContext | null;
  ownsContext: boolean;
  activePage: Page | null;
  activeProviderId: ProviderId | null;
  providerPages: Map<ProviderId, Page>;
  pageReadyAt: Map<ProviderId, number>;
  providerWindowSeeds: Map<ProviderId, ProviderWindowSeedState>;
  busy: boolean;
  busySince: number;
  activeTurnAbort: AbortController | null;
  busyWaiters: Array<() => void>;
  prewarmTask: Promise<BridgeRuntimeStatus> | null;
  switchLock: Promise<void>;
  lastUsedAt: number;
  lastError: string | null;
}

let browser: Browser | null = null;
let sharedPersistentContext: BrowserContext | null = null;
let activeBrowserId: BrowserId = DEFAULT_BROWSER_ID;
let browserConnectionMode: string | null = null;
let activeBrowserName: string | null = null;
let browserLaunchLock: Promise<void> = Promise.resolve();
let ocrBusy = false;

interface StandbyProviderSlot {
  providerKey: ProviderId;
  context: BrowserContext;
  page: Page;
  readyAt: number;
}
let standbySlot: StandbyProviderSlot | null = null;
let standbyWarmPromise: Promise<void> | null = null;

const bridgeSessions = new Map<string, BridgeSessionState>();
const attachedProviderCloseListeners = new WeakSet<Page>();

function attachProviderPageCloseListener(
  session: BridgeSessionState,
  providerKey: ProviderId,
  page: Page
): void {
  if (attachedProviderCloseListeners.has(page)) return;
  attachedProviderCloseListeners.add(page);
  page.on("close", () => {
    for (const s of bridgeSessions.values()) {
      for (const [pid, trackedPage] of s.providerPages.entries()) {
        if (trackedPage === page) {
          s.providerPages.delete(pid);
          s.pageReadyAt.delete(pid);
          s.providerWindowSeeds.delete(pid);
        }
      }
      if (s.activePage === page) {
        s.activePage = null;
      }
    }
    void providerKey;
  });
}

function collectClaimedPagesInContext(
  activeContext: BrowserContext,
  currentSession: BridgeSessionState,
  targetProviderKey: ProviderId
): Set<Page> {
  const claimed = new Set<Page>();
  for (const s of bridgeSessions.values()) {
    if (s.context !== activeContext) continue;
    for (const [pid, page] of s.providerPages.entries()) {
      if (page.isClosed()) {
        s.providerPages.delete(pid);
        s.pageReadyAt.delete(pid);
        s.providerWindowSeeds.delete(pid);
        continue;
      }
      if (s === currentSession && pid === targetProviderKey && isBlankOrNewTabUrl(page.url())) {
        continue;
      }
      claimed.add(page);
    }
  }
  return claimed;
}

function createEmptySession(key: string): BridgeSessionState {
  return {
    key,
    context: null,
    ownsContext: false,
    activePage: null,
    activeProviderId: null,
    providerPages: new Map(),
    pageReadyAt: new Map(),
    providerWindowSeeds: new Map(),
    busy: false,
    busySince: 0,
    activeTurnAbort: null,
    busyWaiters: [],
    prewarmTask: null,
    switchLock: Promise.resolve(),
    lastUsedAt: Date.now(),
    lastError: null
  };
}

function getSession(sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY): BridgeSessionState | undefined {
  const key = sessionKey.trim() || DEFAULT_BRIDGE_SESSION_KEY;
  return bridgeSessions.get(key);
}

function getOrCreateSession(sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY): BridgeSessionState {
  const key = sessionKey.trim() || DEFAULT_BRIDGE_SESSION_KEY;
  let existing = bridgeSessions.get(key);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing;
  }

  const evictKey = pickIdleSessionKeyToEvict(
    Array.from(bridgeSessions.values()).map((s) => ({
      key: s.key,
      lastUsedAt: s.lastUsedAt,
      busy: s.busy,
      prewarming: Boolean(s.prewarmTask)
    })),
    key,
    MAX_ACTIVE_BRIDGE_SESSIONS
  );
  if (evictKey) {
    void releaseBridgeSession(evictKey);
  }

  existing = createEmptySession(key);
  bridgeSessions.set(key, existing);
  return existing;
}

const DEFAULT_BRIDGE_STALE_MS = 75_000;

export function isBridgeBusy(sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY): boolean {
  const session = getSession(sessionKey);
  if (!session || !session.busy) return false;
  if (session.busySince > 0 && Date.now() - session.busySince >= DEFAULT_BRIDGE_STALE_MS) {
    return false;
  }
  return true;
}

export function setBridgeBusy(
  val: boolean,
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  turnAbortController?: AbortController | null
): void {
  const session = getOrCreateSession(sessionKey);
  session.busy = val;
  session.lastUsedAt = Date.now();
  if (val) {
    session.busySince = Date.now();
    session.activeTurnAbort = turnAbortController ?? null;
  } else {
    session.busySince = 0;
    session.activeTurnAbort = null;
    const waiters = session.busyWaiters.splice(0);
    for (const wake of waiters) {
      try {
        wake();
      } catch {}
    }
  }
}

export async function acquireBridgeTurnSlot(
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  signal?: AbortSignal,
  options: {
    waitMs?: number;
    staleMs?: number;
    turnAbortController?: AbortController | null;
  } = {}
): Promise<boolean> {
  const waitMs = Math.max(0, options.waitMs ?? 10_000);
  const staleMs = Math.max(5_000, options.staleMs ?? DEFAULT_BRIDGE_STALE_MS);
  const deadline = Date.now() + waitMs;

  while (true) {
    if (signal?.aborted) {
      return false;
    }

    const session = getOrCreateSession(sessionKey);
    if (!session.busy) {
      setBridgeBusy(true, session.key, options.turnAbortController);
      return true;
    }

    if (session.busySince > 0 && Date.now() - session.busySince >= staleMs) {
      logger.warn("Recovering stale Browser Bridge lock", {
        sessionKey: session.key,
        ageMs: Date.now() - session.busySince
      });
      try {
        session.activeTurnAbort?.abort();
      } catch {}
      setBridgeBusy(false, session.key);
      setBridgeBusy(true, session.key, options.turnAbortController);
      return true;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        const idx = session.busyWaiters.indexOf(done);
        if (idx >= 0) session.busyWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, Math.min(remaining, 1000));
      session.busyWaiters.push(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  abortMessage = "Request aborted."
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    throw new BridgeGateError(abortMessage);
  }
  return await Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const onAbort = () => reject(new BridgeGateError(abortMessage));
      signal.addEventListener("abort", onAbort, { once: true });
    })
  ]);
}

export function isOcrBusy(): boolean {
  return ocrBusy;
}
export function setOcrBusy(val: boolean): void {
  ocrBusy = val;
}

export function getProviderWindowSeedState(
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  providerKey: ProviderId
): ProviderWindowSeedState | null {
  const session = getSession(sessionKey);
  if (!session) return null;
  const seed = session.providerWindowSeeds.get(providerKey);
  if (!seed) return null;
  const page = session.providerPages.get(providerKey);
  const origin = PROVIDER_CATALOG[providerKey]?.origin;
  try {
    if (!page || page.isClosed() || (origin && !page.url().startsWith(origin))) {
      session.providerWindowSeeds.delete(providerKey);
      return null;
    }
  } catch {
    session.providerWindowSeeds.delete(providerKey);
    return null;
  }
  return seed;
}

export function markProviderWindowSeeded(
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  providerKey: ProviderId,
  chatId: string,
  setup: PromptSetupSnapshot,
  interviewSetupSeeded = true
): void {
  const session = getOrCreateSession(sessionKey);
  const prev = session.providerWindowSeeds.get(providerKey);
  const sameChat = Boolean(prev && prev.chatId === chatId);
  session.providerWindowSeeds.set(providerKey, {
    chatId,
    setup,
    interviewSetupSeeded: interviewSetupSeeded || Boolean(sameChat && prev?.interviewSetupSeeded),
    seededAt: Date.now()
  });
}

export function clearProviderWindowSeed(
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  providerKey?: ProviderId
): void {
  const session = getSession(sessionKey);
  if (!session) return;
  if (providerKey) {
    session.providerWindowSeeds.delete(providerKey);
  } else {
    session.providerWindowSeeds.clear();
  }
}

export function getBrowserConnectionMeta(sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY) {
  const session = getSession(sessionKey);
  return {
    browserId: activeBrowserId,
    browserConnectionMode,
    activeBrowserName,
    activeProviderId: session?.activeProviderId ?? null,
    lastBridgeError: session?.lastError ?? null
  };
}

export function isHeadlessCloudEnv(): boolean {
  return process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

export function getBridgeRuntimeStatus(
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY
): BridgeRuntimeStatus {
  const session = getSession(sessionKey);
  const warmedProviders: ProviderId[] = [];
  if (session) {
    for (const [pid, page] of session.providerPages.entries()) {
      try {
        if (!page.isClosed()) warmedProviders.push(pid);
      } catch {}
    }
  }

  return {
    browserId: activeBrowserId,
    browserName: activeBrowserName || BROWSER_CATALOG[activeBrowserId].name,
    connectionMode: browserConnectionMode,
    environment: isHeadlessCloudEnv() || getAiBridgeHeadless() ? "cloud-headless" : "local-desktop",
    activeProvider: session?.activeProviderId ?? null,
    warmedProviders,
    busy: Boolean(session?.busy),
    prewarming: Boolean(session?.prewarmTask),
    ready: Boolean(session?.context && warmedProviders.length > 0),
    sessionKey: session?.key ?? (sessionKey.trim() || DEFAULT_BRIDGE_SESSION_KEY),
    error: session?.lastError ?? null
  };
}

export function getBrowserChannel(): "chrome" | "msedge" {
  const configuredBrowser = process.env.AI_BRIDGE_BROWSER?.trim().toLowerCase();
  if (configuredBrowser) {
    if (configuredBrowser === "chrome") return "chrome";
    if (configuredBrowser === "msedge" || configuredBrowser === "edge") return "msedge";
  }

  if (process.platform === "win32") {
    const registryKey =
      "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice";
    try {
      const output = execFileSync("reg.exe", ["query", registryKey, "/v", "ProgId"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      const progId = output.match(/ProgId\s+REG_SZ\s+(\S+)/i)?.[1] || "";
      if (/edge/i.test(progId)) return "msedge";
      if (/chrome/i.test(progId)) return "chrome";
    } catch {
      logger.debug("Could not detect default Windows browser; using Chrome.");
    }
  }
  return "chrome";
}

export function resolvePreferredBrowser(requested?: unknown): BrowserId {
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    return normalizeBrowserId(requested);
  }
  const envBrowser = process.env.AI_BRIDGE_BROWSER?.trim();
  if (envBrowser) return normalizeBrowserId(envBrowser);
  return DEFAULT_BROWSER_ID;
}

function firstExistingPath(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function getDefaultBrowserProfileDir(browserId: BrowserId): string | null {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");

  if (process.platform === "win32") {
    switch (browserId) {
      case "chrome":
        return path.join(localAppData, "Google", "Chrome", "User Data");
      case "edge":
        return path.join(localAppData, "Microsoft", "Edge", "User Data");
      case "brave":
        return path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data");
      case "opera":
        return path.join(appData, "Opera Software", "Opera Stable");
      case "tilion":
        return path.join(localAppData, "Tilion", "User Data");
      case "firefox": {
        const root = path.join(appData, "Mozilla", "Firefox", "Profiles");
        return findDefaultFirefoxProfile(root);
      }
      default:
        return null;
    }
  }

  if (process.platform === "darwin") {
    switch (browserId) {
      case "chrome":
        return path.join(home, "Library", "Application Support", "Google", "Chrome");
      case "edge":
        return path.join(home, "Library", "Application Support", "Microsoft Edge");
      case "brave":
        return path.join(home, "Library", "Application Support", "BraveSoftware", "Brave-Browser");
      case "opera":
        return path.join(home, "Library", "Application Support", "com.operasoftware.Opera");
      case "tilion":
        return path.join(home, "Library", "Application Support", "Tilion");
      case "firefox":
        return findDefaultFirefoxProfile(
          path.join(home, "Library", "Application Support", "Firefox", "Profiles")
        );
      default:
        return null;
    }
  }

  switch (browserId) {
    case "chrome":
      return path.join(home, ".config", "google-chrome");
    case "edge":
      return path.join(home, ".config", "microsoft-edge");
    case "brave":
      return path.join(home, ".config", "BraveSoftware", "Brave-Browser");
    case "opera":
      return path.join(home, ".config", "opera");
    case "tilion":
      return path.join(home, ".config", "tilion");
    case "firefox":
      return findDefaultFirefoxProfile(path.join(home, ".mozilla", "firefox"));
    default:
      return null;
  }
}

function findDefaultFirefoxProfile(profilesRoot: string): string | null {
  try {
    if (!fs.existsSync(profilesRoot)) return null;
    const dirs = fs
      .readdirSync(profilesRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    const preferred =
      dirs.find((d) => d.endsWith(".default-release")) ||
      dirs.find((d) => d.endsWith(".default"));
    return preferred ? path.join(profilesRoot, preferred) : null;
  } catch {
    return null;
  }
}

let projectProfileFallbackLogged = false;

function getBridgeProfileDir(browserId: BrowserId): string {
  const configuredRoot = process.env.AI_BRIDGE_PROFILE_ROOT?.trim();
  const defaultBaseDir =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".config");
  const defaultProfileDir = path.join(defaultBaseDir, "AI-Bridge", browserId);
  const projectProfileDir = path.resolve(process.cwd(), "data", "AI-Bridge", browserId);
  const candidates = configuredRoot
    ? [path.resolve(configuredRoot, browserId), defaultProfileDir, projectProfileDir]
    : [defaultProfileDir, projectProfileDir];
  let lastError: unknown = null;

  for (const profileDir of candidates) {
    try {
      fs.mkdirSync(profileDir, { recursive: true });
      fs.accessSync(profileDir, fs.constants.W_OK);
      if (!configuredRoot && profileDir === projectProfileDir && !projectProfileFallbackLogged) {
        projectProfileFallbackLogged = true;
        const code = (lastError as NodeJS.ErrnoException | null)?.code || "unknown error";
        logger.warn("Using the project-local AI browser profile because the user profile is not writable", {
          browserId,
          reason: code
        });
      }
      return profileDir;
    } catch (err) {
      lastError = err;
    }
  }

  const code = (lastError as NodeJS.ErrnoException | null)?.code || "unknown error";
  throw new Error(
    `Could not create a writable AI browser profile (${code}). Set AI_BRIDGE_PROFILE_ROOT to a writable folder.`
  );
}

function findLocalBrowserExecutable(browserId: BrowserId): string | null {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

  if (browserId === "brave") {
    return firstExistingPath([
      process.env.BRAVE_PATH,
      path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(programFilesX86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/usr/bin/brave-browser",
      "/usr/bin/brave"
    ]);
  }

  if (browserId === "opera") {
    return firstExistingPath([
      process.env.OPERA_PATH,
      path.join(localAppData, "Programs", "Opera", "opera.exe"),
      path.join(localAppData, "Programs", "Opera", "launcher.exe"),
      path.join(programFiles, "Opera", "opera.exe"),
      "/Applications/Opera.app/Contents/MacOS/Opera",
      "/usr/bin/opera"
    ]);
  }

  if (browserId === "tilion") {
    return firstExistingPath([
      process.env.TILION_PATH,
      path.join(localAppData, "Tilion", "Application", "tilion.exe"),
      path.join(localAppData, "Programs", "Tilion", "tilion.exe"),
      path.join(programFiles, "Tilion", "tilion.exe"),
      "/Applications/Tilion.app/Contents/MacOS/Tilion",
      "/usr/bin/tilion"
    ]);
  }

  if (browserId === "camoufox") {
    return firstExistingPath([
      process.env.CAMOUFOX_PATH,
      path.join(localAppData, "camoufox", "camoufox", "Cache", "camoufox.exe"),
      path.join(home, "Library", "Caches", "camoufox", "Camoufox.app", "Contents", "MacOS", "camoufox"),
      path.join(home, ".cache", "camoufox", "camoufox"),
      "/Applications/Camoufox.app/Contents/MacOS/camoufox",
      "/usr/local/bin/camoufox",
      "/usr/bin/camoufox"
    ]);
  }

  if (browserId === "firefox") {
    return firstExistingPath([
      process.env.FIREFOX_PATH,
      path.join(programFiles, "Mozilla Firefox", "firefox.exe"),
      path.join(programFilesX86, "Mozilla Firefox", "firefox.exe"),
      "/Applications/Firefox.app/Contents/MacOS/firefox",
      "/usr/bin/firefox"
    ]);
  }

  return null;
}

export function getPlaywrightBrowserSearchRoots(opts?: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homedir?: string;
}): string[] {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const home = opts?.homedir ?? os.homedir();
  const rawRoots = [
    env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    path.resolve(cwd, ".playwright-browsers"),
    path.resolve(cwd, "server", ".playwright-browsers"),
    path.resolve(__dirname, "..", ".playwright-browsers"),
    path.resolve(__dirname, "..", "..", ".playwright-browsers"),
    home ? path.join(home, ".cache", "ms-playwright") : "",
    "/opt/render/.cache/ms-playwright",
    "/opt/render/project/src/server/.playwright-browsers",
    "/opt/render/project/src/.playwright-browsers",
    "/ms-playwright",
    "/root/.cache/ms-playwright"
  ].filter(Boolean) as string[];
  return Array.from(new Set(rawRoots));
}

export function findContainerChromiumCandidates(opts?: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homedir?: string;
}): string[] {
  const env = opts?.env ?? process.env;
  const found: string[] = [];
  const pushIfExists = (candidate: string | null | undefined) => {
    if (!candidate) return;
    try {
      if (fs.existsSync(candidate) && !found.includes(candidate)) {
        found.push(candidate);
      }
    } catch {
      // Skip unreadable path
    }
  };

  pushIfExists(env.CHROME_PATH?.trim());
  pushIfExists(env.CHROMIUM_PATH?.trim());

  const roots = getPlaywrightBrowserSearchRoots(opts);
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      const entries = fs.readdirSync(root);
      for (const entry of entries) {
        if (entry.startsWith("chromium_headless_shell-")) {
          pushIfExists(path.join(root, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"));
          pushIfExists(path.join(root, entry, "chrome-headless-shell-linux", "chrome-headless-shell"));
        }
        if (entry.startsWith("chromium-")) {
          pushIfExists(path.join(root, entry, "chrome-linux64", "chrome"));
          pushIfExists(path.join(root, entry, "chrome-linux", "chrome"));
        }
      }
    } catch {
      // Skip unreadable root
    }
  }

  for (const sysBin of [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable"
  ]) {
    pushIfExists(sysBin);
  }

  return found;
}

export function findContainerChromiumExecutable(opts?: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homedir?: string;
}): string | null {
  return findContainerChromiumCandidates(opts)[0] ?? null;
}

function findPlaywrightEngineExecutable(prefix: "firefox-" | "webkit-"): string | null {
  const roots = getPlaywrightBrowserSearchRoots();
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      const entries = fs.readdirSync(root);
      for (const entry of entries) {
        if (prefix === "firefox-" && entry.startsWith("firefox-")) {
          const candidate = firstExistingPath([
            path.join(root, entry, "firefox", "firefox"),
            path.join(root, entry, "firefox", "firefox.exe")
          ]);
          if (candidate) return candidate;
        }
        if (prefix === "webkit-" && entry.startsWith("webkit-")) {
          const candidate = firstExistingPath([
            path.join(root, entry, "pw_run.sh"),
            path.join(root, entry, "minibrowser-gtk", "MiniBrowser"),
            path.join(root, entry, "Playwright.app", "Contents", "MacOS", "Playwright")
          ]);
          if (candidate) return candidate;
        }
      }
    } catch {}
  }
  return null;
}

function getUserAgentForBrowser(browserId: BrowserId): string {
  switch (browserId) {
    case "edge":
      return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
    case "opera":
      return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0";
    case "firefox":
    case "camoufox":
      return "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
    case "safari":
      return "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
    default:
      return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  }
}

export function getConfiguredBrowserDisplayName(browserId?: BrowserId): string {
  const target = browserId || activeBrowserId || resolvePreferredBrowser();
  const meta = BROWSER_CATALOG[target];
  if (isHeadlessCloudEnv()) return `${meta.shortLabel} (Cloud Headless)`;
  return meta.name;
}

export async function releaseBridgeSession(sessionKey: string): Promise<void> {
  const key = sessionKey.trim();
  if (!key) return;
  const session = bridgeSessions.get(key);
  if (!session) return;
  bridgeSessions.delete(key);

  const prevContext = session.context;
  const ownsContext = session.ownsContext;
  session.context = null;
  session.activePage = null;
  session.activeProviderId = null;
  session.providerPages.clear();
  session.pageReadyAt.clear();
  session.providerWindowSeeds.clear();

  if (ownsContext && prevContext) {
    await prevContext.close().catch(() => {});
  }
}

export async function closeBrowserBridge(): Promise<void> {
  const prevStandby = standbySlot;
  standbySlot = null;
  standbyWarmPromise = null;
  if (prevStandby) {
    await prevStandby.context.close().catch(() => {});
  }

  const prevPersistentContext = sharedPersistentContext;
  const prevBrowser = browser;
  const prevMode = browserConnectionMode;
  const existingSessions = Array.from(bridgeSessions.values());

  sharedPersistentContext = null;
  browser = null;
  browserConnectionMode = null;
  activeBrowserName = null;
  bridgeSessions.clear();

  for (const session of existingSessions) {
    const ownedCtx = session.ownsContext ? session.context : null;
    session.context = null;
    session.activePage = null;
    session.activeProviderId = null;
    session.providerPages.clear();
    session.pageReadyAt.clear();
    session.providerWindowSeeds.clear();
    if (ownedCtx) {
      await ownedCtx.close().catch(() => {});
    }
  }

  if (prevMode === "cdp" && prevBrowser) {
    await prevBrowser.close().catch(() => {});
    return;
  }
  if (prevPersistentContext) {
    await prevPersistentContext.close().catch(() => {});
  }
  if (prevBrowser) {
    await prevBrowser.close().catch(() => {});
  }
}

export const PROVIDER_SELECTORS: Record<
  ProviderId,
  { prompt: string[]; send: string[]; response: string }
> = {
  gemini: {
    prompt: [
      "rich-textarea .ql-editor",
      'rich-textarea [contenteditable="true"]',
      "div.ql-editor",
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea"
    ],
    send: [
      'button[aria-label*="Send" i]',
      "button.send-button",
      'button[data-test-id="send-button"]'
    ],
    response:
      'message-content, .message-content, .model-response-text, [data-message-author-role="model"]'
  },
  chatgpt: {
    prompt: [
      "#prompt-textarea",
      "#mobile-composer-prompt",
      'textarea[data-id="root"]',
      'div[contenteditable="true"][data-placeholder]',
      'div[contenteditable="true"][role="textbox"]',
      "textarea"
    ],
    send: [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[data-testid="fruitjuice-send-button"]'
    ],
    response:
      '[data-message-author-role="assistant"], [data-assistant-markdown-root], [data-assistant-markdown], div.markdown, .agent-turn'
  },
  deepseek: {
    prompt: [
      "textarea#chat-input",
      'textarea[placeholder*="DeepSeek" i]',
      'textarea[placeholder*="Message" i]',
      'div[contenteditable="true"][role="textbox"]',
      "textarea"
    ],
    send: [
      'button[aria-label*="Send" i]',
      'div[role="button"][aria-disabled="false"]',
      'button[type="submit"]'
    ],
    response: '.ds-markdown, .ds-markdown--block, [class*="ds-markdown"]'
  },
  claude: {
    prompt: [
      'div[contenteditable="true"].ProseMirror',
      'div[contenteditable="true"][role="textbox"]',
      'fieldset div[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder]',
      "textarea"
    ],
    send: ['button[aria-label*="Send" i]', 'button[data-testid="send-button"]'],
    response: '[data-testid="chat-message-content"], .font-claude-message, div.prose'
  },
  duckai: {
    prompt: [
      'textarea[placeholder*="Ask anything" i]',
      'textarea[placeholder*="privately" i]',
      "textarea"
    ],
    send: ['button[aria-label="Ask"]', 'button[aria-label*="Send" i]', 'button[type="submit"]'],
    response:
      '[data-testid="ChatsList"] [class*="markdown"], [data-testid="ChatsList"] .prose, [data-testid="assistant-message"], div[data-message-author="assistant"]'
  },
  deepai: {
    prompt: [
      "#persistentChatbox",
      "textarea.chatbox",
      'textarea[placeholder*="Message AI Chat" i]',
      'textarea[placeholder*="Chat with AI" i]',
      'textarea[placeholder*="Ask" i]',
      "textarea"
    ],
    send: ["#chatSubmitButton", 'button[aria-label*="Send" i]', "button.send-button", 'button[type="submit"]'],
    response: '.markdownContainer, .outputBox, [data-testid="assistant-message"]'
  },
  perplexity: {
    prompt: [
      'div.composer-editable[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[placeholder*="Ask" i]',
      "textarea"
    ],
    send: ['button[aria-label="Submit"]', 'button[aria-label*="Send" i]', 'button[type="submit"]'],
    response: '.prose, [data-testid*="answer"]'
  }
};

async function cdpMatchesBrowser(cdpUrl: string, targetBrowser: BrowserId): Promise<boolean> {
  if (process.env.AI_BRIDGE_CDP_URL && cdpUrl === process.env.AI_BRIDGE_CDP_URL) {
    return true;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 350);
    const res = await fetch(`${cdpUrl.replace(/\/$/, "")}/json/version`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return false;
    const info = (await res.json().catch(() => ({}))) as { Browser?: string };
    const ua = String(info.Browser || "").toLowerCase();
    if (targetBrowser === "edge") return ua.includes("edg");
    if (targetBrowser === "brave") return ua.includes("brave");
    if (targetBrowser === "opera") return ua.includes("opr") || ua.includes("opera");
    if (targetBrowser === "tilion") return ua.includes("tilion");
    return ua.includes("chrome") && !ua.includes("edg") && !ua.includes("opr");
  } catch {
    return false;
  }
}

async function launchSingleBrowserBackend(
  targetBrowser: BrowserId,
  allowGenericChromiumFallback = false
): Promise<boolean> {
  const { chromium, firefox, webkit } = await import("playwright");
  const meta = BROWSER_CATALOG[targetBrowser];
  const headlessBg = isHeadlessCloudEnv() || getAiBridgeHeadless();
  const profileMode = (process.env.AI_BRIDGE_PROFILE_MODE || "persistent").trim().toLowerCase();
  const explicitCdpUrl = process.env.AI_BRIDGE_CDP_URL?.trim();

  // 1. CDP check: probe only if visible mode is requested OR AI_BRIDGE_CDP_URL is explicitly configured
  if (meta.engine === "chromium" && (!headlessBg || explicitCdpUrl)) {
    const cdpCandidates = (
      explicitCdpUrl
        ? [explicitCdpUrl]
        : ["http://127.0.0.1:9222", "http://127.0.0.1:9223"]
    ).filter(Boolean);

    for (const cdpUrl of cdpCandidates) {
      try {
        const matches = await cdpMatchesBrowser(cdpUrl, targetBrowser);
        if (!matches) continue;
        browser = await chromium.connectOverCDP(cdpUrl, { timeout: 1200 });
        sharedPersistentContext = browser.contexts()[0] || (await browser.newContext());
        browserConnectionMode = "cdp";
        activeBrowserName = `${meta.name} (Active Browser)`;
        activeBrowserId = targetBrowser;
        logger.info("Connected to active browser via CDP", { cdpUrl, browser: targetBrowser });
        return true;
      } catch {
        // Try next CDP candidate
      }
    }
  }

  // 2. Silent Background Browser Mode (Default on BOTH Cloud & Local Desktop — zero visible window/focus steal)
  if (headlessBg) {
    if (meta.engine === "firefox") {
      const ffExec = findPlaywrightEngineExecutable("firefox-") || findLocalBrowserExecutable(targetBrowser);
      if (ffExec) {
        try {
          browser = await firefox.launch({ executablePath: ffExec, headless: true });
          sharedPersistentContext = null;
          browserConnectionMode = isHeadlessCloudEnv() ? "cloud-headless" : "background-headless";
          activeBrowserName = `${meta.shortLabel} (Background)`;
          activeBrowserId = targetBrowser;
          return true;
        } catch {
          return false;
        }
      }
      if (!allowGenericChromiumFallback) return false;
    } else if (meta.engine === "webkit") {
      const wkExec = findPlaywrightEngineExecutable("webkit-");
      if (wkExec || process.platform === "darwin") {
        try {
          browser = await webkit.launch({ headless: true });
          sharedPersistentContext = null;
          browserConnectionMode = isHeadlessCloudEnv() ? "cloud-headless" : "background-headless";
          activeBrowserName = `${meta.shortLabel} (Background)`;
          activeBrowserId = targetBrowser;
          return true;
        } catch {
          return false;
        }
      }
      if (!allowGenericChromiumFallback) return false;
    }

    const cloudEnv = isHeadlessCloudEnv();
    const containerCandidates = findContainerChromiumCandidates();
    const channel =
      !cloudEnv && targetBrowser === "edge"
        ? "msedge"
        : !cloudEnv && targetBrowser === "chrome"
          ? "chrome"
          : undefined;
    const customExec = cloudEnv ? containerCandidates[0] ?? null : findLocalBrowserExecutable(targetBrowser);

    if (!cloudEnv && !customExec && !channel && !allowGenericChromiumFallback) {
      return false;
    }

    const launchArgs = [
      ...(cloudEnv
        ? [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-default-apps",
            "--mute-audio",
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling"
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled"
    ];

    const execAttempts: Array<{ executablePath?: string; channel?: string }> = [];
    if (customExec) {
      execAttempts.push({ executablePath: customExec });
    } else if (channel) {
      execAttempts.push({ channel });
    }
    if (cloudEnv || allowGenericChromiumFallback) {
      for (const candidatePath of containerCandidates) {
        if (candidatePath !== customExec) {
          execAttempts.push({ executablePath: candidatePath });
        }
      }
      if (execAttempts.length === 0 || allowGenericChromiumFallback) {
        execAttempts.push({});
      }
    }

    let lastChromiumErr: unknown = null;
    for (let idx = 0; idx < execAttempts.length; idx++) {
      const targetOpts = execAttempts[idx];
      try {
        browser = await chromium.launch({
          ...(targetOpts.executablePath ? { executablePath: targetOpts.executablePath } : {}),
          ...(targetOpts.channel ? { channel: targetOpts.channel } : {}),
          headless: true,
          args: launchArgs,
          ignoreDefaultArgs: ["--enable-automation"]
        });
        sharedPersistentContext = null;
        const usedFallback = idx > 0 || (cloudEnv && targetBrowser !== "chrome");
        browserConnectionMode = cloudEnv
          ? usedFallback
            ? "cloud-fallback"
            : "cloud-headless"
          : "background-headless";
        activeBrowserName = cloudEnv
          ? usedFallback
            ? `${meta.shortLabel} (Cloud Headless Fallback)`
            : "Chrome (Cloud Headless)"
          : idx > 0
            ? `${meta.shortLabel} (Background Chromium)`
            : `${meta.shortLabel} (Background)`;
        activeBrowserId = targetBrowser;
        return true;
      } catch (err) {
        lastChromiumErr = err;
        logger.warn("Headless Chromium launch attempt failed", {
          browser: targetBrowser,
          executablePath: targetOpts.executablePath || targetOpts.channel || "playwright-default",
          error: err instanceof Error ? err.message.split("\n")[0] : String(err)
        });
      }
    }

    if (lastChromiumErr instanceof Error) {
      throw lastChromiumErr;
    }
    return false;
  }

  // 3. Explicit Visible Local Desktop Mode (only when AI_BRIDGE_HEADLESS=false)
  const bridgeProfileDir = getBridgeProfileDir(targetBrowser);
  const realProfileDir =
    profileMode === "isolated" ? null : getDefaultBrowserProfileDir(targetBrowser);
  const stealthArgs = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--start-maximized"
  ];

  if (meta.engine === "firefox") {
    const localExec = findLocalBrowserExecutable(targetBrowser);
    if (!localExec && targetBrowser === "camoufox") return false;
    const targetDirs = [realProfileDir, bridgeProfileDir].filter(Boolean) as string[];
    for (let i = 0; i < targetDirs.length; i++) {
      const profileDir = targetDirs[i];
      if (i === 0 && realProfileDir && !fs.existsSync(profileDir)) continue;
      try {
        sharedPersistentContext = await firefox.launchPersistentContext(profileDir, {
          ...(localExec ? { executablePath: localExec } : {}),
          headless: false
        });
        browserConnectionMode =
          profileDir === realProfileDir
            ? "default-profile"
            : localExec
              ? "desktop-custom"
              : "bridge-profile";
        activeBrowserName = meta.name;
        activeBrowserId = targetBrowser;
        return true;
      } catch (err) {
        logger.debug("Firefox/Camoufox profile launch attempt skipped", {
          browser: targetBrowser,
          reason: err instanceof Error ? err.message.split("\n")[0] : String(err)
        });
      }
    }
    return false;
  }

  if (meta.engine === "webkit") {
    try {
      sharedPersistentContext = await webkit.launchPersistentContext(bridgeProfileDir, {
        headless: false,
        userAgent: getUserAgentForBrowser("safari")
      });
      browserConnectionMode = "bridge-profile";
      activeBrowserName =
        process.platform === "darwin" ? "Apple Safari (WebKit Bridge)" : "Safari WebKit Engine";
      activeBrowserId = targetBrowser;
      return true;
    } catch {
      return false;
    }
  }

  const channel = targetBrowser === "edge" ? "msedge" : targetBrowser === "chrome" ? "chrome" : undefined;
  const customExec = findLocalBrowserExecutable(targetBrowser);
  if (!customExec && !channel && !allowGenericChromiumFallback) {
    return false;
  }
  const launchBase = {
    ...(customExec ? { executablePath: customExec } : channel ? { channel } : {}),
    headless: false,
    args: stealthArgs,
    ignoreDefaultArgs: ["--enable-automation"]
  };

  if (realProfileDir && fs.existsSync(realProfileDir)) {
    try {
      sharedPersistentContext = await chromium.launchPersistentContext(realProfileDir, launchBase);
      browserConnectionMode = "default-profile";
      activeBrowserName = meta.name;
      activeBrowserId = targetBrowser;
    } catch {
      // Fall back to isolated bridge profile for this browser
    }
  }

  if (!sharedPersistentContext) {
    try {
      sharedPersistentContext = await chromium.launchPersistentContext(bridgeProfileDir, launchBase);
      browserConnectionMode = customExec ? "desktop-custom" : "bridge-profile";
      activeBrowserName = meta.name;
      activeBrowserId = targetBrowser;
    } catch {
      if (allowGenericChromiumFallback) {
        try {
          sharedPersistentContext = await chromium.launchPersistentContext(bridgeProfileDir, {
            headless: false,
            args: ["--disable-blink-features=AutomationControlled"],
            ignoreDefaultArgs: ["--enable-automation"]
          });
          browserConnectionMode = "bridge-profile";
          activeBrowserName = `${meta.shortLabel} (Chromium Fallback)`;
          activeBrowserId = targetBrowser;
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }
  }

  if (!sharedPersistentContext) return false;

  await sharedPersistentContext
    .addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    })
    .catch(() => {});
  return true;
}

async function launchBrowserBackend(targetBrowser: BrowserId): Promise<void> {
  const orderedBrowsers: BrowserId[] = isHeadlessCloudEnv()
    ? [targetBrowser, ...(["chrome", "firefox", "webkit"] as BrowserId[]).filter((b) => b !== targetBrowser)]
    : [targetBrowser, ...BROWSER_IDS.filter((bid) => bid !== targetBrowser)];
  let lastLaunchError: unknown = null;

  for (const candidate of orderedBrowsers) {
    try {
      const ok = await launchSingleBrowserBackend(candidate, false);
      if (ok && (browser || sharedPersistentContext)) {
        if (candidate !== targetBrowser) {
          logger.debug("Browser fallback succeeded silently", {
            requested: targetBrowser,
            active: candidate
          });
        }
        return;
      }
    } catch (err) {
      lastLaunchError = err;
      logger.warn("Browser candidate could not start", {
        browser: candidate,
        reason: err instanceof Error ? err.message.split("\n")[0] : String(err)
      });
    }
  }

  try {
    const fallbackOk = await launchSingleBrowserBackend(targetBrowser, true);
    if (fallbackOk && (browser || sharedPersistentContext)) return;
  } catch (err) {
    lastLaunchError = err;
  }

  if (lastLaunchError instanceof Error) throw lastLaunchError;
  throw new Error("AI service runtime is temporarily unavailable. Please try again in a moment.");
}

async function ensureBrowserBackendLocked(targetBrowser: BrowserId): Promise<void> {
  const wantHeadless = isHeadlessCloudEnv() || getAiBridgeHeadless();
  const modeConflict = doesBridgeModeConflictWithHeadless(browserConnectionMode, wantHeadless);

  if (!modeConflict) {
    if (sharedPersistentContext && activeBrowserId === targetBrowser) return;
    if (browser && browser.isConnected() && activeBrowserId === targetBrowser) return;
  }

  if ((browser || sharedPersistentContext) && (activeBrowserId !== targetBrowser || modeConflict)) {
    await closeBrowserBridge();
  }

  if (!browser && !sharedPersistentContext) {
    await launchBrowserBackend(targetBrowser);
    const launchedBrowser = browser as Browser | null;
    if (launchedBrowser) {
      launchedBrowser.on("disconnected", () => {
        if (browser === launchedBrowser) {
          browser = null;
          sharedPersistentContext = null;
          browserConnectionMode = null;
          activeBrowserName = null;
          for (const s of bridgeSessions.values()) {
            s.context = null;
            s.activePage = null;
            s.providerPages.clear();
            s.pageReadyAt.clear();
            s.providerWindowSeeds.clear();
          }
        }
      });
    }
    const launchedCtx = sharedPersistentContext as BrowserContext | null;
    if (launchedCtx) {
      launchedCtx.on("close", () => {
        if (sharedPersistentContext === launchedCtx) {
          sharedPersistentContext = null;
          browser = null;
          browserConnectionMode = null;
          activeBrowserName = null;
          for (const s of bridgeSessions.values()) {
            if (s.context === launchedCtx) {
              s.context = null;
              s.activePage = null;
              s.providerPages.clear();
              s.pageReadyAt.clear();
              s.providerWindowSeeds.clear();
            }
          }
        }
      });
    }
  }
}

async function ensureBrowserBackend(targetBrowser: BrowserId): Promise<void> {
  const task = browserLaunchLock.then(
    () => ensureBrowserBackendLocked(targetBrowser),
    () => ensureBrowserBackendLocked(targetBrowser)
  );
  browserLaunchLock = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

const cloudTrimmedContexts = new WeakSet<BrowserContext>();
const CLOUD_BLOCKED_AD_HOST_RE =
  /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.com|amazon-adsystem\.com|criteo\.com|criteo\.net|pubmatic\.com|rubiconproject\.com|openx\.net|taboola\.com|outbrain\.com|scorecardresearch\.com|quantserve\.com|googletagmanager\.com|google-analytics\.com|connect\.facebook\.net|alb\.reddit\.com|redditstatic\.com|clarity\.ms|hotjar\.com|adsrvr\.org|bidswitch\.net|casalemedia\.com|adnxs\.com|omtrdc\.net|amplitude\.com|mixpanel\.com|intercom\.io|ecs\.us-east-2\.on\.aws)$/i;

async function installCloudContextResourceTrim(ctx: BrowserContext): Promise<void> {
  const headlessBg = isHeadlessCloudEnv() || getAiBridgeHeadless();
  if (!headlessBg || cloudTrimmedContexts.has(ctx)) return;
  cloudTrimmedContexts.add(ctx);
  await ctx
    .route("**/*", (route) => {
      try {
        const req = route.request();
        const type = req.resourceType();
        if (type === "media" || type === "font") {
          return route.abort();
        }
        const rawUrl = req.url();
        const parsed = new URL(rawUrl);
        if (
          CLOUD_BLOCKED_AD_HOST_RE.test(parsed.hostname) ||
          (parsed.hostname === "www.facebook.com" && parsed.pathname.startsWith("/tr")) ||
          rawUrl.includes("thrad-placement-proxy")
        ) {
          return route.abort();
        }
      } catch {
        // Fall through
      }
      return route.continue();
    })
    .catch(() => {});
}

const STANDBY_MAX_AGE_MS = 5 * 60_000;

async function createIsolatedProviderContext(targetBrowser: BrowserId): Promise<BrowserContext> {
  if (!browser) {
    throw new Error(`Could not initialize ${BROWSER_CATALOG[targetBrowser].name} browser session.`);
  }
  const isolatedContext = await browser.newContext({
    userAgent: getUserAgentForBrowser(targetBrowser),
    viewport: { width: 1280, height: 800 }
  });
  await installCloudContextResourceTrim(isolatedContext);
  await isolatedContext
    .addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    })
    .catch(() => {});
  return isolatedContext;
}

function bindIsolatedContextCleanup(session: BridgeSessionState, isolatedContext: BrowserContext): void {
  isolatedContext.on("close", () => {
    if (session.context === isolatedContext) {
      session.context = null;
      session.activePage = null;
      session.providerPages.clear();
      session.pageReadyAt.clear();
      session.providerWindowSeeds.clear();
    }
  });
}

function claimStandbyDeepAiSlot(session: BridgeSessionState): boolean {
  const slot = standbySlot;
  if (!slot) return false;
  if (Date.now() - slot.readyAt > STANDBY_MAX_AGE_MS) {
    standbySlot = null;
    void slot.context.close().catch(() => {});
    return false;
  }
  try {
    if (slot.page.isClosed()) {
      standbySlot = null;
      void slot.context.close().catch(() => {});
      return false;
    }
    slot.context.pages();
  } catch {
    standbySlot = null;
    return false;
  }

  standbySlot = null;
  session.context = slot.context;
  session.ownsContext = true;
  session.activePage = slot.page;
  session.activeProviderId = slot.providerKey;
  session.providerPages.set(slot.providerKey, slot.page);
  session.pageReadyAt.set(slot.providerKey, slot.readyAt);
  session.lastError = null;
  bindIsolatedContextCleanup(session, slot.context);
  attachProviderPageCloseListener(session, slot.providerKey, slot.page);
  return true;
}

export async function prewarmBootStandbyBridge(): Promise<void> {
  if (standbySlot && Date.now() - standbySlot.readyAt <= STANDBY_MAX_AGE_MS) {
    try {
      if (!standbySlot.page.isClosed()) return;
    } catch {}
    standbySlot = null;
  }
  if (standbyWarmPromise) return standbyWarmPromise;

  standbyWarmPromise = (async () => {
    let tempCtx: BrowserContext | null = null;
    try {
      const targetBrowser = resolvePreferredBrowser();
      await ensureBrowserBackend(targetBrowser);
      if (sharedPersistentContext) return;
      tempCtx = await createIsolatedProviderContext(targetBrowser);
      const page = await tempCtx.newPage();
      const navTimeoutMs = isHeadlessCloudEnv() ? 18000 : 25000;
      await page.goto(PROVIDER_CATALOG.deepai.url, {
        waitUntil: "domcontentloaded",
        timeout: navTimeoutMs
      });
      await dismissProviderPopupsFast(page, "deepai");
      await installDomHelpers(page);
      let ready = await isPromptReadyFast(page, PROVIDER_SELECTORS.deepai.prompt);
      if (!ready) {
        await page
          .locator(PROVIDER_SELECTORS.deepai.prompt.join(", "))
          .first()
          .waitFor({ state: "visible", timeout: 4500 })
          .catch(() => {});
        await dismissProviderPopupsFast(page, "deepai");
        ready = await isPromptReadyFast(page, PROVIDER_SELECTORS.deepai.prompt);
      }
      if (!ready || page.isClosed()) {
        await tempCtx.close().catch(() => {});
        return;
      }
      const readyCtx = tempCtx;
      tempCtx = null;
      const slotRef: StandbyProviderSlot = {
        providerKey: "deepai",
        context: readyCtx,
        page,
        readyAt: Date.now()
      };
      standbySlot = slotRef;
      page.on("close", () => {
        if (standbySlot === slotRef) standbySlot = null;
      });
      readyCtx.on("close", () => {
        if (standbySlot === slotRef) standbySlot = null;
      });
      logger.debug("Boot standby DeepAI browser tab warmed and ready");
    } catch (err) {
      if (tempCtx) await tempCtx.close().catch(() => {});
      logger.debug("Boot standby DeepAI warmup skipped", {
        reason: err instanceof Error ? err.message.split("\n")[0] : String(err)
      });
    } finally {
      standbyWarmPromise = null;
    }
  })();

  return standbyWarmPromise;
}

export function scheduleBootBrowserPrewarm(delayMs = 350): void {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  if (standbySlot || standbyWarmPromise) return;
  const timer = setTimeout(() => {
    void prewarmBootStandbyBridge();
  }, Math.max(0, delayMs));
  timer.unref();
}

async function ensureSessionContext(
  session: BridgeSessionState,
  targetBrowser: BrowserId,
  signal?: AbortSignal
): Promise<BrowserContext> {
  await ensureBrowserBackend(targetBrowser);

  if (sharedPersistentContext) {
    session.context = sharedPersistentContext;
    session.ownsContext = false;
    return sharedPersistentContext;
  }

  if (session.context) {
    try {
      // Verify context still alive
      session.context.pages();
      return session.context;
    } catch {
      session.context = null;
      session.activePage = null;
      session.providerPages.clear();
      session.pageReadyAt.clear();
      session.providerWindowSeeds.clear();
    }
  }

  // If boot standby warmup is nearly done and this session uses the default browser, wait briefly to adopt its warm tab instead of competing.
  if (standbyWarmPromise && targetBrowser === resolvePreferredBrowser()) {
    await Promise.race([
      standbyWarmPromise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 4500)),
      ...(signal
        ? [
            new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            })
          ]
        : [])
    ]);
  }

  if (!signal?.aborted && targetBrowser === resolvePreferredBrowser() && claimStandbyDeepAiSlot(session)) {
    return session.context!;
  }

  if (!browser || !browser.isConnected()) {
    await ensureBrowserBackend(targetBrowser);
  }
  if (!browser) {
    throw new Error(`Could not initialize ${BROWSER_CATALOG[targetBrowser].name} browser session.`);
  }

  const isolatedContext = await createIsolatedProviderContext(targetBrowser);
  bindIsolatedContextCleanup(session, isolatedContext);

  session.context = isolatedContext;
  session.ownsContext = true;
  return isolatedContext;
}

async function installDomHelpers(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const w = window as unknown as {
        __aiBridgeObserverInstalled?: boolean;
        __aiBridgeLastMutationTs?: number;
      };
      if (w.__aiBridgeObserverInstalled) return;
      w.__aiBridgeLastMutationTs = performance.now();
      const observer = new MutationObserver(() => {
        w.__aiBridgeLastMutationTs = performance.now();
      });
      if (document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true
        });
      }
      w.__aiBridgeObserverInstalled = true;
    })
    .catch(() => {});
}

async function dismissProviderPopupsFast(page: Page, providerKey: ProviderId): Promise<void> {
  try {
    await page
      .evaluate((pKey) => {
        const specificIds =
          pKey === "deepai"
            ? ["chat-memory-close", "close-social", "privacy-modal-close-btn"]
            : [];
        for (const id of specificIds) {
          const el = document.getElementById(id) as HTMLElement | null;
          if (el && el.offsetParent !== null) {
            el.click();
          }
        }
        const closeSelectors = [
          'button[aria-label="Close"]',
          'button[aria-label="Dismiss"]',
          'button[aria-label="Dismiss announcement"]'
        ];
        for (const sel of closeSelectors) {
          const btns = document.querySelectorAll(sel);
          for (const btn of Array.from(btns).slice(0, 3)) {
            const h = btn as HTMLElement;
            if (h.offsetParent !== null) {
              h.click();
            }
          }
        }
        const buttons = document.querySelectorAll("button");
        for (const btn of Array.from(buttons).slice(0, 40)) {
          const label = (btn.textContent || "").trim();
          if (/^(?:Stay logged out|Maybe later)$/i.test(label) && btn.offsetParent !== null) {
            btn.click();
          }
        }
      }, providerKey)
      .catch(() => {});
  } catch {
    // Ignore popup dismissal failures
  }
}

async function isPromptReadyFast(page: Page, selectors: string[]): Promise<boolean> {
  try {
    return await page.evaluate((selList) => {
      for (const sel of selList) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          !(el as HTMLTextAreaElement).disabled &&
          el.getAttribute("aria-disabled") !== "true"
        ) {
          return true;
        }
      }
      return false;
    }, selectors);
  } catch {
    return false;
  }
}

async function prepareProviderPageReady(
  page: Page,
  providerKey: ProviderId,
  session: BridgeSessionState
): Promise<boolean> {
  const selectors = PROVIDER_SELECTORS[providerKey];
  await dismissProviderPopupsFast(page, providerKey);
  await installDomHelpers(page);
  const ready = await isPromptReadyFast(page, selectors.prompt);
  if (ready) {
    session.pageReadyAt.set(providerKey, Date.now());
    session.lastError = null;
    // Focus prompt box once so DeepAI composer handlers are fully warmed
    await page
      .evaluate((selList) => {
        for (const sel of selList) {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (el && el.offsetParent !== null) {
            el.focus();
            break;
          }
        }
      }, selectors.prompt)
      .catch(() => {});
  } else {
    session.pageReadyAt.delete(providerKey);
  }
  return ready;
}

async function startFreshProviderChat(page: Page, providerKey: ProviderId): Promise<void> {
  const provider = PROVIDER_CATALOG[providerKey];
  const selectors = PROVIDER_SELECTORS[providerKey];
  let clearedInPlace = false;

  try {
    const newChatBtn = page
      .locator(
        'button[aria-label*="New chat" i], a[aria-label*="New chat" i], [data-testid*="new-chat" i], button:has-text("New Chat"), button:has-text("New chat")'
      )
      .first();
    if (await newChatBtn.isVisible().catch(() => false)) {
      await newChatBtn.click({ timeout: 500 }).catch(() => {});
      await page.waitForTimeout(160);
      const remainingResponses = await page
        .evaluate((sel) => document.querySelectorAll(sel).length, selectors.response)
        .catch(() => 1);
      clearedInPlace = remainingResponses === 0;
    }
  } catch {}

  if (!clearedInPlace) {
    await page
      .goto(provider.url, { waitUntil: "domcontentloaded", timeout: 45000 })
      .catch(() => {});
  }
  await page
    .locator(selectors.prompt.join(", "))
    .first()
    .waitFor({ state: "visible", timeout: 6000 })
    .catch(() => {});
}

async function getProviderPageLocked(
  providerKey: ProviderId,
  requestedBrowser?: BrowserId,
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  options: { startFreshChat?: boolean; forceNewTab?: boolean; signal?: AbortSignal } = {}
): Promise<Page> {
  const targetBrowser = resolvePreferredBrowser(requestedBrowser);
  const provider = PROVIDER_CATALOG[providerKey];
  const selectors = PROVIDER_SELECTORS[providerKey];
  const session = getOrCreateSession(sessionKey);
  const silentBg = isHeadlessCloudEnv() || getAiBridgeHeadless();
  const navTimeoutMs = isHeadlessCloudEnv() ? 22000 : 45000;

  session.lastError = null;
  const activeContext = await raceWithAbort(
    ensureSessionContext(session, targetBrowser, options.signal),
    options.signal
  );
  session.activeProviderId = providerKey;

  if (options.forceNewTab) {
    const prevPage = session.providerPages.get(providerKey);
    session.providerPages.delete(providerKey);
    session.pageReadyAt.delete(providerKey);
    session.providerWindowSeeds.delete(providerKey);
    if (session.activePage === prevPage) {
      session.activePage = null;
    }
    if (prevPage && !prevPage.isClosed()) {
      await prevPage.close().catch(() => {});
    }
  } else {
    const targetPage = session.providerPages.get(providerKey);
    if (targetPage && !targetPage.isClosed() && targetPage.url().startsWith(provider.origin)) {
      session.activePage = targetPage;
      if (!silentBg) {
        await session.activePage.bringToFront().catch(() => {});
      }
      if (options.startFreshChat) {
        session.providerWindowSeeds.delete(providerKey);
        session.pageReadyAt.delete(providerKey);
        await raceWithAbort(startFreshProviderChat(session.activePage, providerKey), options.signal);
        await raceWithAbort(
          prepareProviderPageReady(session.activePage, providerKey, session),
          options.signal
        );
        return session.activePage;
      }
      const readyFast = await isPromptReadyFast(session.activePage, selectors.prompt);
      if (readyFast) {
        await installDomHelpers(session.activePage);
        session.pageReadyAt.set(providerKey, Date.now());
        return session.activePage;
      }

      const gate = await detectImmediateDomGate(session.activePage, providerKey);
      if (!gate) {
        session.providerWindowSeeds.delete(providerKey);
        await raceWithAbort(
          session.activePage
            .goto(provider.url, { waitUntil: "domcontentloaded", timeout: navTimeoutMs })
            .catch(() => {}),
          options.signal
        );
        if (!(await isPromptReadyFast(session.activePage, selectors.prompt))) {
          const earlyGate = await detectImmediateDomGate(session.activePage, providerKey);
          if (!earlyGate) {
            await raceWithAbort(
              session.activePage
                .locator(selectors.prompt.join(", "))
                .first()
                .waitFor({ state: "visible", timeout: 6000 })
                .catch(() => {}),
              options.signal
            );
          }
        }
        await prepareProviderPageReady(session.activePage, providerKey, session);
      }
      return session.activePage;
    }
  }

  // On memory-constrained cloud containers, close idle non-target provider pages when opening a fresh tab
  if (isHeadlessCloudEnv()) {
    for (const [otherPid, otherPage] of Array.from(session.providerPages.entries())) {
      if (otherPid === providerKey) continue;
      if (session.providerPages.size >= 2 && !otherPage.isClosed()) {
        session.providerPages.delete(otherPid);
        session.pageReadyAt.delete(otherPid);
        session.providerWindowSeeds.delete(otherPid);
        await otherPage.close().catch(() => {});
      }
    }
  }

  const claimedPages = collectClaimedPagesInContext(activeContext, session, providerKey);
  const openPages = activeContext.pages();
  const plan = planProviderPageSelection(
    openPages.map((p) => ({
      page: p,
      url: p.url(),
      closed: p.isClosed(),
      claimed: claimedPages.has(p)
    })),
    provider.origin,
    {
      allowExistingOrigin: !options.forceNewTab && !session.ownsContext,
      closeExtraBlankPages: browserConnectionMode !== "cdp"
    }
  );

  // Close any stray/unused about:blank or newtab tabs concurrently without blocking navigation.
  const closeExtraBlanksTask =
    plan.blankPagesToClose.length > 0
      ? Promise.allSettled(plan.blankPagesToClose.map((p) => p.close().catch(() => {})))
      : null;

  if (!options.forceNewTab && plan.action === "reuse-origin" && plan.page) {
    session.activePage = plan.page;
    session.providerPages.set(providerKey, plan.page);
    attachProviderPageCloseListener(session, providerKey, plan.page);
    if (!silentBg) {
      await session.activePage.bringToFront().catch(() => {});
    }
    if (options.startFreshChat) {
      session.providerWindowSeeds.delete(providerKey);
      await raceWithAbort(startFreshProviderChat(session.activePage, providerKey), options.signal);
    }
    if (closeExtraBlanksTask) await closeExtraBlanksTask;
    await raceWithAbort(
      prepareProviderPageReady(session.activePage, providerKey, session),
      options.signal
    );
    return session.activePage;
  }

  if (!options.forceNewTab && plan.action === "reuse-blank" && plan.page) {
    session.activePage = plan.page;
    session.providerPages.set(providerKey, plan.page);
    attachProviderPageCloseListener(session, providerKey, plan.page);
  } else {
    const page = await raceWithAbort(activeContext.newPage(), options.signal);
    attachProviderPageCloseListener(session, providerKey, page);
    session.activePage = page;
    session.providerPages.set(providerKey, page);
  }

  if (!silentBg) {
    await session.activePage.bringToFront().catch(() => {});
  }

  // Strict Selected-Tool Isolation: navigate ONLY to the exact provider URL on the single active tab
  session.providerWindowSeeds.delete(providerKey);
  await raceWithAbort(
    session.activePage.goto(provider.url, { waitUntil: "domcontentloaded", timeout: navTimeoutMs }),
    options.signal
  );
  if (closeExtraBlanksTask) {
    await closeExtraBlanksTask;
  }
  if (!(await isPromptReadyFast(session.activePage, selectors.prompt))) {
    const earlyGate = await detectImmediateDomGate(session.activePage, providerKey);
    if (!earlyGate) {
      await raceWithAbort(
        session.activePage
          .locator(selectors.prompt.join(", "))
          .first()
          .waitFor({ state: "visible", timeout: 6000 })
          .catch(() => {}),
        options.signal
      );
    }
  }

  await prepareProviderPageReady(session.activePage, providerKey, session);
  return session.activePage;
}

export async function getProviderPage(
  providerKey: ProviderId,
  requestedBrowser?: BrowserId,
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  options: { startFreshChat?: boolean; forceNewTab?: boolean; signal?: AbortSignal } = {}
): Promise<Page> {
  const session = getOrCreateSession(sessionKey);
  const task = session.switchLock.then(
    () => getProviderPageLocked(providerKey, requestedBrowser, session.key, options),
    () => getProviderPageLocked(providerKey, requestedBrowser, session.key, options)
  );
  session.switchLock = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

export async function prewarmBrowserBridge(
  providerKey: ProviderId,
  requestedBrowser?: BrowserId,
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY
): Promise<BridgeRuntimeStatus> {
  const session = getOrCreateSession(sessionKey);
  if (session.prewarmTask) {
    return session.prewarmTask;
  }

  session.prewarmTask = (async () => {
    if (session.busy) {
      return getBridgeRuntimeStatus(session.key);
    }
    try {
      const selectors = PROVIDER_SELECTORS[providerKey];
      let hasPrompt = false;
      let lastWarmErr: unknown = null;

      // For DeepAI, if tab #1 is blocked or fails readiness, immediately self-heal with a fresh tab #2.
      const forceNewTabAttempts = providerKey === "deepai" ? [false, true] : [false];
      for (const forceNewTab of forceNewTabAttempts) {
        try {
          const page = await getProviderPage(providerKey, requestedBrowser, session.key, {
            forceNewTab
          });
          hasPrompt = isPrewarmedPageFresh(session.pageReadyAt.get(providerKey))
            ? true
            : Boolean(await findPromptInput(page, selectors.prompt));
          if (hasPrompt) {
            session.pageReadyAt.set(providerKey, Date.now());
            lastWarmErr = null;
            break;
          }
        } catch (attemptErr) {
          lastWarmErr = attemptErr;
        }
      }

      if (!hasPrompt && lastWarmErr) {
        throw lastWarmErr;
      }

      session.lastError = hasPrompt
        ? null
        : `${PROVIDER_CATALOG[providerKey].name} may need one-time sign-in or verification in this browser.`;
      session.prewarmTask = null;
      return {
        ...getBridgeRuntimeStatus(session.key),
        ready: hasPrompt,
        loginRequired: !hasPrompt,
        error: session.lastError
      };
    } catch (err) {
      logger.warn("Browser Bridge prewarm failed", {
        provider: providerKey,
        sessionKey: session.key,
        reason: err instanceof Error ? err.message.split("\n")[0] : String(err)
      });
      session.lastError = getBrowserBridgeFailureMessage(err);
      session.prewarmTask = null;
      return {
        ...getBridgeRuntimeStatus(session.key),
        ready: false,
        loginRequired: false,
        error: session.lastError
      };
    } finally {
      session.prewarmTask = null;
    }
  })();

  return session.prewarmTask;
}

export async function captureScreenshotForOcr(opts: {
  mode: "active-tab" | "url";
  url?: string;
  sessionKey?: string;
}): Promise<Buffer> {
  let tempBrowser: Browser | null = null;
  let tempPage: Page | null = null;
  const session = getSession(opts.sessionKey);

  try {
    if (opts.mode === "url") {
      const rawUrl = String(opts.url || "").trim();
      if (!/^https?:\/\/\S+/i.test(rawUrl)) {
        throw new Error("Enter a valid http:// or https:// URL to read.");
      }
      if (session?.context) {
        tempPage = await session.context.newPage();
      } else if (sharedPersistentContext) {
        tempPage = await sharedPersistentContext.newPage();
      } else if (browser && browser.isConnected()) {
        tempPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      } else {
        const { chromium } = await import("playwright");
        const candidates = findContainerChromiumCandidates();
        const launchArgs = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
        let lastErr: unknown = null;
        for (const execPath of candidates.length > 0 ? candidates : [undefined]) {
          try {
            tempBrowser = await chromium.launch({
              ...(execPath ? { executablePath: execPath } : {}),
              headless: true,
              args: launchArgs
            });
            break;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!tempBrowser) {
          throw lastErr instanceof Error ? lastErr : new Error("Could not launch headless Chromium for OCR.");
        }
        tempPage = await tempBrowser.newPage({ viewport: { width: 1280, height: 800 } });
      }
      await tempPage.goto(rawUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      await tempPage.waitForTimeout(500);
      return await tempPage.screenshot({ type: "png" });
    }

    const currentActivePage = session?.activePage ?? null;
    if (!currentActivePage || currentActivePage.isClosed()) {
      throw new Error(
        "No active Browser Bridge tab is open yet. Click an AI tool above or enter a URL to capture."
      );
    }
    return await currentActivePage.screenshot({ type: "png" });
  } finally {
    try {
      if (tempPage) await tempPage.close();
    } catch {}
    try {
      if (tempBrowser) await tempBrowser.close();
    } catch {}
  }
}

async function findPromptInput(page: Page, selectors: string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) === 0) continue;
      if (!(await locator.isVisible().catch(() => false))) continue;
      if (!(await locator.isEnabled().catch(() => false))) continue;
      const ariaDisabled = await locator.getAttribute("aria-disabled").catch(() => null);
      if (ariaDisabled === "true") continue;
      return locator;
    } catch {
      // Next selector
    }
  }
  return null;
}

export function buildBridgeGuidance(providerKey: ProviderId, reason: string): string {
  const provider = PROVIDER_CATALOG[providerKey];
  const supportsApi = provider?.supportsDirectApi !== false;
  if (isHeadlessCloudEnv()) {
    const apiAdvice = supportsApi
      ? `enable Direct API Mode with your ${provider.name} key`
      : "enable Direct API Mode with a supported provider key (Gemini, ChatGPT, Claude, DeepSeek, Perplexity, or DeepAI)";
    return `${reason} Switch to DeepAI or ChatGPT in Menu (no login needed in Cloud Bridge), ${apiAdvice}, or run locally in your signed-in browser.`;
  }
  const localApiAdvice = supportsApi
    ? "or enable Direct API Mode"
    : "or switch to another model / Direct API Mode";
  return `${reason} Click "Open Tab" in Menu to complete verification/sign-in in your browser window, ${localApiAdvice}.`;
}

async function dismissDuckAiConsentIfVisible(page: Page, providerKey: ProviderId): Promise<void> {
  if (providerKey !== "duckai") return;
  try {
    const continueBtn = page.locator('button:has-text("Continue")').first();
    if (await continueBtn.isVisible().catch(() => false)) {
      await continueBtn.click({ timeout: 600 }).catch(() => {});
    }
  } catch {}
}

async function detectImmediateDomGate(page: Page, providerKey: ProviderId): Promise<string | null> {
  const provider = PROVIDER_CATALOG[providerKey];
  const title = await page.title().catch(() => "");
  if (/Just a moment|Attention Required|Verify you are human/i.test(title)) {
    return buildBridgeGuidance(
      providerKey,
      `${provider.name} is showing a Cloudflare verification challenge in ${activeBrowserName || "this browser"}.`
    );
  }
  const url = page.url();
  if (providerKey === "deepseek" && url.includes("/sign_in")) {
    return buildBridgeGuidance(
      providerKey,
      `DeepSeek requires signing in first in ${activeBrowserName || "this browser"}.`
    );
  }
  const bodyText = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 6000))
    .catch(() => "");
  if (
    providerKey === "duckai" &&
    /Duck\.ai is temporarily unavailable|aichat-error@duckduckgo\.com/i.test(bodyText)
  ) {
    return buildBridgeGuidance(
      providerKey,
      `Duck.ai rejected requests from this cloud server IP.`
    );
  }
  if (
    providerKey === "gemini" &&
    ((await page.locator('a[href*="ServiceLogin"]').count().catch(() => 0)) > 0 &&
      (await page.locator('rich-textarea [contenteditable="true"]').count().catch(() => 0)) === 0)
  ) {
    return buildBridgeGuidance(
      providerKey,
      `Gemini requires a signed-in Google browser session.`
    );
  }
  if (/Too many requests|Rate limit exceeded|You've reached your limit/i.test(bodyText)) {
    return buildBridgeGuidance(
      providerKey,
      `${provider.name} rate limit reached in ${activeBrowserName || "this browser"}.`
    );
  }
  return null;
}

function findLastQuestionIndex(
  bodyText: string,
  question: string
): { index: number; length: number } {
  const qTrimmed = question.trim();
  const exactIdx = bodyText.lastIndexOf(qTrimmed);
  if (exactIdx !== -1) return { index: exactIdx, length: qTrimmed.length };

  const lines = qTrimmed
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 8);
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = bodyText.lastIndexOf(lines[i]);
    if (idx !== -1) return { index: idx, length: lines[i].length };
  }
  return { index: -1, length: 0 };
}

async function extractCurrentResponse(
  page: Page,
  providerKey: ProviderId,
  question: string,
  initialCount: number
): Promise<string> {
  const selectors = PROVIDER_SELECTORS[providerKey];
  try {
    const latestMd = await page.evaluate(
      ({ sel, qTrimmed, initCount }) => {
        const nodes = Array.from(document.querySelectorAll(sel));
        if (nodes.length <= initCount) return "";
        const node = nodes[nodes.length - 1] as HTMLElement;
        const raw = (node.innerText || "").trim();
        if (!raw || raw === qTrimmed) return "";
        return raw;
      },
      { sel: selectors.response, qTrimmed: question.trim(), initCount: initialCount }
    );
    if (latestMd) return latestMd;
  } catch {}

  try {
    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (!bodyText) return "";

    if (providerKey === "chatgpt") {
      const { index: qIndex, length: qLen } = findLastQuestionIndex(bodyText, question);
      if (qIndex === -1) return "";
      const afterQ = bodyText.slice(qIndex + qLen).trim();
      const footerMatch = afterQ.match(/\n\s*ChatGPT (?:is AI|can make mistakes)/i);
      const answerBlock = footerMatch ? afterQ.slice(0, footerMatch.index).trim() : afterQ.trim();
      return (
        answerBlock
          .replace(/^Thinking\s*/i, "")
          .replace(/ChatGPT is AI.*$/s, "")
          .replace(/ChatGPT\nNew chat[\s\S]*/i, "")
          .replace(/\nChat with ChatGPT\s*$/i, "")
          .trim() || ""
      );
    }

    if (providerKey === "duckai") {
      const { index: qIndex, length: qLen } = findLastQuestionIndex(bodyText, question);
      if (qIndex === -1) return "";
      const afterQ = bodyText.slice(qIndex + qLen).trim();
      return (
        afterQ
          .replace(/Duck\.ai works best[\s\S]*$/i, "")
          .replace(/All chats are private\.[\s\S]*$/i, "")
          .replace(/\n\s*Tools\s*\n\s*Fast[\s\S]*$/i, "")
          .trim() || ""
      );
    }

    if (
      providerKey === "claude" ||
      providerKey === "deepseek" ||
      providerKey === "perplexity"
    ) {
      const { index: qIndex, length: qLen } = findLastQuestionIndex(bodyText, question);
      if (qIndex === -1) return "";
      return bodyText.slice(qIndex + qLen).trim() || "";
    }
  } catch {}

  return "";
}

function buildPollBrowserStateScript(args: {
  responseSelector: string;
  qTrimmed: string;
  initCount: number;
  pKey: ProviderId;
  isCloudHeadless: boolean;
  supportsDirectApi: boolean;
}): string {
  // Evaluated as a plain JS expression string so TypeScript/esbuild keepNames (__name) never leaks into browser context.
  const payload = JSON.stringify(args);
  return `((params) => {
    const responseSelector = params.responseSelector;
    const qTrimmed = params.qTrimmed;
    const initCount = params.initCount;
    const pKey = params.pKey;
    const isCloudHeadless = Boolean(params.isCloudHeadless);
    const supportsDirectApi = params.supportsDirectApi !== false;

    const msSinceMutation =
      typeof window.__aiBridgeLastMutationTs === "number"
        ? performance.now() - window.__aiBridgeLastMutationTs
        : 9999;

    const stopSelectors = [
      '#chatStopButton',
      'button[data-testid*="stop" i]',
      'button[aria-label*="stop generating" i]',
      'button[aria-label*="stop response" i]',
      'button[aria-label*="Stop" i]'
    ];
    let generating = false;
    for (const sel of stopSelectors) {
      const btns = document.querySelectorAll(sel);
      for (const btn of Array.from(btns)) {
        if (btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true") {
          continue;
        }
        const style = getComputedStyle(btn);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0"
        ) {
          continue;
        }
        const rect = btn.getBoundingClientRect();
        if (rect.width > 2 && rect.height > 2) {
          generating = true;
          break;
        }
      }
      if (generating) break;
    }

    function getCodeLanguage(preEl) {
      const codeEl = preEl.querySelector("code") || preEl;
      const cls = String(codeEl.className || "") + " " + String(preEl.className || "");
      const m = cls.match(/(?:language-|lang-)([a-z0-9_+#-]+)/i);
      if (m) return m[1].toLowerCase();
      const wrapper =
        preEl.closest(
          "code-block, .md-code-block, .code-block, .code-block-wrapper, figure"
        ) || preEl.parentElement;
      if (wrapper) {
        const candidates = wrapper.querySelectorAll(
          '[class*="lang" i], [class*="header" i] span, .code-block-decoration span, :scope > div > span'
        );
        for (const el of Array.from(candidates)) {
          const txt = (el.textContent || "").trim().toLowerCase();
          if (txt && txt.length <= 20 && !/copy|copied|run|wrap/i.test(txt)) {
            return txt.replace(/[^a-z0-9_+#-]/g, "");
          }
        }
      }
      return "";
    }

    function extractCodeText(preEl) {
      const codeEl = preEl.querySelector("code") || preEl;
      const clone = codeEl.cloneNode(true);
      clone
        .querySelectorAll("button, [role='button'], .code-block-actions")
        .forEach((b) => b.remove());
      return (clone.innerText || clone.textContent || "").replace(/\\n$/, "");
    }

    function domToMarkdown(root) {
      function walk(node, listDepth) {
        if (!node) return "";
        if (node.nodeType === 3) return node.nodeValue || "";
        if (node.nodeType !== 1) return "";
        const el = node;
        const tag = el.tagName.toLowerCase();
        if (
          tag === "button" ||
          tag === "svg" ||
          tag === "style" ||
          tag === "script" ||
          el.getAttribute("aria-hidden") === "true" ||
          el.matches(
            '.code-block-decoration, .code-block-actions, .livecodesButton, .copyCodeButton, .md-code-block-banner, [data-testid*="copy" i], [aria-label*="Copy" i]'
          )
        ) {
          return "";
        }
        if (tag === "br") return "\\n";
        if (tag === "hr") return "\\n\\n---\\n\\n";
        if (tag === "pre") {
          const lang = getCodeLanguage(el);
          const code = extractCodeText(el);
          if (!code.trim()) return "";
          return "\\n\\n\`\`\`" + lang + "\\n" + code + "\\n\`\`\`\\n\\n";
        }
        if (
          tag === "code-block" ||
          el.classList.contains("md-code-block") ||
          el.classList.contains("code-block-wrapper")
        ) {
          const pre = el.querySelector("pre");
          if (pre) return walk(pre, listDepth);
        }
        if (tag === "code") {
          const txt = (el.textContent || "").trim();
          if (!txt) return "";
          if (txt.includes("\\n")) return "\\n\\n\`\`\`\\n" + txt + "\\n\`\`\`\\n\\n";
          return "\`" + txt.replace(/\`/g, "\\\\\`") + "\`";
        }
        if (tag === "table") {
          const rows = Array.from(el.querySelectorAll("tr"));
          if (!rows.length) return "";
          const out = [];
          rows.forEach((tr, rIdx) => {
            const cells = Array.from(tr.children).map((c) =>
              (c.textContent || "").trim().replace(/\\n+/g, " ").replace(/\\|/g, "\\\\|")
            );
            if (!cells.length) return;
            out.push("| " + cells.join(" | ") + " |");
            if (rIdx === 0) out.push("| " + cells.map(() => "---").join(" | ") + " |");
          });
          return "\\n\\n" + out.join("\\n") + "\\n\\n";
        }
        if (tag === "ul" || tag === "ol") {
          let idx = 1;
          const items = [];
          for (const child of Array.from(el.children)) {
            if (child.tagName.toLowerCase() === "li") {
              const prefix = tag === "ol" ? String(idx++) + ". " : "- ";
              const indent = "  ".repeat(listDepth);
              const itemText = Array.from(child.childNodes)
                .map((c) => walk(c, listDepth + 1))
                .join("")
                .replace(/\\n{3,}/g, "\\n\\n")
                .trim();
              if (itemText) items.push(indent + prefix + itemText);
            }
          }
          return items.length ? "\\n\\n" + items.join("\\n") + "\\n\\n" : "";
        }
        const inner = Array.from(el.childNodes).map((c) => walk(c, listDepth)).join("");
        if (tag === "h1") return "\\n\\n# " + inner.trim() + "\\n\\n";
        if (tag === "h2") return "\\n\\n## " + inner.trim() + "\\n\\n";
        if (tag === "h3") return "\\n\\n### " + inner.trim() + "\\n\\n";
        if (tag === "h4" || tag === "h5" || tag === "h6") return "\\n\\n#### " + inner.trim() + "\\n\\n";
        if (tag === "strong" || tag === "b") {
          const t = inner.trim();
          return t ? "**" + t + "**" : "";
        }
        if (tag === "em" || tag === "i") {
          const t = inner.trim();
          return t ? "*" + t + "*" : "";
        }
        if (tag === "blockquote") {
          const lines = inner
            .trim()
            .split("\\n")
            .map((l) => "> " + l)
            .join("\\n");
          return "\\n\\n" + lines + "\\n\\n";
        }
        if (tag === "li") return inner.trim() + "\\n";
        if (tag === "p") {
          const t = inner.trim();
          return t ? "\\n\\n" + t + "\\n\\n" : "";
        }
        return inner;
      }
      return walk(root, 0).replace(/\\n{3,}/g, "\\n\\n").trim();
    }

    const nodes = Array.from(document.querySelectorAll(responseSelector));
    let text = "";
    if (nodes.length > initCount) {
      const latestNode = nodes[nodes.length - 1];
      const rawLatest = (latestNode.innerText || "").trim();
      if (rawLatest && rawLatest !== qTrimmed) {
        text = domToMarkdown(latestNode) || rawLatest;
      }
    }

    let domError = null;
    if (!text && !generating) {
      const title = document.title || "";
      const fullBody = document.body && document.body.innerText ? document.body.innerText : "";
      const bodySnippet = fullBody.length > 8000 ? fullBody.slice(0, 4000) + "\\n" + fullBody.slice(-4000) : fullBody;
      const apiHint = supportsDirectApi
        ? "enable Direct API Mode"
        : "enable Direct API Mode with a supported model";
      const suffix = isCloudHeadless
        ? "Switch to DeepAI or ChatGPT in Menu (no login needed), " + apiHint + ", or run locally."
        : "Click Open Tab in Menu to verify/sign in, or " + apiHint + ".";
      if (/Just a moment|Attention Required|Verify you are human/i.test(title)) {
        domError = "Cloudflare verification challenge detected in this browser session. " + suffix;
      } else if (
        pKey === "duckai" &&
        /Duck\\.ai is temporarily unavailable|aichat-error@duckduckgo\\.com/i.test(bodySnippet)
      ) {
        domError = "Duck.ai is temporarily unavailable from this cloud server IP. " + suffix;
      } else if (
        pKey === "gemini" &&
        /Sign in to connect|Sign in to save activity|Sign in to Gemini|To continue, sign in|Sign in to use Gemini/i.test(bodySnippet)
      ) {
        domError = "Gemini requires a signed-in Google browser session. " + suffix;
      } else if (
        /Too many requests|Rate limit exceeded|You've reached your limit/i.test(bodySnippet)
      ) {
        domError = "Provider rate limit reached in this browser session. " + suffix;
      }
    }

    return { text, generating, msSinceMutation, domError };
  })(${payload})`;
}

async function pollBrowserState(
  page: Page,
  providerKey: ProviderId,
  question: string,
  initialCount: number
): Promise<{
  text: string;
  generating: boolean;
  msSinceMutation: number;
  domError: string | null;
}> {
  const selectors = PROVIDER_SELECTORS[providerKey];
  try {
    const script = buildPollBrowserStateScript({
      responseSelector: selectors.response,
      qTrimmed: question.trim(),
      initCount: initialCount,
      pKey: providerKey,
      isCloudHeadless: isHeadlessCloudEnv(),
      supportsDirectApi: Boolean(PROVIDER_CATALOG[providerKey]?.supportsDirectApi)
    });
    const result = (await page.evaluate(script)) as {
      text: string;
      generating: boolean;
      msSinceMutation: number;
      domError: string | null;
    };

    if (result.text) return result;
    if (result.domError) {
      return {
        text: "",
        generating: false,
        msSinceMutation: result.msSinceMutation,
        domError: result.domError
      };
    }

    const fallbackText = await extractCurrentResponse(page, providerKey, question, initialCount);
    return {
      text: fallbackText,
      generating: result.generating,
      msSinceMutation: result.msSinceMutation,
      domError: null
    };
  } catch (err) {
    logger.debug("pollBrowserState failed", {
      provider: providerKey,
      error: err instanceof Error ? err.message : String(err)
    });
    return { text: "", generating: false, msSinceMutation: 9999, domError: null };
  }
}

export function formatApiError(providerName: string, err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "Unknown API error");
  if (/API_KEY_INVALID|API key not valid/i.test(raw)) {
    return `${providerName} API key is invalid. Please check your key in Settings > API Keys.`;
  }
  if (/PERMISSION_DENIED|403/i.test(raw)) {
    return `${providerName} API permission denied (403). Please verify your API key in Settings > API Keys.`;
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(raw)) {
    return `${providerName} API quota exceeded (429). Check your quota or billing.`;
  }
  return `${providerName} API error: ${raw}`;
}

function normalizeVisionImageList(imageInput: NormalizedImageAttachment[] = []) {
  return imageInput
    .map((item) =>
      item?.mimeType && item?.base64
        ? {
            mimeType: item.mimeType,
            base64: item.base64,
            dataUrl: item.dataUrl || `data:${item.mimeType};base64,${item.base64}`
          }
        : parseImageDataUrl(item?.dataUrl)
    )
    .filter((v): v is NonNullable<typeof v> => Boolean(v));
}

async function streamDirectGemini(
  apiKey: string,
  question: string,
  onChunk: (fullText: string, delta: string) => void,
  imageInput: NormalizedImageAttachment[] = [],
  signal?: AbortSignal
): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { "User-Agent": "aistudio-build" }
    }
  });

  const images = normalizeVisionImageList(imageInput);
  const contents =
    images.length > 0
      ? {
          parts: [
            ...images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } })),
            { text: question }
          ]
        }
      : question;

  const responseStream = await ai.models.generateContentStream({
    model: "gemini-4-hydrogen",
    contents
  });

  let fullText = "";
  for await (const chunk of responseStream) {
    if (signal?.aborted) break;
    const text = chunk.text || "";
    if (text) {
      fullText += text;
      onChunk(fullText, text);
    }
  }
  return fullText;
}

async function streamDirectOpenAICompatible(
  endpoint: string,
  model: string,
  providerName: string,
  apiKey: string,
  question: string,
  onChunk: (fullText: string, delta: string) => void,
  imageInput: NormalizedImageAttachment[] = [],
  signal?: AbortSignal
): Promise<string> {
  const images = normalizeVisionImageList(imageInput);
  const userContent =
    images.length > 0 && providerName === "OpenAI"
      ? [
          { type: "text", text: question },
          ...images.map((img) => ({ type: "image_url", image_url: { url: img.dataUrl } }))
        ]
      : question;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: userContent }],
      stream: true
    }),
    signal
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw new Error(`${providerName} API error (${response.status}): ${errText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    if (signal?.aborted) break;
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    for (const line of chunk.split("\n")) {
      const clean = line.replace(/^data:\s*/, "").trim();
      if (!clean || clean === "[DONE]") continue;
      try {
        const parsed = JSON.parse(clean) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const delta = parsed?.choices?.[0]?.delta?.content || "";
        if (delta) {
          fullText += delta;
          onChunk(fullText, delta);
        }
      } catch {}
    }
  }
  return fullText;
}

async function streamDirectDeepAI(
  apiKey: string,
  question: string,
  onChunk: (fullText: string, delta: string) => void,
  signal?: AbortSignal
): Promise<string> {
  const formBody = new URLSearchParams({ text: question });
  const response = await fetch("https://api.deepai.org/api/text-generator", {
    method: "POST",
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: formBody.toString(),
    signal
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`DeepAI API error (${response.status}): ${errText}`);
  }

  const data = (await response.json().catch(() => ({}))) as { output?: string };
  const fullText = String(data?.output || "").trim();
  if (!fullText) {
    throw new Error("DeepAI API returned an empty response.");
  }
  onChunk(fullText, fullText);
  return fullText;
}

async function streamDirectClaude(
  apiKey: string,
  question: string,
  onChunk: (fullText: string, delta: string) => void,
  imageInput: NormalizedImageAttachment[] = [],
  signal?: AbortSignal
): Promise<string> {
  const images = normalizeVisionImageList(imageInput);
  const content =
    images.length > 0
      ? [
          ...images.map((img) => ({
            type: "image",
            source: { type: "base64", media_type: img.mimeType, data: img.base64 }
          })),
          { type: "text", text: question }
        ]
      : question;

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-3-5-haiku-latest",
      max_tokens: 2048,
      messages: [{ role: "user", content }],
      stream: true
    }),
    signal
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Claude API error (${response.status}): ${errText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    if (signal?.aborted) break;
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    for (const line of chunk.split("\n")) {
      const clean = line.replace(/^data:\s*/, "").trim();
      if (!clean) continue;
      try {
        const parsed = JSON.parse(clean) as {
          type?: string;
          delta?: { text?: string };
        };
        if (parsed.type === "content_block_delta" && parsed.delta?.text) {
          fullText += parsed.delta.text;
          onChunk(fullText, parsed.delta.text);
        }
      } catch {}
    }
  }
  return fullText;
}

export async function runDirectApiProvider(
  providerKey: ProviderId,
  apiKey: string,
  question: string,
  res: Response,
  imageInput: NormalizedImageAttachment[] = [],
  signal?: AbortSignal
): Promise<string> {
  let lastSanitized = "";
  const onChunk = (fullText: string, _delta: string) => {
    const sanitized = sanitizeAssistantIdentityText(fullText);
    const delta = sanitized.startsWith(lastSanitized)
      ? sanitized.slice(lastSanitized.length)
      : sanitized;
    lastSanitized = sanitized;
    if (!signal?.aborted && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: "chunk", text: sanitized, delta })}\n\n`);
    }
  };

  let rawResult = "";
  if (providerKey === "gemini") {
    rawResult = await streamDirectGemini(apiKey, question, onChunk, imageInput, signal);
  } else if (providerKey === "deepai") {
    rawResult = await streamDirectDeepAI(apiKey, question, onChunk, signal);
  } else if (providerKey === "chatgpt") {
    rawResult = await streamDirectOpenAICompatible(
      "https://api.openai.com/v1/chat/completions",
      "gpt-4o-mini",
      "OpenAI",
      apiKey,
      question,
      onChunk,
      imageInput,
      signal
    );
  } else if (providerKey === "deepseek") {
    rawResult = await streamDirectOpenAICompatible(
      "https://api.deepseek.com/chat/completions",
      "deepseek-chat",
      "DeepSeek",
      apiKey,
      question,
      onChunk,
      [],
      signal
    );
  } else if (providerKey === "perplexity") {
    rawResult = await streamDirectOpenAICompatible(
      "https://api.perplexity.ai/chat/completions",
      "sonar",
      "Perplexity",
      apiKey,
      question,
      onChunk,
      [],
      signal
    );
  } else if (providerKey === "claude") {
    rawResult = await streamDirectClaude(apiKey, question, onChunk, imageInput, signal);
  } else {
    throw new Error(
      "Duck.ai does not provide an external public REST API key endpoint. Switch off Direct API to use Duck.ai in Browser Bridge mode, or select a model with your saved API key."
    );
  }
  return sanitizeAssistantIdentityText(rawResult);
}

async function tryUploadAttachmentsInBrowser(
  assistant: Page,
  providerKey: ProviderId,
  imageAttachments: NormalizedImageAttachment[] = []
): Promise<boolean> {
  if (!imageAttachments.length || providerKey === "duckai") {
    return false;
  }
  try {
    const fileInputSelector =
      providerKey === "deepai" ? '#chatAttachmentInput, input[type="file"]' : 'input[type="file"]';
    const fileInputs = assistant.locator(fileInputSelector);
    const count = await fileInputs.count().catch(() => 0);
    if (count === 0) return false;
    const targetInput = fileInputs.first();
    if (await targetInput.isDisabled().catch(() => false)) return false;

    const filesPayload = imageAttachments.slice(0, 3).map((img, idx) => ({
      name: img.name || `image-${idx + 1}.png`,
      mimeType: img.mimeType || "image/png",
      buffer: Buffer.from(img.base64, "base64")
    }));

    await targetInput.setInputFiles(filesPayload, { timeout: 3000 });

    if (providerKey === "deepai") {
      const previewLocator = assistant
        .locator("#chatAttachmentsContainer img.preview-image, #chatAttachmentsContainer .upload-preview-container, .upload-preview-container")
        .first();
      const previewVisible = await previewLocator
        .waitFor({ state: "visible", timeout: 2200 })
        .then(() => true)
        .catch(() => false);
      if (!previewVisible) {
        return false;
      }
    } else {
      const genericPreview = assistant
        .locator(
          '[data-testid*="attachment" i], [class*="upload-preview" i], [class*="attachment" i] img, img[src^="blob:"], img[src^="data:"]'
        )
        .first();
      await Promise.race([
        genericPreview.waitFor({ state: "visible", timeout: 1600 }).catch(() => {}),
        assistant.waitForTimeout(450)
      ]);
    }

    const authWallVisible = await assistant
      .locator("text=/Log in to upload|Sign in to upload|Sign up to upload|Upgrade to upload/i")
      .first()
      .isVisible()
      .catch(() => false);

    if (authWallVisible) {
      const closeBtn = assistant
        .locator(
          'button[aria-label="Close"], button[aria-label="Dismiss"], button:has-text("Stay logged out")'
        )
        .first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click({ timeout: 500 }).catch(() => {});
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function executeBrowserBridgeTurn(
  providerKey: ProviderId,
  questionText: string,
  res: Response,
  imageAttachments: NormalizedImageAttachment[] = [],
  buildOcrQuestionFn: ((imageUploaded: boolean) => Promise<string>) | null = null,
  signal?: AbortSignal,
  requestedBrowser?: BrowserId,
  sessionKey: string = DEFAULT_BRIDGE_SESSION_KEY,
  options: {
    startFreshChat?: boolean;
    forceNewTab?: boolean;
    requireCleanThread?: boolean;
    firstTokenTimeoutMs?: number;
    onSeedInvalidated?: (imageUploaded: boolean) => Promise<string> | string;
  } = {}
): Promise<string> {
  if (signal?.aborted) {
    throw new BridgeGateError("Request cancelled.");
  }
  const provider = PROVIDER_CATALOG[providerKey];
  const selectors = PROVIDER_SELECTORS[providerKey];
  const session = getOrCreateSession(sessionKey);
  const hadSeedBeforePage = session.providerWindowSeeds.has(providerKey);
  const assistant = await getProviderPage(providerKey, requestedBrowser, session.key, {
    startFreshChat: options.startFreshChat,
    forceNewTab: options.forceNewTab,
    signal
  });

  if (signal?.aborted) {
    throw new BridgeGateError("Request cancelled.");
  }

  // If this chat is unseeded (`requireCleanThread`) and a reused browser tab already contains
  // prior responses (e.g. from CDP/default-profile or an older session), reset to a fresh chat first
  // so old unrelated answers/memory never bleed into Turn 1.
  if (options.requireCleanThread && !options.startFreshChat && !options.forceNewTab) {
    const existingResponses = await assistant
      .evaluate((sel) => document.querySelectorAll(sel).length, selectors.response)
      .catch(() => 0);
    if (existingResponses > 0) {
      session.providerWindowSeeds.delete(providerKey);
      session.pageReadyAt.delete(providerKey);
      await raceWithAbort(startFreshProviderChat(assistant, providerKey), signal);
      await raceWithAbort(prepareProviderPageReady(assistant, providerKey, session), signal);
    }
  }

  const lostSeedDuringGetPage =
    hadSeedBeforePage && !session.providerWindowSeeds.has(providerKey);

  // Re-evaluate freshness AFTER getProviderPage returns (in case prewarm finished right ahead of us in switchLock).
  const wasFreshlyWarmed =
    !options.startFreshChat &&
    !options.forceNewTab &&
    isPrewarmedPageFresh(session.pageReadyAt.get(providerKey));

  if (!wasFreshlyWarmed) {
    await dismissProviderPopupsFast(assistant, providerKey);
    await dismissDuckAiConsentIfVisible(assistant, providerKey);

    const immediateGate = await detectImmediateDomGate(assistant, providerKey);
    if (immediateGate) {
      throw new BridgeGateError(immediateGate);
    }
  } else if (providerKey === "duckai") {
    await dismissDuckAiConsentIfVisible(assistant, providerKey);
  }

  const prompt = await findPromptInput(assistant, selectors.prompt);
  if (!prompt) {
    const postCheckGate = await detectImmediateDomGate(assistant, providerKey);
    if (postCheckGate) {
      throw new BridgeGateError(postCheckGate);
    }
    throw new BridgeGateError(
      buildBridgeGuidance(
        providerKey,
        `${provider.name} prompt box is unavailable (login or verification may be required) in ${activeBrowserName || "this browser session"}.`
      )
    );
  }

  let effectiveQuestion =
    lostSeedDuringGetPage && options.onSeedInvalidated
      ? await options.onSeedInvalidated(false)
      : questionText;
  if (imageAttachments.length > 0) {
    const uploaded = await tryUploadAttachmentsInBrowser(assistant, providerKey, imageAttachments);
    if (lostSeedDuringGetPage && options.onSeedInvalidated) {
      effectiveQuestion = await options.onSeedInvalidated(uploaded);
    } else if (buildOcrQuestionFn) {
      effectiveQuestion = await buildOcrQuestionFn(uploaded);
    }
  }

  const initialCount = await assistant
    .evaluate((sel) => document.querySelectorAll(sel).length, selectors.response)
    .catch(() => 0);

  let networkFailureReason: string | null = null;
  const onNetworkResponse = (netRes: { url: () => string; status: () => number }) => {
    try {
      const url = netRes.url();
      const status = netRes.status();
      if (status < 400) return;
      if (providerKey === "duckai" && url.includes("/duckchat/v1/chat")) {
        networkFailureReason = buildBridgeGuidance(
          providerKey,
          `Duck.ai rejected the request from this cloud browser (HTTP ${status}).`
        );
      } else if (
        (status === 401 || status === 403 || status === 429) &&
        /\/chat|\/conversation|\/messages|\/ask|\/api\/|api\.deepai\.org/i.test(url)
      ) {
        networkFailureReason = buildBridgeGuidance(
          providerKey,
          `${provider.name} returned HTTP ${status} in ${activeBrowserName || "this browser"}.`
        );
      }
    } catch {}
  };
  assistant.on("response", onNetworkResponse);

  try {
    if (!wasFreshlyWarmed) {
      await installDomHelpers(assistant);
    }

    const tagName = await prompt.evaluate((el) => el.tagName.toUpperCase()).catch(() => "");
    try {
      await prompt.click({ timeout: 2500 });
    } catch (clickErr) {
      const gate = await detectImmediateDomGate(assistant, providerKey);
      if (gate) throw new BridgeGateError(gate);
      throw new BridgeGateError(
        buildBridgeGuidance(
          providerKey,
          `${provider.name} input became unavailable (${clickErr instanceof Error ? clickErr.message.split("\n")[0] : "disabled"}).`
        )
      );
    }

    if (tagName === "TEXTAREA" || tagName === "INPUT") {
      await prompt.fill(effectiveQuestion, { timeout: 2500 }).catch(async () => {
        await assistant.keyboard.insertText(effectiveQuestion);
      });
      const currentVal = await prompt.inputValue().catch(() => "");
      if (!currentVal.trim()) {
        await assistant.keyboard.insertText(effectiveQuestion);
      }
    } else {
      await assistant.keyboard.insertText(effectiveQuestion);
    }

    const clickSendButtonFast = async (): Promise<boolean> => {
      const sendWaitStart = Date.now();
      while (Date.now() - sendWaitStart < 480) {
        for (const sendSel of selectors.send) {
          const sendBtn = assistant.locator(sendSel).first();
          if (
            (await sendBtn.count().catch(() => 0)) > 0 &&
            (await sendBtn.isVisible().catch(() => false)) &&
            (await sendBtn.isEnabled().catch(() => false))
          ) {
            await sendBtn.click({ timeout: 1500 }).catch(() => {});
            return true;
          }
        }
        await assistant.waitForTimeout(35);
      }
      return false;
    };

    const sent = await clickSendButtonFast();
    if (!sent) {
      await assistant.keyboard.press("Enter");
    }

    // Verify textarea cleared (for providers like DeepAI that clear immediately on submit);
    // if JS wasn't bound yet, wait briefly and re-submit once instead of waiting full firstTokenTimeoutMs.
    if (providerKey === "deepai" && (tagName === "TEXTAREA" || tagName === "INPUT")) {
      await assistant.waitForTimeout(160);
      const valAfterSend = await prompt.inputValue().catch(() => "");
      if (valAfterSend.trim().length > 0) {
        await assistant.waitForTimeout(250);
        const retryClicked = await clickSendButtonFast();
        if (!retryClicked) {
          await prompt.focus().catch(() => {});
          await assistant.keyboard.press("Enter");
        }
      }
    }

    if (providerKey === "duckai") {
      await assistant.waitForTimeout(350);
      await dismissDuckAiConsentIfVisible(assistant, providerKey);
    }

    let lastText = "";
    let streamedText = "";
    let stableCount = 0;
    let firstDomErrorAt: number | null = null;
    const startTime = Date.now();
    const firstTokenTimeoutMs =
      options.firstTokenTimeoutMs ?? (isHeadlessCloudEnv() ? 16000 : 20000);
    const totalTimeoutMs = 75000;

    while (Date.now() - startTime < totalTimeoutMs) {
      if (signal?.aborted) break;
      await assistant.waitForTimeout(40);

      if (!lastText && networkFailureReason) {
        throw new BridgeGateError(networkFailureReason);
      }
      if (!lastText && Date.now() - startTime > firstTokenTimeoutMs) {
        break;
      }

      const { text: currentText, generating, msSinceMutation, domError } = await pollBrowserState(
        assistant,
        providerKey,
        effectiveQuestion,
        initialCount
      );

      if (!lastText && domError) {
        if (firstDomErrorAt === null) firstDomErrorAt = Date.now();
        if (Date.now() - firstDomErrorAt >= 1800) {
          throw new BridgeGateError(domError);
        }
      } else {
        firstDomErrorAt = null;
      }

      const sanitizedCurrent = currentText ? sanitizeAssistantIdentityText(currentText) : "";
      if (sanitizedCurrent && sanitizedCurrent !== lastText) {
        lastText = sanitizedCurrent;
        stableCount = 0;
        const holdForGreetingCheck =
          !streamedText && couldBeGreetingNonAnswerPrefix(sanitizedCurrent, effectiveQuestion);
        if (!holdForGreetingCheck && !signal?.aborted && !res.writableEnded) {
          const delta = sanitizedCurrent.startsWith(streamedText)
            ? sanitizedCurrent.slice(streamedText.length)
            : sanitizedCurrent;
          streamedText = sanitizedCurrent;
          res.write(`data: ${JSON.stringify({ type: "chunk", text: sanitizedCurrent, delta })}\n\n`);
        }
      } else if (sanitizedCurrent && sanitizedCurrent === lastText) {
        if (!generating && msSinceMutation > 380) {
          stableCount++;
          if (stableCount >= 6) break;
        } else {
          stableCount = 0;
        }
      }
    }

    if (!lastText) {
      if (networkFailureReason) {
        throw new BridgeGateError(networkFailureReason);
      }
      throw new BridgeGateError(
        buildBridgeGuidance(
          providerKey,
          `No response received from ${provider.name} via ${activeBrowserName || "Browser Bridge"}.`
        )
      );
    }

    if (isGreetingNonAnswer(lastText, effectiveQuestion)) {
      throw new BridgeGateError(
        `${provider.name} returned a setup greeting instead of answering the question.`
      );
    }

    if (lastText !== streamedText && !signal?.aborted && !res.writableEnded) {
      const delta = lastText.startsWith(streamedText)
        ? lastText.slice(streamedText.length)
        : lastText;
      res.write(`data: ${JSON.stringify({ type: "chunk", text: lastText, delta })}\n\n`);
    }

    session.lastError = null;
    session.pageReadyAt.set(providerKey, Date.now());
    return lastText;
  } finally {
    assistant.off("response", onNetworkResponse);
  }
}

export {
  ASSISTANT_IDENTITY_RULE,
  buildPersonalizedProfileBlock,
  buildPromptSetupSnapshot,
  type PromptSetupSnapshot
} from "../shared/interview-helpers";

export type BuildFinalPromptOptions = Omit<BuildTurnPromptOptions, "screenEnricher">;

export function buildFinalPrompt(
  rawQuestion: string,
  options: BuildFinalPromptOptions = {}
): string {
  return buildTurnPrompt(rawQuestion, {
    ...options,
    screenEnricher: enrichScreenPrompt
  });
}

export async function extractCombinedImageOcrText(
  imageAttachments: NormalizedImageAttachment[] = [],
  options: { timeoutMs?: number } = {}
): Promise<string> {
  if (!imageAttachments.length) return "";
  const timeoutMs = Math.max(1500, options.timeoutMs ?? 10000);

  const extractOne = async (img: NormalizedImageAttachment, idx: number): Promise<string> => {
    if (!img) return "";
    if (!img.ocrText && img.base64) {
      try {
        const buf = Buffer.from(img.base64, "base64");
        const ocrRes = await Promise.race([
          extractTextFromImageBuffer(buf),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
        ]);
        if (ocrRes?.ok && ocrRes.text) {
          img.ocrText = ocrRes.text.trim().slice(0, 8000);
        }
      } catch {}
    }
    if (!img.ocrText) return "";
    const label = imageAttachments.length > 1 ? `[Image ${idx + 1}: ${img.name}]\n` : "";
    return `${label}${img.ocrText}`;
  };

  const sections = await Promise.all(imageAttachments.map((img, i) => extractOne(img, i)));
  return sections.filter(Boolean).join("\n\n").trim();
}

export async function buildPromptWithOptionalImageOcr(
  basePromptWithFiles: string,
  imageAttachments: NormalizedImageAttachment[],
  promptOptions: BuildFinalPromptOptions,
  options: { imageUploaded?: boolean; ocrTimeoutMs?: number } = {}
): Promise<string> {
  let combinedRaw = basePromptWithFiles;
  if (imageAttachments.length > 0) {
    const alreadyHasScreen =
      basePromptWithFiles.includes("[SYSTEM INSTRUCTION FOR SCREEN CONTENT]") ||
      basePromptWithFiles.includes("--- EXTRACTED SCREEN CONTENT ---");
    const extractedText = alreadyHasScreen
      ? ""
      : await extractCombinedImageOcrText(imageAttachments, { timeoutMs: options.ocrTimeoutMs });
    combinedRaw = composeScreenImageAndOcrPrompt(
      basePromptWithFiles,
      extractedText,
      imageAttachments.map((a) => a.name),
      { imageUploaded: options.imageUploaded }
    );
  }
  return buildFinalPrompt(combinedRaw, promptOptions);
}
