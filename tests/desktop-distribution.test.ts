import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);

const desktopConfig = require("../electron/desktop-config.js") as {
  normalizeHttpsOriginUrl: (url: string) => string | null;
  normalizeHttpsTargetUrl: (url: string) => string | null;
  resolveDesktopRuntimeConfig: (opts?: {
    isPackaged?: boolean;
    env?: Record<string, string | undefined>;
    configPath?: string;
  }) => {
    appName: string;
    appId: string;
    isPackaged: boolean;
    useRemoteFrontend: boolean;
    serverPort: number;
    localDevOrigin: string;
    remoteFrontendUrl: string | null;
    remoteOrigin: string | null;
    startUrl: string | null;
    allowedOrigins: string[];
  };
  isTrustedAppUrl: (url: string, cfg: Record<string, unknown>) => boolean;
  isTrustedAuthOrPaymentPopupUrl: (url: string) => boolean;
  buildDesktopContentSecurityPolicy: (cfg: Record<string, unknown>) => string;
};

const updaterPolicy = require("../electron/updater-policy.js") as {
  compareVersions: (a: string, b: string) => number;
  isNewerVersion: (candidate: string, current: string) => boolean;
  createUpdaterState: (currentVersion?: string) => Record<string, unknown>;
  canStartUpdateCheck: (state: Record<string, unknown>) => boolean;
  reduceUpdaterState: (
    state: Record<string, unknown>,
    event: Record<string, unknown>
  ) => Record<string, unknown>;
  shouldInterruptUserForUpdate: () => boolean;
};

const remoteLoader = require("../electron/remote-loader.js") as {
  isUserSessionBusy: (state: Record<string, unknown>) => boolean;
  isSafeToRefreshFrontend: (state: Record<string, unknown>, currentUrl?: string) => boolean;
  shouldTriggerFrontendRefresh: (opts: {
    baselineFingerprint: string | null;
    latestFingerprint: string | null;
    activityState: Record<string, unknown>;
    currentUrl?: string;
  }) => { updateDetected: boolean; shouldReloadNow: boolean };
  isHttpServerFailureStatus: (statusCode: number) => boolean;
};

describe("desktop remote configuration & security boundaries", () => {
  it("loads local dev server in development and enforces bundled HTTPS URL in packaged production", () => {
    const devCfg = desktopConfig.resolveDesktopRuntimeConfig({
      isPackaged: false,
      env: {}
    });
    expect(devCfg.useRemoteFrontend).toBe(false);
    expect(devCfg.startUrl).toBe("http://localhost:3000");

    const prodCfg = desktopConfig.resolveDesktopRuntimeConfig({
      isPackaged: true,
      env: {
        QR_REMOTE_URL: "https://evil-attacker.example.com"
      }
    });
    expect(prodCfg.useRemoteFrontend).toBe(true);
    expect(prodCfg.remoteOrigin).not.toBe("https://evil-attacker.example.com");
    expect(prodCfg.startUrl?.startsWith("https://")).toBe(true);
  });

  it("rejects non-HTTPS or credentialed remote URLs", () => {
    expect(desktopConfig.normalizeHttpsTargetUrl("http://quickround.ai")).toBeNull();
    expect(desktopConfig.normalizeHttpsTargetUrl("javascript:alert(1)")).toBeNull();
    expect(desktopConfig.normalizeHttpsTargetUrl("https://user:pass@quickround.ai")).toBeNull();
    expect(desktopConfig.normalizeHttpsTargetUrl("https://quickround.ai/")).toBe(
      "https://quickround.ai"
    );
  });

  it("restricts main-window navigation strictly to trusted origins and internal fallback assets", () => {
    const prodCfg = desktopConfig.resolveDesktopRuntimeConfig({
      isPackaged: true,
      env: {}
    });
    const trustedRoot = prodCfg.remoteOrigin!;
    expect(desktopConfig.isTrustedAppUrl(`${trustedRoot}/workspace`, prodCfg)).toBe(true);
    expect(desktopConfig.isTrustedAppUrl("https://untrusted-site.example/phish", prodCfg)).toBe(
      false
    );
    expect(desktopConfig.isTrustedAppUrl("http://localhost:3000/workspace", prodCfg)).toBe(false);
    expect(desktopConfig.isTrustedAppUrl("file:///app/electron/assets/offline.html", prodCfg)).toBe(
      true
    );
    expect(
      desktopConfig.isTrustedAppUrl("file:///app/electron/assets/restore-floater.html", prodCfg)
    ).toBe(true);
    expect(desktopConfig.isTrustedAppUrl("file:///etc/passwd", prodCfg)).toBe(false);
  });

  it("allows controlled HTTPS popups only for Google OAuth and Razorpay Checkout", () => {
    expect(desktopConfig.isTrustedAuthOrPaymentPopupUrl("https://accounts.google.com/o/oauth2/v2/auth")).toBe(true);
    expect(desktopConfig.isTrustedAuthOrPaymentPopupUrl("https://checkout.razorpay.com/v1/checkout.js")).toBe(true);
    expect(desktopConfig.isTrustedAuthOrPaymentPopupUrl("https://my-app.firebaseapp.com/__/auth/handler")).toBe(true);
    expect(desktopConfig.isTrustedAuthOrPaymentPopupUrl("http://accounts.google.com")).toBe(false);
    expect(desktopConfig.isTrustedAuthOrPaymentPopupUrl("https://unknown-popup.example")).toBe(false);
  });

  it("builds a restrictive CSP without unsafe-eval while allowing Render HTTPS + WSS and local fallbacks", () => {
    const prodCfg = desktopConfig.resolveDesktopRuntimeConfig({ isPackaged: true, env: {} });
    const csp = desktopConfig.buildDesktopContentSecurityPolicy(prodCfg);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).toContain("https://huggingface.co");
    expect(csp).toContain("https://asleai-3.vercel.app");
    expect(csp).toContain("wss://asleai-3.vercel.app");
    expect(csp).toContain("https://quickroundai.onrender.com");
    expect(csp).toContain("wss://quickroundai.onrender.com");
    expect(csp).toContain("http://localhost:3000");
    expect(csp).toContain("ws://localhost:3000");
  });

  it("wires baselineFrontendFingerprint correctly in electron/main.js remote update checks", () => {
    const mainSource = fs.readFileSync(path.resolve(__dirname, "..", "electron", "main.js"), "utf8");
    expect(mainSource).toContain("baselineFingerprint: baselineFrontendFingerprint");
    expect(mainSource).not.toContain('rootRes.headers["x-vercel-id"]');
  });
});

describe("electron-updater version & background lifecycle policy", () => {
  it("compares semantic versions accurately", () => {
    expect(updaterPolicy.isNewerVersion("1.0.1", "1.0.0")).toBe(true);
    expect(updaterPolicy.isNewerVersion("1.10.0", "1.2.0")).toBe(true);
    expect(updaterPolicy.isNewerVersion("v2.0.0", "1.9.9")).toBe(true);
    expect(updaterPolicy.isNewerVersion("1.0.0", "1.0.0")).toBe(false);
    expect(updaterPolicy.isNewerVersion("0.9.9", "1.0.0")).toBe(false);
  });

  it("prevents duplicate concurrent update checks/downloads and arms install-on-quit", () => {
    let state = updaterPolicy.createUpdaterState("1.0.0");
    expect(updaterPolicy.canStartUpdateCheck(state)).toBe(true);

    state = updaterPolicy.reduceUpdaterState(state, { type: "check-started", at: 1000 });
    expect(updaterPolicy.canStartUpdateCheck(state)).toBe(false);

    state = updaterPolicy.reduceUpdaterState(state, {
      type: "update-available",
      version: "1.0.1"
    });
    expect(updaterPolicy.canStartUpdateCheck(state)).toBe(false);

    state = updaterPolicy.reduceUpdaterState(state, { type: "download-progress", percent: 52.4 });
    expect(state.phase).toBe("downloading");
    expect(state.downloadPercent).toBe(52);
    expect(updaterPolicy.canStartUpdateCheck(state)).toBe(false);

    state = updaterPolicy.reduceUpdaterState(state, {
      type: "update-downloaded",
      version: "1.0.1"
    });
    expect(state.phase).toBe("downloaded");
    expect(state.installOnQuitArmed).toBe(true);
    expect(updaterPolicy.canStartUpdateCheck(state)).toBe(false);

    // Subsequent transient error preserves downloaded state
    state = updaterPolicy.reduceUpdaterState(state, { type: "error", message: "Network offline" });
    expect(state.phase).toBe("downloaded");
    expect(state.downloadedVersion).toBe("1.0.1");
    expect(updaterPolicy.shouldInterruptUserForUpdate()).toBe(false);
  });
});

describe("safe remote frontend refresh & offline resilience", () => {
  it("never interrupts active interviews, streaming, audio listening, OCR, or typed drafts", () => {
    expect(
      remoteLoader.shouldTriggerFrontendRefresh({
        baselineFingerprint: "1.0.0:abc",
        latestFingerprint: "1.0.0:def",
        activityState: {
          streaming: false,
          listening: true,
          interviewActive: true,
          hasDraft: false,
          route: "/workspace"
        },
        currentUrl: "https://quickround.ai/workspace"
      })
    ).toEqual({ updateDetected: true, shouldReloadNow: false });

    expect(
      remoteLoader.shouldTriggerFrontendRefresh({
        baselineFingerprint: "1.0.0:abc",
        latestFingerprint: "1.0.0:def",
        activityState: {
          streaming: false,
          listening: false,
          readingScreen: false,
          busyAiOpsCount: 0,
          interviewActive: false,
          hasDraft: false,
          modalOpen: false,
          route: "/"
        },
        currentUrl: "https://quickround.ai/"
      })
    ).toEqual({ updateDetected: true, shouldReloadNow: true });
  });

  it("detects HTTP 5xx server failures and verifies required packaging assets exist", () => {
    expect(remoteLoader.isHttpServerFailureStatus(502)).toBe(true);
    expect(remoteLoader.isHttpServerFailureStatus(200)).toBe(false);

    const rootDir = path.resolve(__dirname, "..");
    expect(fs.existsSync(path.join(rootDir, "build", "icon.ico"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "build", "icon.png"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "electron", "assets", "loading.html"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "electron", "assets", "offline.html"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "electron", "assets", "restore-floater.html"))).toBe(
      true
    );
    expect(fs.existsSync(path.join(rootDir, "electron", "assets", "restore-floater.js"))).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(rootDir, "electron", "assets", "restore-floater-preload.js"))
    ).toBe(true);
    expect(fs.existsSync(path.join(rootDir, ".github", "workflows", "desktop-release.yml"))).toBe(true);
  });
});
