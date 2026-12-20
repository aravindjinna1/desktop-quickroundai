function parseSemverTuple(rawVersion) {
  const cleaned = String(rawVersion || "")
    .trim()
    .replace(/^v/i, "")
    .split("-")[0];
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length < 1 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareVersions(a, b) {
  const va = parseSemverTuple(a);
  const vb = parseSemverTuple(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return 1;
    if (va[i] < vb[i]) return -1;
  }
  return 0;
}

function isNewerVersion(candidateVersion, currentVersion) {
  return compareVersions(candidateVersion, currentVersion) > 0;
}

function createUpdaterState(currentVersion = "1.0.0") {
  return {
    currentVersion: String(currentVersion || "1.0.0").replace(/^v/i, ""),
    phase: "idle", // idle | checking | available | downloading | downloaded | installing | error
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: 0,
    lastCheckedAt: null,
    lastError: null,
    installOnQuitArmed: false
  };
}

function canStartUpdateCheck(state) {
  if (!state) return false;
  if (
    state.phase === "checking" ||
    state.phase === "available" ||
    state.phase === "downloading" ||
    state.phase === "downloaded" ||
    state.phase === "installing"
  ) {
    return false;
  }
  return true;
}

function reduceUpdaterState(state, event) {
  const prev = state || createUpdaterState();
  const type = event?.type;

  switch (type) {
    case "check-started":
      return {
        ...prev,
        phase: "checking",
        lastCheckedAt: event.at || Date.now(),
        lastError: null
      };

    case "installing":
      return { ...prev, phase: "installing", installOnQuitArmed: true };

    case "update-available": {
      const nextVer = String(event.version || "").trim().replace(/^v/i, "");
      if (!nextVer || !isNewerVersion(nextVer, prev.currentVersion)) {
        return {
          ...prev,
          phase: "idle",
          lastError: null
        };
      }
      if (prev.downloadedVersion && compareVersions(prev.downloadedVersion, nextVer) >= 0) {
        return {
          ...prev,
          phase: "downloaded",
          installOnQuitArmed: true
        };
      }
      return {
        ...prev,
        phase: "available",
        availableVersion: nextVer,
        downloadPercent: 0,
        lastError: null
      };
    }

    case "update-not-available":
      if (prev.downloadedVersion) {
        return {
          ...prev,
          phase: "downloaded",
          installOnQuitArmed: true,
          lastError: null
        };
      }
      return {
        ...prev,
        phase: "idle",
        availableVersion: null,
        downloadPercent: 0,
        lastError: null
      };

    case "download-progress": {
      const pct = Math.max(0, Math.min(100, Math.round(Number(event.percent || 0))));
      return {
        ...prev,
        phase: "downloading",
        downloadPercent: pct,
        lastError: null
      };
    }

    case "update-downloaded": {
      const downloadedVer = String(event.version || prev.availableVersion || "")
        .trim()
        .replace(/^v/i, "");
      return {
        ...prev,
        phase: "downloaded",
        availableVersion: downloadedVer || prev.availableVersion,
        downloadedVersion: downloadedVer || prev.availableVersion,
        downloadPercent: 100,
        installOnQuitArmed: true,
        lastError: null
      };
    }

    case "error": {
      // If a previous valid update was already downloaded, preserve downloaded state safely.
      if (prev.downloadedVersion) {
        return {
          ...prev,
          phase: "downloaded",
          installOnQuitArmed: true,
          lastError: String(event.message || "Update check error")
        };
      }
      return {
        ...prev,
        phase: "error",
        downloadPercent: 0,
        lastError: String(event.message || "Update failed")
      };
    }

    case "reset-error":
      if (prev.phase === "error") {
        return {
          ...prev,
          phase: "idle",
          downloadPercent: 0
        };
      }
      return prev;

    default:
      return prev;
  }
}

function shouldInterruptUserForUpdate() {
  // Commercial non-disruptive policy: silent background download and install on quit/restart.
  return false;
}

module.exports = {
  parseSemverTuple,
  compareVersions,
  isNewerVersion,
  createUpdaterState,
  canStartUpdateCheck,
  reduceUpdaterState,
  shouldInterruptUserForUpdate
};
