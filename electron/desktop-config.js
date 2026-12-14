const fs = require("fs");
const path = require("path");

const LOCAL_DEV_PORT_DEFAULT = 3000;
const DEFAULT_PRODUCTION_BACKEND_ORIGIN = "https://quickroundai.onrender.com";
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_FRONTEND_CHECK_INTERVAL_MS = 5 * 60 * 1000;

const TRUSTED_EXTERNAL_AUTH_AND_PAYMENT_HOSTS = new Set([
  "accounts.google.com",
  "apis.google.com",
  "checkout.razorpay.com",
  "api.razorpay.com"
]);

function readBundledDesktopConfig(configPath = path.join(__dirname, "desktop-config.json")) {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeHttpsOriginUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return null;
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeHttpOrHttpsOriginUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return null;
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeHttpsTargetUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return null;
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    // Strip trailing slash from root path for clean origin+route joining
    return parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? parsed.origin
      : parsed.toString();
  } catch {
    return null;
  }
}

function resolveDesktopRuntimeConfig({
  isPackaged = false,
  env = process.env,
  configPath = path.join(__dirname, "desktop-config.json")
} = {}) {
  const bundled = readBundledDesktopConfig(configPath);
  const configuredPort = Number(
    env.APP_PORT || (env.PORT !== "8080" ? env.PORT : LOCAL_DEV_PORT_DEFAULT)
  );
  const serverPort =
    Number.isInteger(configuredPort) && configuredPort > 0
      ? configuredPort
      : LOCAL_DEV_PORT_DEFAULT;

  const localDevOrigin = `http://localhost:${serverPort}`;
  const forceRemoteInDev = !isPackaged && String(env.QR_LOAD_REMOTE || "").trim() === "1";
  const useRemoteFrontend = Boolean(isPackaged || forceRemoteInDev);

  // Packaged builds strictly honor bundled trusted configuration to prevent env-hijacking.
  const rawRemoteUrl =
    !isPackaged && env.QR_REMOTE_URL
      ? String(env.QR_REMOTE_URL)
      : String(bundled.remoteFrontendUrl || "");
  const remoteFrontendUrl = normalizeHttpsTargetUrl(rawRemoteUrl);
  const remoteOrigin = normalizeHttpsOriginUrl(remoteFrontendUrl);

  const allowedOrigins = new Set();
  if (remoteOrigin) {
    allowedOrigins.add(remoteOrigin);
  }
  if (Array.isArray(bundled.allowedOrigins)) {
    for (const candidate of bundled.allowedOrigins) {
      const origin = normalizeHttpsOriginUrl(candidate);
      if (origin) allowedOrigins.add(origin);
    }
  }
  if (!useRemoteFrontend) {
    allowedOrigins.add(localDevOrigin);
    allowedOrigins.add(`http://127.0.0.1:${serverPort}`);
  }

  const backendOrigins = new Set();
  const defaultProdBackend = normalizeHttpOrHttpsOriginUrl(DEFAULT_PRODUCTION_BACKEND_ORIGIN);
  if (defaultProdBackend) {
    backendOrigins.add(defaultProdBackend);
  }
  if (Array.isArray(bundled.backendOrigins)) {
    for (const candidate of bundled.backendOrigins) {
      const origin = normalizeHttpOrHttpsOriginUrl(candidate);
      if (origin) backendOrigins.add(origin);
    }
  }
  if (!isPackaged) {
    for (const rawBackendCandidate of [
      env.QR_BACKEND_URL,
      env.NEXT_PUBLIC_BACKEND_URL,
      env.NEXT_PUBLIC_API_URL
    ]) {
      const origin = normalizeHttpOrHttpsOriginUrl(rawBackendCandidate);
      if (origin) backendOrigins.add(origin);
    }
  }
  backendOrigins.add(localDevOrigin);
  backendOrigins.add(`http://127.0.0.1:${serverPort}`);

  const updateCheckIntervalMs = Math.max(
    60 * 1000,
    Number(bundled.updateCheckIntervalMs || DEFAULT_UPDATE_CHECK_INTERVAL_MS)
  );
  const frontendCheckIntervalMs = Math.max(
    30 * 1000,
    Number(bundled.frontendCheckIntervalMs || DEFAULT_FRONTEND_CHECK_INTERVAL_MS)
  );

  return {
    appName: String(bundled.appName || "Quick Round AI"),
    appId: String(bundled.appId || "com.quickroundai.desktop"),
    isPackaged: Boolean(isPackaged),
    useRemoteFrontend,
    serverPort,
    localDevOrigin,
    remoteFrontendUrl,
    remoteOrigin,
    startUrl: useRemoteFrontend ? remoteFrontendUrl : localDevOrigin,
    allowedOrigins: Array.from(allowedOrigins),
    backendOrigins: Array.from(backendOrigins),
    githubOwner: String(bundled.githubOwner || "").trim(),
    githubRepo: String(bundled.githubRepo || "").trim(),
    updateChannel: String(bundled.updateChannel || "latest").trim() || "latest",
    updateCheckIntervalMs,
    frontendCheckIntervalMs
  };
}

function isTrustedAppUrl(rawUrl, runtimeConfig) {
  const input = String(rawUrl || "").trim();
  if (!input) return false;
  if (input.startsWith("file://")) {
    // Only allow internal bundled loading/offline screens in mainWin
    const normalized = input.replace(/\\/g, "/");
    return (
      normalized.endsWith("/electron/assets/loading.html") ||
      normalized.endsWith("/electron/assets/offline.html") ||
      normalized.endsWith("/electron/assets/restore-floater.html")
    );
  }
  try {
    const parsed = new URL(input);
    if (runtimeConfig.useRemoteFrontend && parsed.protocol !== "https:") {
      return false;
    }
    if (!runtimeConfig.useRemoteFrontend && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return runtimeConfig.allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

function isTrustedAuthOrPaymentPopupUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) return false;
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_EXTERNAL_AUTH_AND_PAYMENT_HOSTS.has(host)) return true;
    if (host.endsWith(".firebaseapp.com") || host.endsWith(".web.app")) return true;
    return false;
  } catch {
    return false;
  }
}

function buildDesktopContentSecurityPolicy(runtimeConfig) {
  const allowedOrigins = Array.isArray(runtimeConfig?.allowedOrigins)
    ? runtimeConfig.allowedOrigins
    : [];
  const backendOrigins = Array.isArray(runtimeConfig?.backendOrigins)
    ? runtimeConfig.backendOrigins
    : [DEFAULT_PRODUCTION_BACKEND_ORIGIN];

  const appOrigins = allowedOrigins.length ? allowedOrigins.join(" ") : "'self'";
  const allConnectHttpOrigins = Array.from(new Set([...allowedOrigins, ...backendOrigins]));
  const connectHttpList = allConnectHttpOrigins.join(" ");
  const wsOrigins = Array.from(
    new Set(
      allConnectHttpOrigins.map((origin) =>
        origin.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:")
      )
    )
  ).join(" ");

  const directives = [
    `default-src 'self' ${appOrigins}`,
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: ${appOrigins} https://checkout.razorpay.com https://apis.google.com https://www.gstatic.com`,
    `style-src 'self' 'unsafe-inline' ${appOrigins} https://fonts.googleapis.com`,
    `img-src 'self' data: blob: https: ${appOrigins}`,
    `font-src 'self' data: https://fonts.gstatic.com ${appOrigins}`,
    `connect-src 'self' ${connectHttpList} ${wsOrigins} https://huggingface.co https://*.hf.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://cdn-lfs-eu-1.huggingface.co https://hf-mirror.com https://cdn.jsdelivr.net https://apis.google.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://*.firebaseapp.com https://*.web.app https://api.razorpay.com https://lumberjack.razorpay.com https://checkout.razorpay.com`,
    `frame-src 'self' ${appOrigins} https://accounts.google.com https://*.firebaseapp.com https://*.web.app https://api.razorpay.com https://checkout.razorpay.com`,
    `media-src 'self' blob: mediastream: ${appOrigins}`,
    `worker-src 'self' blob: ${appOrigins}`,
    `object-src 'none'`,
    `base-uri 'self'`
  ];
  return directives.join("; ");
}

module.exports = {
  DEFAULT_PRODUCTION_BACKEND_ORIGIN,
  readBundledDesktopConfig,
  normalizeHttpsOriginUrl,
  normalizeHttpOrHttpsOriginUrl,
  normalizeHttpsTargetUrl,
  resolveDesktopRuntimeConfig,
  isTrustedAppUrl,
  isTrustedAuthOrPaymentPopupUrl,
  buildDesktopContentSecurityPolicy
};
