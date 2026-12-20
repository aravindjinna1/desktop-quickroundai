const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { autoUpdater } = require("electron-updater");
const {
  createUpdaterState,
  canStartUpdateCheck,
  reduceUpdaterState
} = require("./updater-policy");

const INITIAL_CHECK_DELAY_MS = 5000;
const ERROR_RETRY_COOLDOWN_MS = 15 * 60 * 1000;

let updaterState = createUpdaterState("1.0.0");
let checkTimer = null;
let initialTimer = null;
let initialized = false;
let logFilePath = null;
let onStatusChangeCallback = null;

function ensureUpdaterLogFile() {
  if (logFilePath) return logFilePath;
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    logFilePath = path.join(logDir, "updater.log");
  } catch {
    logFilePath = null;
  }
  return logFilePath;
}

function writeUpdaterLog(level, message, meta = null) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}${
    meta ? ` ${JSON.stringify(meta)}` : ""
  }`;
  if (level === "error") {
    console.error(`[Updater] ${message}`, meta || "");
  } else if (level === "warn") {
    console.warn(`[Updater] ${message}`, meta || "");
  } else {
    console.log(`[Updater] ${message}`, meta || "");
  }
  try {
    const file = ensureUpdaterLogFile();
    if (!file) return;
    // Cap log file around 1 MB by rotating once exceeded
    try {
      const stat = fs.statSync(file);
      if (stat.size > 1024 * 1024) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch {}
    fs.appendFileSync(file, `${line}\n`, "utf8");
  } catch {}
}

function broadcastState() {
  if (typeof onStatusChangeCallback === "function") {
    try {
      onStatusChangeCallback({ ...updaterState });
    } catch {}
  }
}

function updateState(event) {
  updaterState = reduceUpdaterState(updaterState, event);
  broadcastState();
}

function getUpdaterState() {
  return { ...updaterState };
}

function installDownloadedUpdate() {
  if (!app.isPackaged || updaterState.phase !== "downloaded" || !updaterState.downloadedVersion) {
    return { ok: false, reason: "no-downloaded-update" };
  }
  updateState({ type: "installing" });
  autoUpdater.quitAndInstall(false, true);
  return { ok: true };
}

async function checkForDesktopUpdates(reason = "scheduled") {
  if (!app.isPackaged) {
    return { skipped: true, reason: "not-packaged" };
  }
  if (updaterState.phase === "error" && updaterState.lastCheckedAt) {
    if (Date.now() - updaterState.lastCheckedAt < ERROR_RETRY_COOLDOWN_MS) {
      return { skipped: true, reason: "error-cooldown" };
    }
    updateState({ type: "reset-error" });
  }
  if (!canStartUpdateCheck(updaterState)) {
    writeUpdaterLog("info", `Skipped duplicate update check (${reason})`, {
      phase: updaterState.phase,
      downloadedVersion: updaterState.downloadedVersion
    });
    return { skipped: true, reason: updaterState.phase };
  }

  updateState({ type: "check-started", at: Date.now() });
  writeUpdaterLog("info", `Checking for desktop updates (${reason})`, {
    currentVersion: updaterState.currentVersion
  });

  try {
    const result = await autoUpdater.checkForUpdates();
    return { skipped: false, version: result?.updateInfo?.version || null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeUpdaterLog("warn", "Desktop update check failed safely", { reason, message });
    updateState({ type: "error", message });
    return { skipped: false, error: message };
  }
}

function initializeDesktopUpdater({
  runtimeConfig,
  onStatusChange
} = {}) {
  if (initialized) return;
  initialized = true;
  onStatusChangeCallback = onStatusChange || null;
  updaterState = createUpdaterState(app.getVersion());

  if (!app.isPackaged) {
    writeUpdaterLog("info", "Auto-updater running in development mode (update checks disabled until packaged).");
    return;
  }

  // Configure electron-updater for completely silent, non-disruptive background updates
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = {
    info: (msg) => writeUpdaterLog("info", String(msg)),
    warn: (msg) => writeUpdaterLog("warn", String(msg)),
    error: (msg) => writeUpdaterLog("error", String(msg)),
    debug: () => {}
  };

  autoUpdater.on("checking-for-update", () => {
    updateState({ type: "check-started", at: Date.now() });
  });

  autoUpdater.on("update-available", (info) => {
    writeUpdaterLog("info", "New desktop update available; downloading silently in background", {
      version: info?.version,
      releaseDate: info?.releaseDate
    });
    updateState({ type: "update-available", version: info?.version });
  });

  autoUpdater.on("update-not-available", (info) => {
    writeUpdaterLog("info", "Desktop application is up to date", {
      currentVersion: updaterState.currentVersion,
      checkedVersion: info?.version
    });
    updateState({ type: "update-not-available" });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    const percent = Math.round(Number(progressObj?.percent || 0));
    updateState({ type: "download-progress", percent });
    if (percent === 25 || percent === 50 || percent === 75 || percent === 100) {
      writeUpdaterLog("info", `Downloading desktop update: ${percent}%`, {
        transferred: progressObj?.transferred,
        total: progressObj?.total,
        bytesPerSecond: progressObj?.bytesPerSecond
      });
    }
  });

  autoUpdater.on("update-downloaded", (info) => {
    writeUpdaterLog(
      "info",
      "Desktop update downloaded and verified; armed to install automatically on quit without interrupting active sessions.",
      { version: info?.version }
    );
    updateState({ type: "update-downloaded", version: info?.version });
  });

  autoUpdater.on("error", (err) => {
    const message = err instanceof Error ? err.message : String(err);
    writeUpdaterLog("error", "Auto-updater error handled safely", { message });
    updateState({ type: "error", message });
  });

  initialTimer = setTimeout(() => {
    void checkForDesktopUpdates("startup");
  }, INITIAL_CHECK_DELAY_MS);
  initialTimer.unref?.();

  const intervalMs = Math.max(
    60 * 1000,
    Number(runtimeConfig?.updateCheckIntervalMs || 4 * 60 * 60 * 1000)
  );
  checkTimer = setInterval(() => {
    void checkForDesktopUpdates("periodic");
  }, intervalMs);
  checkTimer.unref?.();
}

function disposeDesktopUpdater() {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }
}

module.exports = {
  initializeDesktopUpdater,
  checkForDesktopUpdates,
  getUpdaterState,
  installDownloadedUpdate,
  disposeDesktopUpdater
};
