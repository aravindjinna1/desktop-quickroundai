const electron = require("electron");

// If run via standard Node or with ELECTRON_RUN_AS_NODE=1 (e.g. from IDE terminal),
// re-launch with real Electron without ELECTRON_RUN_AS_NODE
if (typeof electron === "string") {
  const { spawn } = require("child_process");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [__filename, ...process.argv.slice(2)], {
    stdio: "inherit",
    env
  });
  child.on("close", (code) => process.exit(code || 0));
  return;
}

const { app, BrowserWindow, Menu, ipcMain, desktopCapturer, screen, session, globalShortcut, shell } = electron;
const http = require("http");
const https = require("https");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const ROOT_DIR = path.resolve(__dirname, "..");
try {
  require("dotenv").config({ path: path.join(ROOT_DIR, ".env") });
} catch {}
const { extractTextFromImageBuffer, terminateOcrWorker } = require("./ocr-service");
const {
  configureDesktopSpeechPaths,
  getDesktopSpeechStatus,
  subscribeDesktopSpeechStatus,
  warmUpDesktopSpeech,
  startSpeechSession,
  pushSpeechPcm,
  endSpeechUtterance,
  stopSpeechSession,
  transcribeSpeechPcm,
  disposeDesktopSpeech
} = require("./speech-service");
const {
  DEFAULT_WORKSPACE_OPACITY,
  isWorkspaceRoute,
  clampWorkspaceOpacity,
  stepWorkspaceOpacity,
  getEffectiveWindowOpacity
} = require("./electron-opacity-policy");
const {
  GLOBAL_SHORTCUT_BINDINGS,
  SQUARE_WORKSPACE_WINDOW_SIZE,
  RESTORE_FLOATER_SIZE,
  resolveBeforeInputShortcut,
  shouldSkipShortcutDispatch,
  getInitialRevealPlan,
  getStealthTogglePlan,
  clampWindowBoundsToWorkArea,
  buildInitialStealthWindowBounds,
  computeSquareWorkspaceBounds,
  computeMovedBounds,
  buildStealthBrowserWindowOptions,
  buildDefaultRestoreFloaterBounds,
  computeDraggedFloaterBounds,
  buildRestoreFloaterWindowOptions,
  resolveAuthPopupTitle,
  buildAuthPopupWindowOptions,
  buildAuthPopupCustomCss,
  parseNativeWindowHandle,
  buildWin32ToolWindowScript
} = require("./electron-shortcuts");
const {
  resolveDesktopRuntimeConfig,
  isTrustedAppUrl,
  isTrustedAuthOrPaymentPopupUrl,
  buildDesktopContentSecurityPolicy
} = require("./desktop-config");
const {
  DEFAULT_ACTIVITY_STATE,
  normalizeActivityState,
  isSafeToRefreshFrontend,
  extractFrontendFingerprint,
  shouldTriggerFrontendRefresh,
  isHttpServerFailureStatus
} = require("./remote-loader");
const {
  initializeDesktopUpdater,
  getUpdaterState,
  installDownloadedUpdate,
  disposeDesktopUpdater
} = require("./updater");
const {
  isHealthStatusAcceptable,
  isManagedByDevRunner,
  probeServerWithRetries
} = require("./server-probe");

const runtimeConfig = resolveDesktopRuntimeConfig({
  isPackaged: Boolean(app?.isPackaged),
  env: process.env
});
const serverPort = runtimeConfig.serverPort;
// Keep Electron on the same origin used by browser development. Local storage
// and auth cookies are origin-scoped, so localhost and 127.0.0.1 are separate sessions.
const serverUrl = runtimeConfig.localDevOrigin;
const serverHealthUrl = `http://127.0.0.1:${serverPort}/api/health`;
const LOADING_HTML_PATH = path.join(__dirname, "assets", "loading.html");
const OFFLINE_HTML_PATH = path.join(__dirname, "assets", "offline.html");
const RESTORE_FLOATER_HTML_PATH = path.join(__dirname, "assets", "restore-floater.html");
const RESTORE_FLOATER_PRELOAD_PATH = path.join(__dirname, "assets", "restore-floater-preload.js");
const APP_ICON_PATH = path.join(ROOT_DIR, "client", "public", "window-icon.png");

let serverProcess = null;
let mainWin = null;
let restoreFloaterWin = null;
let restoreFloaterReadyPromise = null;
let restoreFloaterBounds = null;
let floaterDragStartBounds = null;
let isAppQuitting = false;
let captureInProgress = false;
let stealthHidden = false;
let userAlwaysOnTop = true;
let userContentProtection = true;
let workspaceOpacity = DEFAULT_WORKSPACE_OPACITY;
let workspaceUiActive = false;
let isSquareWorkspaceMode = false;
let normalBounds = { width: 900, height: 550 };
let lastShortcutDispatch = { action: "", at: 0 };
const win32ToolWindowState = new WeakMap();
let activityState = { ...DEFAULT_ACTIVITY_STATE };
let baselineFrontendFingerprint = null;
let pendingFrontendReload = false;
let pendingFrontendFingerprint = null;
let lastFrontendCheckAt = 0;
let frontendCheckInFlight = false;
let frontendCheckTimer = null;
let offlineReconnectTimer = null;
let isShowingOfflineScreen = false;
let lastRemoteHttpStatus = 200;

function hideAppFromMacDock() {
  if (process.platform !== "darwin") return;
  try {
    if (typeof app.setActivationPolicy === "function") {
      app.setActivationPolicy("accessory");
    }
  } catch {}
  try {
    app.dock?.hide?.();
  } catch {}
}

function getActiveDisplayWorkArea(win = null) {
  try {
    if (win && !win.isDestroyed()) {
      const display = screen.getDisplayMatching(win.getBounds()) || screen.getPrimaryDisplay();
      if (display?.workArea) return display.workArea;
    }
    const cursorPoint = screen.getCursorScreenPoint();
    const cursorDisplay = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay();
    if (cursorDisplay?.workArea) return cursorDisplay.workArea;
  } catch {}
  return { x: 0, y: 0, width: 1280, height: 800 };
}

function enforceWin32ToolWindowStyle(win, options = {}) {
  if (process.platform !== "win32" || !win || win.isDestroyed()) {
    return Promise.resolve(false);
  }
  const normalized = {
    alwaysOnTop: options.alwaysOnTop !== undefined ? Boolean(options.alwaysOnTop) : userAlwaysOnTop,
    ensureVisible: Boolean(options.ensureVisible)
  };
  let state = win32ToolWindowState.get(win);
  if (!state) {
    state = { promise: null, queued: null };
    win32ToolWindowState.set(win, state);
  }
  if (state.promise) {
    state.queued = {
      alwaysOnTop: normalized.alwaysOnTop,
      ensureVisible: Boolean(state.queued?.ensureVisible || normalized.ensureVisible)
    };
    return state.promise;
  }
  state.promise = new Promise((resolve) => {
    try {
      const hwnd = parseNativeWindowHandle(win.getNativeWindowHandle());
      const script = buildWin32ToolWindowScript(hwnd, normalized);
      if (!script) {
        resolve(false);
        return;
      }
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const ps = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { stdio: "ignore", windowsHide: true }
      );
      const timer = setTimeout(() => {
        try {
          ps.kill();
        } catch {}
        resolve(false);
      }, 2500);
      timer.unref?.();
      ps.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      ps.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  }).finally(() => {
    state.promise = null;
    const nextOptions = state.queued;
    state.queued = null;
    if (nextOptions && win && !win.isDestroyed()) {
      void enforceWin32ToolWindowStyle(win, nextOptions);
    }
  });
  return state.promise;
}

function applyStealthWindowProperties(win) {
  if (!win || win.isDestroyed()) return;
  hideAppFromMacDock();
  try {
    win.setSkipTaskbar(true);
  } catch {}
  try {
    win.setMinimizable(false);
  } catch {}
  try {
    win.setMaximizable(false);
  } catch {}
  try {
    win.setAlwaysOnTop(userAlwaysOnTop, userAlwaysOnTop ? "screen-saver" : "normal");
  } catch {
    try {
      win.setAlwaysOnTop(userAlwaysOnTop);
    } catch {}
  }
  try {
    win.setContentProtection(userContentProtection);
  } catch {}
  if (process.platform === "darwin") {
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {}
  }
}

function getEffectiveOpacityForUrl(rawUrl) {
  return getEffectiveWindowOpacity({
    url: rawUrl,
    workspaceOpacity,
    workspaceActive: workspaceUiActive
  });
}

function syncWorkspaceWindowGeometry(win, shouldUseSquare) {
  if (!win || win.isDestroyed()) return;
  const targetSquare = Boolean(shouldUseSquare);
  if (targetSquare === isSquareWorkspaceMode) return;
  try {
    const currentBounds = win.getBounds();
    const display = screen.getDisplayMatching(currentBounds) || screen.getPrimaryDisplay();
    const workArea = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };

    if (targetSquare) {
      normalBounds = currentBounds;
      const squareBounds = computeSquareWorkspaceBounds(
        currentBounds,
        workArea,
        SQUARE_WORKSPACE_WINDOW_SIZE
      );
      isSquareWorkspaceMode = true;
      win.setBounds(squareBounds, false);
      applyStealthWindowProperties(win);
    } else {
      isSquareWorkspaceMode = false;
      const restored = clampWindowBoundsToWorkArea(normalBounds, workArea);
      win.setBounds(restored, false);
      applyStealthWindowProperties(win);
    }
  } catch {}
}

function syncWindowOpacityForUrl(win, explicitUrl) {
  if (!win || win.isDestroyed()) return;
  const targetUrl = explicitUrl || win.webContents?.getURL?.() || "";
  const onWorkspace = isWorkspaceRoute(targetUrl);
  if (!onWorkspace) {
    workspaceUiActive = false;
  }
  syncWorkspaceWindowGeometry(win, workspaceUiActive && onWorkspace);
  if (stealthHidden) return;
  try {
    win.setOpacity(getEffectiveOpacityForUrl(targetUrl));
  } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForWindowHidden(win) {
  if (!stealthHidden) {
    hideRestoreFloater();
  }
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) {
    await sleep(75);
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      win.removeListener("hide", onHide);
      resolve();
    };
    const onHide = () => done();
    win.once("hide", onHide);
    try {
      win.setIgnoreMouseEvents(true);
    } catch {}
    win.setOpacity(0);
    win.hide();
    // Safety fallback if compositor event lags
    setTimeout(done, 240);
  });

  // Allow desktop compositor (DWM / Quartz / X11) to flush frame without the floating window
  await sleep(110);
}

function showStealthWindowInactive(win, options = {}) {
  if (!win || win.isDestroyed() || stealthHidden) return false;
  const activeUrl = win.webContents?.getURL?.() || serverUrl;
  const rawOpacity =
    typeof options.targetOpacity === "number"
      ? options.targetOpacity
      : getEffectiveOpacityForUrl(activeUrl);
  const plan = getInitialRevealPlan({
    targetOpacity: rawOpacity,
    userAlwaysOnTop,
    userContentProtection
  });

  hideAppFromMacDock();

  if (options.clampBoundsToWorkArea) {
    try {
      const workArea = getActiveDisplayWorkArea(win);
      const clamped = clampWindowBoundsToWorkArea(win.getBounds(), workArea);
      win.setBounds(clamped, false);
    } catch (err) {
      console.warn("Could not clamp window bounds before reveal:", err?.message || err);
    }
  }

  try {
    win.setSkipTaskbar(plan.skipTaskbar);
    win.setIgnoreMouseEvents(plan.ignoreMouseEvents);
    if (win.isMinimized()) {
      win.restore();
    }
    win.setOpacity(plan.preShowOpacity);
    win.showInactive();

    if (process.platform === "darwin") {
      try {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch {}
    }

    if (plan.enforceTopmostAfterShow) {
      try {
        if (win.isAlwaysOnTop()) {
          win.setAlwaysOnTop(false);
        }
        win.setAlwaysOnTop(true, plan.alwaysOnTopLevel);
      } catch {
        try {
          win.setAlwaysOnTop(true);
        } catch {}
      }
    } else {
      try {
        win.setAlwaysOnTop(false);
      } catch {}
    }

    if (typeof win.moveTop === "function") {
      win.moveTop();
    }
    win.setSkipTaskbar(true);
    win.setContentProtection(plan.contentProtection);
    win.setOpacity(plan.opacity);
  } catch (err) {
    console.error("Failed during stealth showInactive reveal:", err);
    try {
      win.setSkipTaskbar(true);
      win.setIgnoreMouseEvents(false);
      win.setOpacity(plan.opacity);
      win.showInactive();
      if (typeof win.moveTop === "function") win.moveTop();
    } catch (fallbackErr) {
      console.error("Fallback stealth showInactive reveal failed:", fallbackErr);
      return false;
    }
  }

  void enforceWin32ToolWindowStyle(win, {
    alwaysOnTop: userAlwaysOnTop,
    ensureVisible: true
  });
  return true;
}

function restoreWindow(win, state) {
  if (!win || win.isDestroyed()) return;
  if (stealthHidden || !state.wasVisible) {
    try {
      win.setSkipTaskbar(true);
      win.setIgnoreMouseEvents(true);
      win.setOpacity(0);
      if (win.isVisible()) win.hide();
    } catch {}
    return;
  }
  const targetOpacity =
    typeof state.opacity === "number"
      ? state.opacity
      : getEffectiveOpacityForUrl(win.webContents?.getURL?.() || "");
  if (state.wasFocused) {
    try {
      win.setSkipTaskbar(true);
      win.setIgnoreMouseEvents(false);
      win.setOpacity(targetOpacity);
      win.show();
      applyStealthWindowProperties(win);
      win.setOpacity(targetOpacity);
      void enforceWin32ToolWindowStyle(win, {
        alwaysOnTop: userAlwaysOnTop,
        ensureVisible: true
      });
    } catch (err) {
      console.warn("Focused window restore fell back to showInactive:", err?.message || err);
      showStealthWindowInactive(win, { targetOpacity });
    }
    return;
  }
  showStealthWindowInactive(win, { targetOpacity });
}

async function captureVisibleScreenBuffer(win) {
  const bounds = win && !win.isDestroyed() ? win.getBounds() : { x: 0, y: 0, width: 900, height: 550 };
  const targetDisplay = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay();
  const scaleFactor = Math.max(1, targetDisplay?.scaleFactor || 1);
  const captureWidth = Math.min(Math.round((targetDisplay?.size?.width || 1920) * scaleFactor), 2560);
  const captureHeight = Math.min(Math.round((targetDisplay?.size?.height || 1080) * scaleFactor), 1440);

  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: captureWidth, height: captureHeight },
      fetchWindowIcons: false
    });
  } catch (err) {
    throw new Error(
      `Screen capture permission denied or unavailable: ${err?.message || "Check OS screen recording permissions."}`
    );
  }

  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error(
      "No display sources found for screen capture. Check OS Screen Recording permissions for AI Bridge."
    );
  }

  const targetId = String(targetDisplay?.id || "");
  const matchedSource =
    sources.find((s) => String(s.display_id || "") === targetId) || sources[0];

  if (!matchedSource || !matchedSource.thumbnail || matchedSource.thumbnail.isEmpty()) {
    throw new Error(
      "Captured screen image was empty. Grant Screen Recording permission in your OS settings and try again."
    );
  }

  const pngBuffer = matchedSource.thumbnail.toPNG();
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
    throw new Error("Could not encode captured screen image in memory.");
  }

  return pngBuffer;
}

ipcMain.handle("ai-bridge:read-screen", async (event) => {
  if (captureInProgress) {
    return { ok: false, code: "CAPTURE_IN_PROGRESS", error: "Screen capture is already in progress." };
  }

  captureInProgress = true;
  const senderWin = BrowserWindow.fromWebContents(event.sender) || mainWin;
  let pngBuffer = null;

  try {
    const windowState = senderWin && !senderWin.isDestroyed()
      ? {
          wasVisible: senderWin.isVisible(),
          wasAlwaysOnTop: senderWin.isAlwaysOnTop(),
          wasFocused: senderWin.isFocused(),
          opacity: getEffectiveOpacityForUrl(senderWin.webContents?.getURL?.() || "")
        }
      : { wasVisible: true, wasAlwaysOnTop: true, wasFocused: true, opacity: 1 };

    try {
      await waitForWindowHidden(senderWin);
      pngBuffer = await captureVisibleScreenBuffer(senderWin);
    } finally {
      // Restore the floating window immediately after capture (even if capture failed)
      restoreWindow(senderWin, windowState);
    }

    const ocrResult = await extractTextFromImageBuffer(pngBuffer);
    pngBuffer = null;
    return ocrResult;
  } catch (err) {
    return {
      ok: false,
      code: err?.code || "READ_SCREEN_FAILED",
      error: err?.message || "Failed to capture or extract text from screen."
    };
  } finally {
    pngBuffer = null;
    captureInProgress = false;
  }
});

ipcMain.handle("ai-bridge:capture-screen-image", async (event) => {
  if (captureInProgress) {
    return { ok: false, code: "CAPTURE_IN_PROGRESS", error: "Screen capture is already in progress." };
  }
  captureInProgress = true;
  const senderWin = BrowserWindow.fromWebContents(event.sender) || mainWin;
  try {
    const windowState = senderWin && !senderWin.isDestroyed()
      ? {
          wasVisible: senderWin.isVisible(),
          wasAlwaysOnTop: senderWin.isAlwaysOnTop(),
          wasFocused: senderWin.isFocused(),
          opacity: getEffectiveOpacityForUrl(senderWin.webContents?.getURL?.() || "")
        }
      : { wasVisible: true, wasAlwaysOnTop: true, wasFocused: true, opacity: 1 };

    let pngBuffer = null;
    try {
      await waitForWindowHidden(senderWin);
      pngBuffer = await captureVisibleScreenBuffer(senderWin);
    } finally {
      restoreWindow(senderWin, windowState);
    }
    const imageDataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;
    pngBuffer = null;
    return { ok: true, imageDataUrl };
  } catch (err) {
    return { ok: false, error: err?.message || "Could not capture screen image." };
  } finally {
    captureInProgress = false;
  }
});

ipcMain.handle("ai-bridge:set-workspace-active", (event, active, nextOpacity) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const activeUrl = win && !win.isDestroyed() ? win.webContents?.getURL?.() || "" : "";
  const onWorkspaceRoute = isWorkspaceRoute(activeUrl);
  workspaceUiActive = Boolean(active) && onWorkspaceRoute;
  if (workspaceUiActive && nextOpacity !== undefined && nextOpacity !== null) {
    workspaceOpacity = clampWorkspaceOpacity(nextOpacity);
  }
  syncWindowOpacityForUrl(win, activeUrl);
  return {
    ok: true,
    active: workspaceUiActive,
    opacity: getEffectiveOpacityForUrl(activeUrl)
  };
});

ipcMain.handle("ai-bridge:set-opacity", (event, val) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  const activeUrl = win && !win.isDestroyed() ? win.webContents?.getURL?.() || "" : "";
  const clamped = clampWorkspaceOpacity(val);
  const applied = Boolean(win && !win.isDestroyed() && workspaceUiActive && isWorkspaceRoute(activeUrl));
  if (applied) {
    workspaceOpacity = clamped;
  }
  syncWindowOpacityForUrl(win, activeUrl);
  return {
    ok: true,
    opacity: applied ? clamped : 1,
    workspaceOpacity,
    applied
  };
});

ipcMain.handle("ai-bridge:set-always-on-top", (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  userAlwaysOnTop = Boolean(flag);
  applyStealthWindowProperties(win);
  return { ok: true, alwaysOnTop: userAlwaysOnTop };
});

ipcMain.handle("ai-bridge:set-content-protection", (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  userContentProtection = Boolean(flag);
  applyStealthWindowProperties(win);
  if (restoreFloaterWin && !restoreFloaterWin.isDestroyed()) {
    try {
      restoreFloaterWin.setContentProtection(userContentProtection);
    } catch {}
  }
  return { ok: true, contentProtection: userContentProtection };
});

ipcMain.handle("ai-bridge:set-compact-mode", (event, compact) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  if (!win || win.isDestroyed()) return { ok: false };
  const isCompact = Boolean(compact);
  const currentBounds = win.getBounds();
  const display = screen.getDisplayMatching(currentBounds) || screen.getPrimaryDisplay();
  const workArea = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
  if (isCompact) {
    if (!isSquareWorkspaceMode && currentBounds.width > 540) {
      normalBounds = currentBounds;
    }
    const compactBounds = computeSquareWorkspaceBounds(currentBounds, workArea, 440);
    win.setBounds(compactBounds, true);
    applyStealthWindowProperties(win);
  } else if (workspaceUiActive && isWorkspaceRoute(win.webContents?.getURL?.() || "")) {
    const squareBounds = computeSquareWorkspaceBounds(
      currentBounds,
      workArea,
      SQUARE_WORKSPACE_WINDOW_SIZE
    );
    isSquareWorkspaceMode = true;
    win.setBounds(squareBounds, true);
    applyStealthWindowProperties(win);
  } else {
    isSquareWorkspaceMode = false;
    win.setBounds(clampWindowBoundsToWorkArea(normalBounds, workArea), true);
  }
  return { ok: true, compact: isCompact };
});

function checkServer(timeoutMs = 3500) {
  return new Promise((resolve) => {
    const req = http.get(serverHealthUrl, (res) => {
      res.resume();
      resolve(isHealthStatusAcceptable(res.statusCode));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function ensureServerRunning() {
  const devRunnerOwned = isManagedByDevRunner(process.env);
  const alreadyUp = await probeServerWithRetries(() => checkServer(3500), {
    attempts: devRunnerOwned ? 10 : 3,
    delayMs: 500,
    sleep
  });
  if (alreadyUp) {
    console.log(`Backend server is already running on port ${serverPort}.`);
    return;
  }
  if (devRunnerOwned) {
    throw new Error(
      `Development server on port ${serverPort} did not respond to ${serverHealthUrl}.`
    );
  }

  const distEntry = path.join(ROOT_DIR, "server", "dist", "server.js");
  const tsxEntry = path.join(ROOT_DIR, "node_modules", "tsx", "dist", "cli.mjs");
  const hasDist = fs.existsSync(distEntry);
  const entry = hasDist ? distEntry : tsxEntry;
  const args = hasDist ? [entry] : [entry, "server/server.ts"];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (hasDist) env.NODE_ENV = "production";

  console.log(`Starting ${hasDist ? "production" : "development"} backend on port ${serverPort}...`);
  serverProcess = spawn("node", args, {
    cwd: ROOT_DIR,
    env,
    stdio: "inherit",
    windowsHide: true
  });

  let childError = null;
  serverProcess.on("error", (err) => {
    childError = err;
    console.error("Failed to start server:", err);
  });

  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (await checkServer()) return;
    if (childError) throw childError;
    if (serverProcess.exitCode !== null) {
      throw new Error(`Backend server exited with code ${serverProcess.exitCode}.`);
    }
    await sleep(500);
  }
  throw new Error(`Backend did not become ready at ${serverHealthUrl} within 90 seconds.`);
}

function configureApplicationMenu() {
  if (process.platform === "darwin") {
    const template = [
      {
        label: app.name,
        submenu: [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }]
      },
      {
        label: "Edit",
        submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }]
      }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    return;
  }
  Menu.setApplicationMenu(null);
}

function fetchRemoteUrlJsonOrHeaders(targetUrl, timeoutMs = 6000) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === "https:" ? https : http;
      const req = client.get(
        parsed,
        {
          headers: {
            "Cache-Control": "no-store",
            Accept: "application/json,text/html"
          }
        },
        (res) => {
          const statusCode = Number(res.statusCode || 0);
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            if (body.length < 32768) body += chunk;
          });
          res.on("end", () => {
            let json = null;
            try {
              if (body && body.trim().startsWith("{")) {
                json = JSON.parse(body);
              }
            } catch {}
            resolve({
              ok: statusCode >= 200 && statusCode < 400,
              statusCode,
              headers: res.headers || {},
              json
            });
          });
        }
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        resolve({ ok: false, statusCode: 0, headers: {}, json: null });
      });
      req.on("error", () => resolve({ ok: false, statusCode: 0, headers: {}, json: null }));
    } catch {
      resolve({ ok: false, statusCode: 0, headers: {}, json: null });
    }
  });
}

async function fetchCurrentFrontendFingerprint() {
  if (!runtimeConfig.useRemoteFrontend || !runtimeConfig.remoteOrigin) return null;
  const versionUrl = `${runtimeConfig.remoteOrigin}/api/frontend-version`;
  const apiRes = await fetchRemoteUrlJsonOrHeaders(versionUrl, 6000);
  if (apiRes.ok && apiRes.json) {
    const fp = extractFrontendFingerprint(apiRes.json);
    if (fp) return fp;
  }
  const rootRes = await fetchRemoteUrlJsonOrHeaders(runtimeConfig.remoteFrontendUrl, 6000);
  if (rootRes.ok) {
    const headerFp =
      rootRes.headers["etag"] ||
      rootRes.headers["last-modified"] ||
      "";
    return extractFrontendFingerprint(String(headerFp));
  }
  return null;
}

function stopOfflineReconnectLoop() {
  if (offlineReconnectTimer) {
    clearInterval(offlineReconnectTimer);
    offlineReconnectTimer = null;
  }
}

function startOfflineReconnectLoop(win) {
  if (offlineReconnectTimer || !runtimeConfig.useRemoteFrontend) return;
  offlineReconnectTimer = setInterval(async () => {
    if (!win || win.isDestroyed() || !isShowingOfflineScreen) {
      stopOfflineReconnectLoop();
      return;
    }
    const probe = await fetchRemoteUrlJsonOrHeaders(runtimeConfig.remoteFrontendUrl, 5000);
    if (probe.ok) {
      stopOfflineReconnectLoop();
      await loadConfiguredTargetUrl(win);
    }
  }, 15000);
  offlineReconnectTimer.unref?.();
}

async function showOfflineFallbackScreen(win, reasonText) {
  if (!win || win.isDestroyed()) return;
  isShowingOfflineScreen = true;
  try {
    await win.loadFile(OFFLINE_HTML_PATH, {
      query: { reason: String(reasonText || "Remote workspace is unreachable.") }
    });
  } catch (err) {
    console.error("Could not load offline fallback screen:", err?.message || err);
  }
  startOfflineReconnectLoop(win);
}

async function loadConfiguredTargetUrl(win) {
  if (!win || win.isDestroyed()) return;
  if (!runtimeConfig.useRemoteFrontend) {
    isShowingOfflineScreen = false;
    await win.loadURL(serverUrl);
    return;
  }
  if (!runtimeConfig.remoteFrontendUrl) {
    await showOfflineFallbackScreen(
      win,
      "Production frontend URL is not configured or is not HTTPS."
    );
    return;
  }

  isShowingOfflineScreen = false;
  lastRemoteHttpStatus = 200;
  try {
    await win.loadFile(LOADING_HTML_PATH);
  } catch {}

  try {
    await win.loadURL(runtimeConfig.remoteFrontendUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("ERR_ABORTED")) {
      await showOfflineFallbackScreen(win, message);
    }
  }
}

function tryApplyPendingFrontendReload(win) {
  if (!win || win.isDestroyed() || !pendingFrontendReload || !runtimeConfig.useRemoteFrontend) {
    return false;
  }
  const currentUrl = win.webContents?.getURL?.() || "";
  if (!isSafeToRefreshFrontend(activityState, currentUrl)) {
    return false;
  }
  pendingFrontendReload = false;
  if (pendingFrontendFingerprint) {
    baselineFrontendFingerprint = pendingFrontendFingerprint;
    pendingFrontendFingerprint = null;
  }
  console.log("Applying safe background frontend update refresh (session idle).");
  try {
    win.webContents.reloadIgnoringCache();
    return true;
  } catch {
    return false;
  }
}

async function checkRemoteFrontendUpdate(reason = "periodic") {
  if (
    !runtimeConfig.useRemoteFrontend ||
    !mainWin ||
    mainWin.isDestroyed() ||
    isShowingOfflineScreen ||
    frontendCheckInFlight
  ) {
    return;
  }
  const now = Date.now();
  if (reason === "focus" && now - lastFrontendCheckAt < 60 * 1000) {
    return;
  }
  frontendCheckInFlight = true;
  lastFrontendCheckAt = now;
  try {
    const latestFingerprint = await fetchCurrentFrontendFingerprint();
    if (!latestFingerprint) return;
    if (!baselineFrontendFingerprint) {
      baselineFrontendFingerprint = latestFingerprint;
      return;
    }
    const currentUrl = mainWin.webContents?.getURL?.() || "";
    const decision = shouldTriggerFrontendRefresh({
      baselineFingerprint: baselineFrontendFingerprint,
      latestFingerprint,
      activityState,
      currentUrl
    });
    if (!decision.updateDetected) return;

    if (decision.shouldReloadNow) {
      console.log(`New remote frontend deployment detected (${reason}); refreshing cleanly.`);
      baselineFrontendFingerprint = latestFingerprint;
      pendingFrontendReload = false;
      pendingFrontendFingerprint = null;
      mainWin.webContents.reloadIgnoringCache();
    } else {
      pendingFrontendReload = true;
      pendingFrontendFingerprint = latestFingerprint;
      console.log(
        `New remote frontend deployment detected (${reason}); deferring refresh until active session is idle.`
      );
      try {
        mainWin.webContents.send("ai-bridge:frontend-update", {
          available: true,
          deferred: true,
          fingerprint: latestFingerprint
        });
      } catch {}
    }
  } finally {
    frontendCheckInFlight = false;
  }
}

function startRemoteFrontendMonitor(win) {
  if (!runtimeConfig.useRemoteFrontend || frontendCheckTimer) return;
  frontendCheckTimer = setInterval(() => {
    void checkRemoteFrontendUpdate("periodic");
  }, runtimeConfig.frontendCheckIntervalMs);
  frontendCheckTimer.unref?.();

  win.on("focus", () => {
    void checkRemoteFrontendUpdate("focus");
  });
}

function disposeRemoteFrontendMonitor() {
  if (frontendCheckTimer) {
    clearInterval(frontendCheckTimer);
    frontendCheckTimer = null;
  }
  stopOfflineReconnectLoop();
}

function configureDesktopNetworkSecurity() {
  if (!session?.defaultSession?.webRequest) return;
  const cspHeaderValue = buildDesktopContentSecurityPolicy(runtimeConfig);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType === "mainFrame" && details.url.startsWith("http")) {
      lastRemoteHttpStatus = Number(details.statusCode || 200);
    }
    const headers = { ...(details.responseHeaders || {}) };
    if (
      runtimeConfig.useRemoteFrontend &&
      (details.resourceType === "mainFrame" || details.resourceType === "subFrame") &&
      isTrustedAppUrl(details.url, runtimeConfig)
    ) {
      delete headers["content-security-policy"];
      delete headers["Content-Security-Policy"];
      headers["Content-Security-Policy"] = [cspHeaderValue];
    }
    callback({ responseHeaders: headers });
  });
}

function decorateAuthPopupWindow(childWin, initialUrl = "") {
  if (!childWin || childWin.isDestroyed()) return;
  const resolvedIconPath = fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined;

  try {
    childWin.setTitle(resolveAuthPopupTitle(initialUrl));
  } catch {}
  try {
    childWin.setSkipTaskbar(true);
  } catch {}
  try {
    childWin.setAutoHideMenuBar(true);
  } catch {}
  if (process.platform !== "darwin") {
    try {
      childWin.setMenuBarVisibility(false);
    } catch {}
    if (resolvedIconPath) {
      try {
        childWin.setIcon(resolvedIconPath);
      } catch {}
    }
  }
  try {
    childWin.setAlwaysOnTop(userAlwaysOnTop, userAlwaysOnTop ? "screen-saver" : "normal");
  } catch {
    try {
      childWin.setAlwaysOnTop(userAlwaysOnTop);
    } catch {}
  }
  try {
    childWin.setContentProtection(userContentProtection);
  } catch {}

  let lastCssKey = null;
  let cssAppliedForCurrentNav = false;
  const applyPopupThemeCss = async (targetUrl = "") => {
    if (childWin.isDestroyed() || childWin.webContents.isDestroyed()) return;
    cssAppliedForCurrentNav = true;
    const effectiveUrl = targetUrl || childWin.webContents.getURL() || initialUrl;
    try {
      if (lastCssKey) {
        await childWin.webContents.removeInsertedCSS(lastCssKey).catch(() => {});
        lastCssKey = null;
      }
      lastCssKey = await childWin.webContents.insertCSS(
        buildAuthPopupCustomCss({
          url: effectiveUrl,
          platform: process.platform
        })
      );
    } catch {}
  };

  childWin.on("page-title-updated", (event) => {
    event.preventDefault();
    try {
      const currentUrl = childWin.webContents?.getURL?.() || initialUrl;
      childWin.setTitle(resolveAuthPopupTitle(currentUrl));
    } catch {}
  });

  childWin.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      lastCssKey = null;
      cssAppliedForCurrentNav = false;
    }
  });

  childWin.webContents.on("dom-ready", () => {
    void applyPopupThemeCss(childWin.webContents.getURL());
  });

  childWin.webContents.on("did-finish-load", () => {
    if (!cssAppliedForCurrentNav) {
      void applyPopupThemeCss(childWin.webContents.getURL());
    }
  });

  // Ensure help/privacy links inside Google Sign-In open in system browser rather than unstyled popups
  childWin.webContents.setWindowOpenHandler(({ url: nestedUrl }) => {
    if (isTrustedAuthOrPaymentPopupUrl(nestedUrl)) {
      void childWin.loadURL(nestedUrl);
      return { action: "deny" };
    }
    try {
      const parsed = new URL(nestedUrl);
      if (parsed.protocol === "https:" || parsed.protocol === "mailto:") {
        void shell.openExternal(nestedUrl);
      }
    } catch {}
    return { action: "deny" };
  });

  childWin.on("closed", () => {
    if (mainWin && !mainWin.isDestroyed() && !stealthHidden && userAlwaysOnTop) {
      try {
        mainWin.setAlwaysOnTop(true, "screen-saver");
      } catch {}
    }
  });

  void applyPopupThemeCss(initialUrl);
}

function createWindow() {
  hideAppFromMacDock();
  const initialWorkArea = getActiveDisplayWorkArea(null);
  const initialBounds = buildInitialStealthWindowBounds(initialWorkArea, {
    width: 900,
    height: 550
  });
  normalBounds = initialBounds;

  const win = new BrowserWindow(
    buildStealthBrowserWindowOptions({
      platform: process.platform,
      preloadPath: path.join(__dirname, "preload.js"),
      iconPath: APP_ICON_PATH,
      initialBounds
    })
  );
  mainWin = win;
  stealthHidden = false;
  isSquareWorkspaceMode = false;

  if (process.platform !== "darwin") {
    try {
      win.setMenuBarVisibility(false);
    } catch {}
  }

  applyStealthWindowProperties(win);

  const reassertStealthWindow = () => {
    if (win.isDestroyed()) return;
    try {
      win.setSkipTaskbar(true);
      if (userAlwaysOnTop) {
        win.setAlwaysOnTop(true, "screen-saver");
      }
      if (!isSquareWorkspaceMode) {
        const b = win.getBounds();
        if (b && b.width >= 320 && b.height >= 360) {
          normalBounds = b;
        }
      }
    } catch {}
  };
  for (const evt of ["show", "focus", "blur", "restore", "move", "resize"]) {
    win.on(evt, reassertStealthWindow);
  }
  win.on("closed", () => {
    disposeRemoteFrontendMonitor();
    destroyRestoreFloater();
    mainWin = null;
    isSquareWorkspaceMode = false;
  });

  // Restrict external popups and untrusted navigations strictly to allowed origins.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedAppUrl(url, runtimeConfig)) {
      void win.loadURL(url);
      return { action: "deny" };
    }
    if (isTrustedAuthOrPaymentPopupUrl(url)) {
      const parentBounds = !win.isDestroyed() ? win.getBounds() : null;
      const workArea = getActiveDisplayWorkArea(win);
      return {
        action: "allow",
        overrideBrowserWindowOptions: buildAuthPopupWindowOptions({
          parent: win,
          parentBounds,
          workArea,
          platform: process.platform,
          iconPath: fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined,
          initialUrl: url
        })
      };
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "mailto:") {
        void shell.openExternal(url);
      }
    } catch {}
    return { action: "deny" };
  });

  win.webContents.on("did-create-window", (childWin, details) => {
    if (isTrustedAuthOrPaymentPopupUrl(details?.url)) {
      decorateAuthPopupWindow(childWin, details.url);
    }
  });

  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl, runtimeConfig)) {
      console.warn(`Blocked untrusted navigation attempt to: ${targetUrl}`);
      event.preventDefault();
    }
  });

  win.webContents.on("will-redirect", (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl, runtimeConfig)) {
      console.warn(`Blocked untrusted redirect attempt to: ${targetUrl}`);
      event.preventDefault();
    }
  });

  // Keep all desktop shortcuts responsive while the overlay is focused even when Windows
  // or another app has already claimed a global RegisterHotKey accelerator.
  win.webContents.on("before-input-event", (event, input) => {
    const activeUrl = win.webContents?.getURL?.() || "";
    const action = resolveBeforeInputShortcut(input, {
      workspaceOpacityEligible: workspaceUiActive && isWorkspaceRoute(activeUrl)
    });
    if (action) {
      event.preventDefault();
      dispatchDesktopShortcut(action);
    }
  });

  let initialWindowShown = false;
  let initialRevealInProgress = false;
  const revealInitialWindow = async () => {
    if (initialWindowShown || initialRevealInProgress || win.isDestroyed() || stealthHidden) return;
    initialRevealInProgress = true;
    try {
      applyStealthWindowProperties(win);
      await Promise.race([
        enforceWin32ToolWindowStyle(win, { alwaysOnTop: userAlwaysOnTop, ensureVisible: false }),
        sleep(250)
      ]);
      if (win.isDestroyed() || stealthHidden) return;
      const shown = showStealthWindowInactive(win, {
        clampBoundsToWorkArea: true
      });
      if (shown) {
        initialWindowShown = true;
        syncWindowOpacityForUrl(win);
        console.log("Desktop window revealed via showInactive (hidden from taskbar).");
      }
    } finally {
      initialRevealInProgress = false;
    }
  };

  win.webContents.on("did-navigate", (_event, url) => {
    syncWindowOpacityForUrl(win, url);
    reassertStealthWindow();
  });
  win.webContents.on("did-navigate-in-page", (_event, url) => {
    syncWindowOpacityForUrl(win, url);
  });
  win.webContents.on("did-finish-load", () => {
    const loadedUrl = win.webContents.getURL();
    syncWindowOpacityForUrl(win, loadedUrl);
    reassertStealthWindow();
    if (!stealthHidden && (!initialWindowShown || !win.isVisible())) {
      void revealInitialWindow();
    }
    if (
      runtimeConfig.useRemoteFrontend &&
      loadedUrl.startsWith("http") &&
      isHttpServerFailureStatus(lastRemoteHttpStatus)
    ) {
      void showOfflineFallbackScreen(
        win,
        `Remote service responded with HTTP ${lastRemoteHttpStatus}.`
      );
      return;
    }
    if (runtimeConfig.useRemoteFrontend && loadedUrl.startsWith("http")) {
      isShowingOfflineScreen = false;
      stopOfflineReconnectLoop();
      if (!baselineFrontendFingerprint) {
        void fetchCurrentFrontendFingerprint().then((fp) => {
          if (fp) baselineFrontendFingerprint = fp;
        });
      }
    }
    console.log(`Desktop UI loaded from ${loadedUrl}`);
  });
  win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    console.error(`Desktop UI failed to load ${url}: ${description} (${code})`);
    void revealInitialWindow();
    if (runtimeConfig.useRemoteFrontend && !String(url || "").startsWith("file://")) {
      void showOfflineFallbackScreen(win, `${description || "Network connection failed"} (${code})`);
    }
  });

  win.once("ready-to-show", () => {
    void revealInitialWindow();
  });
  setTimeout(() => {
    if (!win.isDestroyed() && !stealthHidden && (!initialWindowShown || !win.isVisible())) {
      void revealInitialWindow();
    }
  }, 1200);

  // Enforce Win32 WS_EX_TOOLWINDOW immediately while still unshown
  void enforceWin32ToolWindowStyle(win, { alwaysOnTop: userAlwaysOnTop, ensureVisible: false });

  startRemoteFrontendMonitor(win);
  void loadConfiguredTargetUrl(win);
}

function getRestoreFloaterPosFilePath() {
  try {
    return path.join(app.getPath("userData"), "restore-floater-pos.json");
  } catch {
    return null;
  }
}

function loadSavedRestoreFloaterPosition() {
  const filePath = getRestoreFloaterPosFilePath();
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && Number.isFinite(Number(raw.x)) && Number.isFinite(Number(raw.y))) {
      return {
        x: Math.round(Number(raw.x)),
        y: Math.round(Number(raw.y)),
        width: RESTORE_FLOATER_SIZE.width,
        height: RESTORE_FLOATER_SIZE.height
      };
    }
  } catch {}
  return null;
}

function saveRestoreFloaterPosition(bounds) {
  const filePath = getRestoreFloaterPosFilePath();
  if (!filePath || !bounds) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ x: Math.round(bounds.x), y: Math.round(bounds.y) }),
      "utf8"
    );
  } catch {}
}

function resolveRestoreFloaterBounds() {
  const candidate = restoreFloaterBounds || loadSavedRestoreFloaterPosition();
  if (candidate) {
    try {
      const display = screen.getDisplayMatching(candidate) || screen.getPrimaryDisplay();
      const workArea = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
      const clamped = clampWindowBoundsToWorkArea(
        {
          x: candidate.x,
          y: candidate.y,
          width: RESTORE_FLOATER_SIZE.width,
          height: RESTORE_FLOATER_SIZE.height
        },
        workArea
      );
      restoreFloaterBounds = clamped;
      return clamped;
    } catch {}
  }

  const mainBounds = mainWin && !mainWin.isDestroyed() ? mainWin.getBounds() : null;
  const workArea = getActiveDisplayWorkArea(mainWin);
  const computed = buildDefaultRestoreFloaterBounds(mainBounds, workArea, RESTORE_FLOATER_SIZE);
  restoreFloaterBounds = computed;
  return computed;
}

function applyRestoreFloaterStealthProperties(win) {
  if (!win || win.isDestroyed()) return;
  hideAppFromMacDock();
  try {
    win.setSkipTaskbar(true);
  } catch {}
  try {
    win.setMinimizable(false);
  } catch {}
  try {
    win.setMaximizable(false);
  } catch {}
  try {
    win.setAlwaysOnTop(true, "screen-saver");
  } catch {
    try {
      win.setAlwaysOnTop(true);
    } catch {}
  }
  try {
    win.setContentProtection(userContentProtection);
  } catch {}
  if (process.platform === "darwin") {
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {}
  }
}

function applyRestoreFloaterExactBounds(win, bounds = null) {
  if (!win || win.isDestroyed()) return;
  const width = RESTORE_FLOATER_SIZE.width;
  const height = RESTORE_FLOATER_SIZE.height;
  try {
    win.setMinimumSize(width, height);
    win.setMaximumSize(width, height);
  } catch {}
  try {
    if (bounds && Number.isFinite(Number(bounds.x)) && Number.isFinite(Number(bounds.y))) {
      win.setBounds(
        {
          x: Math.round(Number(bounds.x)),
          y: Math.round(Number(bounds.y)),
          width,
          height
        },
        false
      );
    } else {
      win.setSize(width, height, false);
    }
  } catch {}
}

function ensureRestoreFloaterWindow() {
  if (isAppQuitting) return Promise.resolve(null);
  if (restoreFloaterWin && !restoreFloaterWin.isDestroyed()) {
    return restoreFloaterReadyPromise || Promise.resolve(restoreFloaterWin);
  }

  const initialBounds = resolveRestoreFloaterBounds();
  const win = new BrowserWindow(
    buildRestoreFloaterWindowOptions({
      preloadPath: RESTORE_FLOATER_PRELOAD_PATH,
      initialBounds
    })
  );
  restoreFloaterWin = win;

  if (process.platform !== "darwin") {
    try {
      win.setMenuBarVisibility(false);
    } catch {}
  }

  applyRestoreFloaterExactBounds(win, initialBounds);
  applyRestoreFloaterStealthProperties(win);

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl, runtimeConfig)) {
      event.preventDefault();
    }
  });
  win.webContents.on("will-redirect", (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl, runtimeConfig)) {
      event.preventDefault();
    }
  });
  win.webContents.on("before-input-event", (event, input) => {
    const action = resolveBeforeInputShortcut(input, { workspaceOpacityEligible: false });
    if (action) {
      event.preventDefault();
      dispatchDesktopShortcut(action);
    }
  });

  win.on("closed", () => {
    restoreFloaterWin = null;
    restoreFloaterReadyPromise = null;
    floaterDragStartBounds = null;
  });

  restoreFloaterReadyPromise = win
    .loadFile(RESTORE_FLOATER_HTML_PATH)
    .then(() => win)
    .catch((err) => {
      console.warn("Could not load restore floater asset:", err?.message || err);
      return win;
    });

  return restoreFloaterReadyPromise;
}

async function showRestoreFloater() {
  if (!stealthHidden || isAppQuitting || !mainWin || mainWin.isDestroyed()) return;
  const win = await ensureRestoreFloaterWindow();
  if (!win || win.isDestroyed() || !stealthHidden || isAppQuitting) return;

  const targetBounds = resolveRestoreFloaterBounds();
  applyRestoreFloaterExactBounds(win, targetBounds);
  applyRestoreFloaterStealthProperties(win);
  try {
    win.setIgnoreMouseEvents(false);
    win.setOpacity(1);
    win.showInactive();
    applyRestoreFloaterExactBounds(win, targetBounds);
    win.setIgnoreMouseEvents(false);
    if (typeof win.moveTop === "function") {
      win.moveTop();
    }
    win.setSkipTaskbar(true);
    win.setContentProtection(userContentProtection);
  } catch (err) {
    console.warn("Could not reveal restore floater:", err?.message || err);
  }

  void enforceWin32ToolWindowStyle(win, { alwaysOnTop: true, ensureVisible: true });
}

function hideRestoreFloater() {
  floaterDragStartBounds = null;
  if (!restoreFloaterWin || restoreFloaterWin.isDestroyed()) return;
  try {
    restoreFloaterWin.setIgnoreMouseEvents(true);
    restoreFloaterWin.setOpacity(0);
    if (restoreFloaterWin.isVisible()) {
      restoreFloaterWin.hide();
    }
  } catch {}
}

function destroyRestoreFloater() {
  floaterDragStartBounds = null;
  if (!restoreFloaterWin || restoreFloaterWin.isDestroyed()) {
    restoreFloaterWin = null;
    restoreFloaterReadyPromise = null;
    return;
  }
  try {
    restoreFloaterWin.destroy();
  } catch {}
  restoreFloaterWin = null;
  restoreFloaterReadyPromise = null;
}

function notifyWindowVisibilityChanged(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send("ai-bridge:visibility-changed", { hidden: stealthHidden });
  } catch {}
}

function toggleStealthWindowVisibility(targetWin = null) {
  const win = targetWin && !targetWin.isDestroyed() ? targetWin : mainWin && !mainWin.isDestroyed() ? mainWin : null;
  if (!win) return { ok: false, hidden: stealthHidden };
  const activeUrl = win.webContents?.getURL?.() || "";
  const isCurrentlyHidden = stealthHidden || !win.isVisible();
  const plan = getStealthTogglePlan({
    isHidden: isCurrentlyHidden,
    isMinimized: win.isMinimized(),
    targetOpacity: getEffectiveOpacityForUrl(activeUrl),
    userAlwaysOnTop,
    userContentProtection
  });
  stealthHidden = plan.nextHidden;
  if (plan.mode === "hide") {
    try {
      win.setSkipTaskbar(true);
      win.setIgnoreMouseEvents(true);
      win.setOpacity(0);
      win.hide();
    } catch {}
    void showRestoreFloater();
  } else {
    hideRestoreFloater();
    showStealthWindowInactive(win, { targetOpacity: plan.opacity });
  }
  notifyWindowVisibilityChanged(win);
  return { ok: true, hidden: stealthHidden };
}

function dispatchDesktopShortcut(action) {
  const now = Date.now();
  if (shouldSkipShortcutDispatch(lastShortcutDispatch, action, now)) return;
  lastShortcutDispatch = { action, at: now };
  console.log(`Shortcut triggered: ${action}`);
  const win = mainWin && !mainWin.isDestroyed() ? mainWin : null;
  if (action === "toggle-window") {
    toggleStealthWindowVisibility(win);
    return;
  }
  if (action === "quit-app") { app.quit(); return; }
  if (action === "relaunch-app") {
    if (process.env.QR_DEV_RUNNER === "1") {
      console.log("Requesting a clean desktop relaunch through the dev runner.");
      app.exit(42);
    } else {
      const restartAfterBackendStops = () => {
        if (serverProcess && serverProcess.exitCode === null) {
          serverProcess.once("exit", () => {
            serverProcess = null;
            app.relaunch();
            app.quit();
          });
          serverProcess.kill();
        } else {
          app.relaunch();
          app.quit();
        }
      };
      restartAfterBackendStops();
    }
    return;
  }
  if (!win) return;
  if (action === "opacity-increase" || action === "opacity-decrease") {
    const activeUrl = win.webContents?.getURL?.() || "";
    if (!workspaceUiActive || !isWorkspaceRoute(activeUrl)) {
      syncWindowOpacityForUrl(win, activeUrl);
      return;
    }
    workspaceOpacity = stepWorkspaceOpacity(
      workspaceOpacity,
      action === "opacity-increase" ? 0.05 : -0.05
    );
    if (!stealthHidden) {
      win.setOpacity(workspaceOpacity);
    }
    win.webContents.send("ai-bridge:shortcut", action, workspaceOpacity);
    return;
  }
  if (action.startsWith("move-window-")) {
    const bounds = win.getBounds();
    const workArea = screen.getDisplayMatching(bounds).workArea;
    const nextPos = computeMovedBounds(bounds, workArea, action, 24);
    win.setPosition(nextPos.x, nextPos.y);
    return;
  }
  win.webContents.send("ai-bridge:shortcut", action);
}

function registerDesktopShortcuts() {
  globalShortcut.unregisterAll();
  for (const [accel, action] of GLOBAL_SHORTCUT_BINDINGS) {
    try {
      const registered = globalShortcut.register(accel, () => dispatchDesktopShortcut(action));
      if (!registered) console.warn(`Global shortcut unavailable (possibly already in use): ${accel}`);
      else console.log(`Global shortcut registered: ${accel}`);
    } catch (error) { console.warn(`Could not register global shortcut ${accel}: ${error.message}`); }
  }
}

ipcMain.handle("ai-bridge:get-listen-capabilities", () => ({
  ok: true,
  isElectron: true,
  autoAllowSystemAudio: true,
  localSpeechAvailable: true,
  platform: process.platform
}));

ipcMain.handle("ai-bridge:speech-get-status", () => ({
  ok: true,
  ...getDesktopSpeechStatus()
}));

ipcMain.handle("ai-bridge:speech-prewarm", async () => {
  const status = await warmUpDesktopSpeech();
  return { ok: status.phase !== "error", ...status };
});

ipcMain.handle("ai-bridge:speech-start-session", async (event, options) => {
  const sender = event.sender;
  return startSpeechSession({
    ...(options && typeof options === "object" ? options : {}),
    emitEvent: (payload) => {
      try {
        if (!sender.isDestroyed()) {
          sender.send("ai-bridge:speech-event", payload);
        }
      } catch {}
    }
  });
});

ipcMain.handle("ai-bridge:speech-push-pcm", (_event, sessionId, pcmInt16Data) =>
  pushSpeechPcm(sessionId, pcmInt16Data)
);

ipcMain.handle("ai-bridge:speech-end-utterance", (_event, sessionId, rolling) =>
  endSpeechUtterance(sessionId, Boolean(rolling))
);

ipcMain.handle("ai-bridge:speech-stop-session", (_event, sessionId) =>
  stopSpeechSession(sessionId)
);

ipcMain.handle("ai-bridge:speech-transcribe-pcm", (_event, pcmInt16Data) =>
  transcribeSpeechPcm(pcmInt16Data)
);

ipcMain.handle("ai-bridge:get-app-info", () => ({
  ok: true,
  name: runtimeConfig.appName,
  version: app.getVersion(),
  isPackaged: app.isPackaged,
  remoteMode: runtimeConfig.useRemoteFrontend,
  platform: process.platform,
  updater: getUpdaterState()
}));

ipcMain.handle("ai-bridge:install-desktop-update", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWin || !isTrustedAppUrl(event.sender.getURL(), runtimeConfig)) {
    return { ok: false, reason: "untrusted-sender" };
  }
  return installDownloadedUpdate();
});

ipcMain.handle("ai-bridge:retry-remote-load", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  if (!win || win.isDestroyed() || (mainWin && win !== mainWin)) {
    return { ok: false };
  }
  await loadConfiguredTargetUrl(win);
  return { ok: true };
});

ipcMain.handle("ai-bridge:set-activity-state", (event, nextState) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  activityState = normalizeActivityState(nextState);
  if (win && !win.isDestroyed()) {
    tryApplyPendingFrontendReload(win);
  }
  return { ok: true, busy: !isSafeToRefreshFrontend(activityState) };
});

ipcMain.handle("ai-bridge:toggle-window", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWin;
  return toggleStealthWindowVisibility(win);
});

ipcMain.handle("ai-bridge:restore-from-floater", () => {
  const win = mainWin && !mainWin.isDestroyed() ? mainWin : null;
  if (!win) return { ok: false, hidden: stealthHidden };
  if (stealthHidden || !win.isVisible()) {
    return toggleStealthWindowVisibility(win);
  }
  hideRestoreFloater();
  return { ok: true, hidden: stealthHidden };
});

ipcMain.on("ai-bridge:floater-drag-start", (event) => {
  if (!restoreFloaterWin || restoreFloaterWin.isDestroyed()) return;
  if (event.sender !== restoreFloaterWin.webContents) return;
  try {
    floaterDragStartBounds = restoreFloaterWin.getBounds();
  } catch {
    floaterDragStartBounds = null;
  }
});

ipcMain.on("ai-bridge:floater-drag-move", (event, payload) => {
  if (!restoreFloaterWin || restoreFloaterWin.isDestroyed() || !floaterDragStartBounds) return;
  if (event.sender !== restoreFloaterWin.webContents) return;
  try {
    const cursorPoint = screen.getCursorScreenPoint();
    const display =
      screen.getDisplayNearestPoint(cursorPoint) ||
      screen.getDisplayMatching(floaterDragStartBounds) ||
      screen.getPrimaryDisplay();
    const workArea = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
    const nextBounds = computeDraggedFloaterBounds({
      startBounds: floaterDragStartBounds,
      dx: Number(payload?.dx || 0),
      dy: Number(payload?.dy || 0),
      workArea
    });
    restoreFloaterBounds = nextBounds;
    restoreFloaterWin.setBounds(nextBounds, false);
  } catch {}
});

ipcMain.on("ai-bridge:floater-drag-end", (event) => {
  if (!restoreFloaterWin || restoreFloaterWin.isDestroyed()) {
    floaterDragStartBounds = null;
    return;
  }
  if (event.sender !== restoreFloaterWin.webContents) return;
  floaterDragStartBounds = null;
  try {
    const finalBounds = restoreFloaterWin.getBounds();
    restoreFloaterBounds = {
      x: finalBounds.x,
      y: finalBounds.y,
      width: RESTORE_FLOATER_SIZE.width,
      height: RESTORE_FLOATER_SIZE.height
    };
    saveRestoreFloaterPosition(restoreFloaterBounds);
  } catch {}
});

ipcMain.handle("ai-bridge:get-window-visibility", () => ({
  ok: true,
  hidden: stealthHidden
}));

ipcMain.handle("ai-bridge:close-window", () => {
  app.quit();
  return { ok: true };
});

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWin && !mainWin.isDestroyed()) {
      stealthHidden = false;
      hideRestoreFloater();
      showStealthWindowInactive(mainWin, { clampBoundsToWorkArea: true });
      notifyWindowVisibilityChanged(mainWin);
    }
  });

  app.whenReady().then(async () => {
    if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
      try {
        app.setAppUserModelId(runtimeConfig.appId || "com.quickroundai.desktop");
      } catch {}
    }
    hideAppFromMacDock();
    configureApplicationMenu();
    configureDesktopNetworkSecurity();
    // Automatically grant media and display-capture permissions in the Desktop App (no prompt blocking)
    if (session?.defaultSession?.setPermissionCheckHandler) {
      session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
        if (
          permission === "media" ||
          permission === "display-capture" ||
          permission === "audioCapture" ||
          permission === "speaker-selection"
        ) {
          return true;
        }
        return true;
      });
    }

    if (session?.defaultSession?.setPermissionRequestHandler) {
      session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(true);
      });
    }

    // Automatically allow getDisplayMedia with pure OS system loopback audio
    // (captures Google Meet/Zoom/Teams/opponent audio even when using earphones or Bluetooth earbuds, with zero outside room noise)
    if (session?.defaultSession?.setDisplayMediaRequestHandler) {
      session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 1, height: 1 },
            fetchWindowIcons: false
          });
          if (sources.length > 0) {
            callback({ video: sources[0], audio: "loopback" });
          } else {
            callback({});
          }
        } catch {
          callback({});
        }
      });
    }
    configureDesktopSpeechPaths({
      appUserDataPath: app.getPath("userData"),
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath()
    });
    subscribeDesktopSpeechStatus((status) => {
      if (mainWin && !mainWin.isDestroyed() && !isShowingOfflineScreen) {
        try {
          mainWin.webContents.send("ai-bridge:speech-status", status);
        } catch {}
      }
    });
    try {
      if (!runtimeConfig.useRemoteFrontend) {
        await ensureServerRunning();
      }
      createWindow();
    } catch (err) {
      electron.dialog.showErrorBox(
        "Quick Round AI could not start",
        `${err?.message || "The local backend failed to start."}\n\nCheck the terminal output and your project dependencies, then try again.`
      );
      app.quit();
      return;
    }
    void warmUpDesktopSpeech().catch(() => {});
    registerDesktopShortcuts();
    initializeDesktopUpdater({
      runtimeConfig,
      onStatusChange: (status) => {
        if (mainWin && !mainWin.isDestroyed() && !isShowingOfflineScreen) {
          try {
            mainWin.webContents.send("ai-bridge:update-status", status);
          } catch {}
        }
      }
    });
  });
}

app.on("browser-window-created", (_event, win) => {
  hideAppFromMacDock();
  try {
    win.setSkipTaskbar(true);
  } catch {}
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  isAppQuitting = true;
  destroyRestoreFloater();
});

app.on("will-quit", async () => {
  isAppQuitting = true;
  destroyRestoreFloater();
  globalShortcut.unregisterAll();
  disposeDesktopUpdater();
  disposeRemoteFrontendMonitor();
  await disposeDesktopSpeech();
  await terminateOcrWorker();
  if (serverProcess) {
    serverProcess.kill();
  }
});
