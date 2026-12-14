export const PRODUCTION_BACKEND_URL = "https://quickroundai.onrender.com";
export const AI_STUDIO_DEV_BACKEND_URL =
  "https://ais-dev-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app";
export const AI_STUDIO_SHARED_BACKEND_URL =
  "https://ais-pre-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app";
export const LOCAL_BACKEND_URL = "http://localhost:3000";
export const PRODUCTION_FRONTEND_HOST = "asleai-3.vercel.app";

export const BACKEND_PREFERENCE_STORAGE_KEY = "ai_bridge_backend_preference";
export const ACTIVE_FAILOVER_STORAGE_KEY = "ai_bridge_active_failover_backend";

export type BackendPreferenceMode = "auto" | "render" | "fallback" | "local";

const CONFIGURED_PUBLIC_BACKEND_URL =
  process.env.NEXT_PUBLIC_BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "";

const CONFIGURED_FALLBACK_BACKEND_URL =
  process.env.NEXT_PUBLIC_FALLBACK_BACKEND_URL || "";

export interface BrowserLocationLike {
  protocol: string;
  host: string;
  hostname?: string;
  port?: string;
}

/**
 * Normalizes a configured backend base URL (e.g., https://quickroundai.onrender.com/)
 * to an origin/base without trailing slashes. Returns "" when using same-origin APIs.
 */
export function normalizeBackendBaseUrl(rawUrl?: string | null): string {
  const candidate = String(rawUrl ?? "").trim();
  if (!candidate) return "";
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return candidate.replace(/\/+$/, "");
  }
}

export function getFallbackBackendUrl(): string {
  return normalizeBackendBaseUrl(CONFIGURED_FALLBACK_BACKEND_URL) || AI_STUDIO_DEV_BACKEND_URL;
}

function readCurrentBrowserLocation(loc?: BrowserLocationLike | null): BrowserLocationLike | null {
  if (loc !== undefined) return loc;
  if (typeof window === "undefined") return null;
  return {
    protocol: window.location.protocol,
    host: window.location.host,
    hostname: window.location.hostname,
    port: window.location.port
  };
}

function getHostAndPort(browserLoc: BrowserLocationLike | null): {
  hostWithoutPort: string;
  port: string;
  origin: string;
} {
  if (!browserLoc || !browserLoc.host) {
    return { hostWithoutPort: "", port: "", origin: "" };
  }
  const hostWithoutPort = (
    browserLoc.hostname ||
    browserLoc.host.split(":")[0] ||
    ""
  ).toLowerCase();
  const port =
    browserLoc.port !== undefined
      ? browserLoc.port
      : browserLoc.host.includes(":")
        ? browserLoc.host.split(":")[1]
        : "";
  const proto = browserLoc.protocol || "https:";
  return {
    hostWithoutPort,
    port,
    origin: `${proto}//${browserLoc.host}`.toLowerCase()
  };
}

/**
 * True when the app is loaded from a combined Next.js + Express host
 * (e.g. localhost:3000, 127.0.0.1:3000, or AI Studio *.run.app preview URLs)
 * where relative "/api/*" requests already hit the local/preview Express backend.
 */
export function isCombinedSelfHostedLocation(loc?: BrowserLocationLike | null): boolean {
  const browserLoc = readCurrentBrowserLocation(loc);
  const { hostWithoutPort, port } = getHostAndPort(browserLoc);
  if (!hostWithoutPort) return false;

  if (hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1") {
    return !port || port === "3000";
  }

  return hostWithoutPort.endsWith(".run.app");
}

function collapseSameOriginBase(
  candidateBase: string,
  browserLoc: BrowserLocationLike | null
): string {
  const normalized = normalizeBackendBaseUrl(candidateBase);
  if (!normalized || !browserLoc?.host) return normalized;
  const { origin } = getHostAndPort(browserLoc);
  if (origin && normalized.toLowerCase() === origin) {
    return "";
  }
  return normalized;
}

export function getStoredBackendPreference(): BackendPreferenceMode {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = (window.localStorage.getItem(BACKEND_PREFERENCE_STORAGE_KEY) || "")
      .trim()
      .toLowerCase();
    if (raw === "render" || raw === "fallback" || raw === "local" || raw === "auto") {
      return raw;
    }
  } catch {
    // Ignore storage access failures
  }
  return "auto";
}

export function setStoredBackendPreference(mode: BackendPreferenceMode): void {
  if (typeof window === "undefined") return;
  try {
    if (mode === "auto") {
      window.localStorage.removeItem(BACKEND_PREFERENCE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(BACKEND_PREFERENCE_STORAGE_KEY, mode);
    }
    window.sessionStorage.removeItem(ACTIVE_FAILOVER_STORAGE_KEY);
  } catch {
    // Ignore storage access failures
  }
}

export function getActiveFailoverBackendBase(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_FAILOVER_STORAGE_KEY);
    if (raw === null) return null;
    if (raw === "__SAME_ORIGIN__") return "";
    return normalizeBackendBaseUrl(raw) || null;
  } catch {
    return null;
  }
}

export function setActiveFailoverBackendBase(baseUrl: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (baseUrl === null) {
      window.sessionStorage.removeItem(ACTIVE_FAILOVER_STORAGE_KEY);
    } else if (baseUrl === "") {
      window.sessionStorage.setItem(ACTIVE_FAILOVER_STORAGE_KEY, "__SAME_ORIGIN__");
    } else {
      window.sessionStorage.setItem(
        ACTIVE_FAILOVER_STORAGE_KEY,
        normalizeBackendBaseUrl(baseUrl)
      );
    }
  } catch {
    // Ignore storage access failures
  }
}

/**
 * Resolves automatic fallback backend URL when NEXT_PUBLIC_BACKEND_URL is not explicitly set:
 * - Vercel hosted frontend (asleai-3.vercel.app / *.vercel.app) -> Render backend
 * - Local Next.js dev server on another port (e.g. localhost:3001) -> http://localhost:3000
 * - Combined local/preview host (localhost:3000, *.run.app) -> "" (same-origin)
 */
export function resolveFallbackBackendBaseUrl(
  loc?: BrowserLocationLike | null
): string {
  const browserLoc = readCurrentBrowserLocation(loc);
  const { hostWithoutPort, port } = getHostAndPort(browserLoc);
  if (!hostWithoutPort) {
    return "";
  }

  if (
    hostWithoutPort === PRODUCTION_FRONTEND_HOST ||
    hostWithoutPort.endsWith(".vercel.app")
  ) {
    return PRODUCTION_BACKEND_URL;
  }

  if (
    (hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1") &&
    port &&
    port !== "3000"
  ) {
    return LOCAL_BACKEND_URL;
  }

  return "";
}

export function resolveBackendBaseUrl(options?: {
  overrideBaseUrl?: string;
  windowLocation?: BrowserLocationLike | null;
  configuredEnvUrl?: string;
  preference?: BackendPreferenceMode;
  activeFailoverBase?: string | null;
}): string {
  if (options?.overrideBaseUrl !== undefined) {
    return normalizeBackendBaseUrl(options.overrideBaseUrl);
  }

  const browserLoc = readCurrentBrowserLocation(options?.windowLocation);
  const preference = options?.preference ?? getStoredBackendPreference();
  const fallbackUrl = getFallbackBackendUrl();

  if (preference === "render") {
    return collapseSameOriginBase(PRODUCTION_BACKEND_URL, browserLoc);
  }
  if (preference === "fallback") {
    return collapseSameOriginBase(fallbackUrl, browserLoc);
  }
  if (preference === "local") {
    const { hostWithoutPort, port } = getHostAndPort(browserLoc);
    if (
      (hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1") &&
      port &&
      port !== "3000"
    ) {
      return LOCAL_BACKEND_URL;
    }
    return "";
  }

  const activeFailover =
    options?.activeFailoverBase !== undefined
      ? options.activeFailoverBase
      : getActiveFailoverBackendBase();
  if (activeFailover !== null) {
    return collapseSameOriginBase(activeFailover, browserLoc);
  }

  // On localhost:3000 or AI Studio preview (*.run.app), always prefer the co-hosted
  // same-origin Express API in "auto" mode even if NEXT_PUBLIC_BACKEND_URL is set.
  if (isCombinedSelfHostedLocation(browserLoc)) {
    return "";
  }

  const rawConfigured =
    options?.configuredEnvUrl !== undefined
      ? options.configuredEnvUrl
      : CONFIGURED_PUBLIC_BACKEND_URL;
  const configured = normalizeBackendBaseUrl(rawConfigured);
  if (configured) {
    return collapseSameOriginBase(configured, browserLoc);
  }
  return resolveFallbackBackendBaseUrl(browserLoc);
}

/**
 * Returns an ordered, deduplicated list of backend bases to attempt when primary is unavailable.
 */
export function getBackendCandidateBaseUrls(options?: {
  windowLocation?: BrowserLocationLike | null;
  configuredEnvUrl?: string;
  preference?: BackendPreferenceMode;
  activeFailoverBase?: string | null;
}): string[] {
  const browserLoc = readCurrentBrowserLocation(options?.windowLocation);
  const preference = options?.preference ?? getStoredBackendPreference();
  const primary = resolveBackendBaseUrl(options);
  const fallbackUrl = collapseSameOriginBase(getFallbackBackendUrl(), browserLoc);
  const sharedUrl = collapseSameOriginBase(AI_STUDIO_SHARED_BACKEND_URL, browserLoc);
  const renderUrl = collapseSameOriginBase(PRODUCTION_BACKEND_URL, browserLoc);

  if (preference === "render" || preference === "fallback" || preference === "local") {
    return [primary];
  }

  const ordered: string[] = [primary];
  if (isCombinedSelfHostedLocation(browserLoc)) {
    ordered.push(renderUrl, "");
  } else {
    ordered.push(renderUrl, fallbackUrl);
    if (sharedUrl && sharedUrl !== fallbackUrl) {
      ordered.push(sharedUrl);
    }
  }

  return Array.from(new Set(ordered));
}

export function buildApiUrlForBase(pathOrUrl: string, baseUrl: string): string {
  const input = String(pathOrUrl || "").trim();
  if (!input) return input;
  if (/^https?:\/\//i.test(input)) {
    return input;
  }
  const normalizedBase = normalizeBackendBaseUrl(baseUrl);
  const normalizedPath = input.startsWith("/") ? input : `/${input}`;
  return normalizedBase ? `${normalizedBase}${normalizedPath}` : normalizedPath;
}

/**
 * Resolves an HTTP/SSE endpoint path (like "/api/auth/me" or "/api/pricing/stream")
 * against NEXT_PUBLIC_BACKEND_URL when deployed separately (Vercel -> Render),
 * uses same-origin on localhost:3000 / AI Studio preview, and honors manual/failover selection.
 */
export function apiUrl(pathOrUrl: string, overrideBaseUrl?: string): string {
  const input = String(pathOrUrl || "").trim();
  if (!input) return input;
  if (/^https?:\/\//i.test(input)) {
    return input;
  }
  const base = resolveBackendBaseUrl({ overrideBaseUrl });
  return buildApiUrlForBase(input, base);
}

/**
 * Resolves a WebSocket endpoint path (like "/ws/listen?token=...")
 * against NEXT_PUBLIC_BACKEND_URL (upgrading https -> wss, http -> ws),
 * or falls back to Render/local backend / window.location.
 */
export function wsUrl(
  pathWithQuery: string,
  options?: { overrideBaseUrl?: string; windowLocation?: BrowserLocationLike | null }
): string {
  const input = String(pathWithQuery || "").trim();
  if (/^wss?:\/\//i.test(input)) {
    return input;
  }
  const normalizedPath = input.startsWith("/") ? input : `/${input}`;
  const base = resolveBackendBaseUrl(options);
  if (base) {
    const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    return `${wsBase}${normalizedPath}`;
  }

  const loc = readCurrentBrowserLocation(options?.windowLocation);
  if (!loc || !loc.host) {
    return normalizedPath;
  }
  const protocol = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${loc.host}${normalizedPath}`;
}

export interface ResilientFetchOptions {
  /** Delays in ms before retries on the primary candidate when 502-504/network errors occur */
  primaryRetryDelaysMs?: number[];
  /** Timeout per attempt in ms */
  attemptTimeoutMs?: number;
  /** Allow switching to fallback server candidates in "auto" mode and latching active failover */
  allowFallbackFailover?: boolean;
  /** Optional status callback for UI wake-up progress */
  onStatus?: (message: string) => void;
}

function isTransientGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

const UNREACHABLE_FALLBACK_TTL_MS = 3 * 60 * 1000;
const unreachableFallbackUntil = new Map<string, number>();

export function resetUnreachableFallbackCache(): void {
  unreachableFallbackUntil.clear();
}

function shouldPreProbeCrossOriginFallback(
  altBase: string,
  loc: BrowserLocationLike | null = readCurrentBrowserLocation()
): boolean {
  if (!altBase) return false;
  if (altBase === PRODUCTION_BACKEND_URL) return false;
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(altBase)) return false;
  if (!loc || !loc.host) return false;
  const { origin } = getHostAndPort(loc);
  if (origin && altBase.toLowerCase() === origin) return false;
  return !isCombinedSelfHostedLocation(loc);
}

/**
 * Checks whether an alternate cross-origin backend (such as an AI Studio Cloud Run URL)
 * is publicly reachable with CORS without triggering a CORS preflight redirect error.
 * Uses a simple GET /api/health request with redirect: "manual" and no custom headers.
 */
export async function probeCrossOriginFallbackReachable(
  altBase: string,
  opts?: { signal?: AbortSignal; windowLocation?: BrowserLocationLike | null }
): Promise<boolean> {
  const normalized = normalizeBackendBaseUrl(altBase);
  if (!shouldPreProbeCrossOriginFallback(normalized, opts?.windowLocation)) {
    return true;
  }

  const cachedUntil = unreachableFallbackUntil.get(normalized) ?? 0;
  if (Date.now() < cachedUntil) {
    return false;
  }

  const probeUrl = buildApiUrlForBase("/api/health", normalized);
  try {
    const res = await fetchWithTimeout(
      probeUrl,
      {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        redirect: "manual",
        signal: opts?.signal
      },
      2500
    );
    if (!res || res.type === "opaqueredirect" || !res.ok) {
      unreachableFallbackUntil.set(normalized, Date.now() + UNREACHABLE_FALLBACK_TTL_MS);
      return false;
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    if (body && body.ok === true) {
      unreachableFallbackUntil.delete(normalized);
      return true;
    }
    unreachableFallbackUntil.set(normalized, Date.now() + UNREACHABLE_FALLBACK_TTL_MS);
    return false;
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    unreachableFallbackUntil.set(normalized, Date.now() + UNREACHABLE_FALLBACK_TTL_MS);
    return false;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  if (!timeoutMs || typeof AbortController === "undefined") {
    return fetch(url, init);
  }
  const controller = new AbortController();
  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Fetches an API path with smart wake-up retries and automatic bidirectional failover
 * between Render and reachable alternate backends when primary is sleeping or unavailable.
 */
export async function fetchWithBackendResilience(
  pathOrUrl: string,
  init: RequestInit = {},
  opts: ResilientFetchOptions = {}
): Promise<Response> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    return fetch(pathOrUrl, init);
  }

  const activeFailover = getActiveFailoverBackendBase();
  const candidates = getBackendCandidateBaseUrls();
  const primaryBase = candidates[0] ?? "";
  const secondaryBases = opts.allowFallbackFailover !== false ? candidates.slice(1) : [];
  const retryDelays = opts.primaryRetryDelaysMs ?? [1800, 3200, 5000];
  const timeoutMs = opts.attemptTimeoutMs ?? 18000;

  let lastResponse: Response | null = null;
  let lastError: unknown = null;

  const tryBaseOnce = async (base: string, probeTimeoutMs = timeoutMs): Promise<Response | null> => {
    const targetUrl = buildApiUrlForBase(pathOrUrl, base);
    try {
      const res = await fetchWithTimeout(targetUrl, init, probeTimeoutMs);
      if (!isTransientGatewayStatus(res.status)) {
        return res;
      }
      lastResponse = res;
      return null;
    } catch (err) {
      if (init.signal?.aborted) throw err;
      lastError = err;
      return null;
    }
  };

  // 1) Try current primary (or currently latched failover server) immediately
  const immediate = await tryBaseOnce(primaryBase);
  if (immediate) return immediate;

  // If a previously latched failover server failed, clear failover immediately so we revert cleanly.
  if (activeFailover !== null) {
    setActiveFailoverBackendBase(null);
  }

  // 2) If primary failed/slept, try each reachable fallback candidate immediately
  for (const altBase of secondaryBases) {
    if (init.signal?.aborted) break;
    const reachable = await probeCrossOriginFallbackReachable(altBase, {
      signal: init.signal ?? undefined
    });
    if (!reachable) continue;

    opts.onStatus?.("Primary server is waking up — trying fallback server...");
    const altRes = await tryBaseOnce(altBase, Math.min(timeoutMs, 8000));
    if (altRes) {
      const canonicalDefault = resolveBackendBaseUrl({ activeFailoverBase: null });
      if (altBase === canonicalDefault) {
        setActiveFailoverBackendBase(null);
      } else {
        setActiveFailoverBackendBase(altBase);
      }
      return altRes;
    }
  }

  // 3) Continue waking/retrying primary server (with cleared failover if Render is canonical)
  const wakeTargetBase =
    activeFailover !== null ? resolveBackendBaseUrl({ activeFailoverBase: null }) : primaryBase;
  for (let i = 0; i < retryDelays.length; i++) {
    const delayMs = retryDelays[i];
    opts.onStatus?.(
      `Server is waking up — retrying (${i + 2}/${retryDelays.length + 1})...`
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (init.signal?.aborted) {
      throw lastError instanceof Error ? lastError : new Error("Request aborted");
    }
    const retryRes = await tryBaseOnce(wakeTargetBase);
    if (retryRes) return retryRes;
  }

  if (lastResponse) return lastResponse;
  throw lastError instanceof Error
    ? lastError
    : new Error("Unable to reach any backend server.");
}
