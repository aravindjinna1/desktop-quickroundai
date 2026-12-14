import fs from "fs";
import os from "os";
import path from "path";

export const DEFAULT_HF_HOST = "https://huggingface.co";
export const FALLBACK_HF_MIRROR = "https://hf-mirror.com";

export function getLegacyTmpSpeechCacheDir(tmpdir: string = os.tmpdir()): string {
  return path.join(tmpdir, "ai-bridge-speech");
}

function isWritableDirectoryCandidate(dirPath: string, probeWritability: boolean): boolean {
  if (!probeWritability) return true;
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export interface ResolveSpeechCacheDirOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homedir?: string;
  cwd?: string;
  tmpdir?: string;
  probeWritability?: boolean;
}

/**
 * Resolves a persistent filesystem directory for speech model weights so models
 * survive OS temp cleanups, desktop updates, and container/VM restarts where
 * persistent volumes or home/data folders exist.
 */
export function resolvePersistentSpeechCacheDir(opts: ResolveSpeechCacheDirOptions = {}): string {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const probe = opts.probeWritability !== false;

  const candidates: string[] = [];
  const explicit = env.AI_BRIDGE_SPEECH_CACHE_DIR?.trim();
  if (explicit) {
    candidates.push(path.resolve(explicit));
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homedir, "AppData", "Local");
    if (localAppData) {
      candidates.push(path.join(localAppData, "AI-Bridge", "speech-models"));
    }
  } else if (platform === "darwin") {
    if (homedir) {
      candidates.push(path.join(homedir, "Library", "Caches", "ai-bridge-speech"));
    }
  } else {
    const xdgCache = env.XDG_CACHE_HOME?.trim();
    if (xdgCache) {
      candidates.push(path.join(xdgCache, "ai-bridge-speech"));
    } else if (homedir && homedir !== "/") {
      candidates.push(path.join(homedir, ".cache", "ai-bridge-speech"));
    }
  }

  if (cwd) {
    candidates.push(path.join(cwd, "data", "speech-models"));
  }
  candidates.push(getLegacyTmpSpeechCacheDir(tmpdir));

  for (const candidate of candidates) {
    if (candidate && isWritableDirectoryCandidate(candidate, probe)) {
      return candidate;
    }
  }
  return getLegacyTmpSpeechCacheDir(tmpdir);
}

/**
 * Copies cached model directories/files from legacy os.tmpdir()/ai-bridge-speech into the
 * persistent cache directory on first run so existing warm caches aren't lost.
 */
export function migrateLegacySpeechCacheIfNeeded(
  targetCacheDir: string,
  legacyCacheDir: string = getLegacyTmpSpeechCacheDir()
): boolean {
  try {
    const resolvedTarget = path.resolve(targetCacheDir);
    const resolvedLegacy = path.resolve(legacyCacheDir);
    if (resolvedTarget === resolvedLegacy || !fs.existsSync(resolvedLegacy)) {
      return false;
    }
    const markerPath = path.join(resolvedTarget, ".migrated-from-tmp");
    if (fs.existsSync(markerPath)) {
      return false;
    }
    const targetEntries = fs.existsSync(resolvedTarget) ? fs.readdirSync(resolvedTarget) : [];
    const hasModelDataAlready = targetEntries.some((name) => name === "transformers" || name === "zipformer-en");
    if (hasModelDataAlready) {
      fs.writeFileSync(markerPath, new Date().toISOString(), "utf8");
      return false;
    }
    const legacyEntries = fs.readdirSync(resolvedLegacy);
    if (legacyEntries.length === 0) {
      return false;
    }
    fs.mkdirSync(resolvedTarget, { recursive: true });
    for (const entry of legacyEntries) {
      const src = path.join(resolvedLegacy, entry);
      const dest = path.join(resolvedTarget, entry);
      if (!fs.existsSync(dest)) {
        fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: false });
      }
    }
    fs.writeFileSync(markerPath, new Date().toISOString(), "utf8");
    return true;
  } catch {
    return false;
  }
}

function normalizeOrigin(urlStr: string | undefined): string | null {
  const trimmed = (urlStr || "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * Given a URL, returns deduplicated candidate URLs across configured HF endpoint,
 * primary huggingface.co, and hf-mirror.com.
 */
export function buildHuggingFaceCandidateUrls(
  rawUrl: string,
  opts: { env?: Record<string, string | undefined>; preferMirrorFirst?: boolean } = {}
): string[] {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [rawUrl];
  }

  const env = opts.env ?? process.env;
  const customMirror = normalizeOrigin(env.AI_BRIDGE_HF_MIRROR || env.HF_ENDPOINT);
  const hfHosts = new Set<string>(["huggingface.co", "www.huggingface.co", "hf-mirror.com"]);
  if (customMirror) {
    try {
      hfHosts.add(new URL(customMirror).hostname);
    } catch {}
  }

  if (!hfHosts.has(parsed.hostname)) {
    return [rawUrl];
  }

  const origins: string[] = [];
  if (customMirror) origins.push(customMirror);
  if (opts.preferMirrorFirst) {
    origins.push(FALLBACK_HF_MIRROR, DEFAULT_HF_HOST);
  } else {
    origins.push(DEFAULT_HF_HOST, FALLBACK_HF_MIRROR);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const origin of origins) {
    try {
      const target = new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, origin).toString();
      if (!seen.has(target)) {
        seen.add(target);
        out.push(target);
      }
    } catch {}
  }
  if (!seen.has(rawUrl)) {
    out.push(rawUrl);
  }
  return out;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function isRetryableSpeechFetchError(err: unknown): boolean {
  if (!err) return true;
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const errObj = err as { message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } };
  const msg = `${String(errObj.message || err)} ${String(errObj.cause?.message || "")}`;
  const code = `${String(errObj.code || "")} ${String(errObj.cause?.code || "")}`;
  const combined = `${msg} ${code}`;
  if (/aborted|abort/i.test(combined) && !/ECONNABORTED/i.test(combined)) {
    return false;
  }
  return (
    /fetch failed|network|socket|tls|ssl|http2|timeout|timed out|unavailable|gateway|reset/i.test(combined) ||
    /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_/i.test(combined) ||
    err instanceof TypeError
  );
}

function getRequestUrlString(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export interface ResilientFetchOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetriesPerHost?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  readBodyInsideRetry?: boolean;
  env?: Record<string, string | undefined>;
  preferMirrorFirst?: boolean;
  onMirrorUsed?: (mirrorUrl: string, primaryUrl: string) => void;
}

function hasRangeHeader(input: RequestInfo | URL, init?: RequestInit): boolean {
  try {
    if (init?.headers) {
      const h = new Headers(init.headers);
      if (h.has("range")) return true;
    }
    if (input instanceof Request && input.headers.has("range")) {
      return true;
    }
  } catch {}
  return false;
}

function getRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (input instanceof Request && input.method) return input.method.toUpperCase();
  return "GET";
}

function cloneDecodedHeaders(headers: Headers): Headers {
  const clean = new Headers(headers);
  clean.delete("content-encoding");
  clean.delete("content-length");
  clean.delete("transfer-encoding");
  return clean;
}

export async function resilientFetchWithMirrors(
  input: RequestInfo | URL,
  init?: RequestInit,
  opts: ResilientFetchOptions = {}
): Promise<Response> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const sleepFn = opts.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxRetriesPerHost = opts.maxRetriesPerHost ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 300;
  const timeoutMs = opts.timeoutMs ?? 25000;
  const shouldBufferBody =
    Boolean(opts.readBodyInsideRetry) &&
    getRequestMethod(input, init) === "GET" &&
    !hasRangeHeader(input, init);

  const primaryUrl = getRequestUrlString(input);
  const candidates = buildHuggingFaceCandidateUrls(primaryUrl, {
    env: opts.env,
    preferMirrorFirst: opts.preferMirrorFirst
  });

  let lastError: unknown = null;
  let lastBadResponse: Response | null = null;

  for (let hostIdx = 0; hostIdx < candidates.length; hostIdx++) {
    const candidateUrl = candidates[hostIdx];

    for (let attempt = 0; attempt <= maxRetriesPerHost; attempt++) {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const timeoutController = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const onCallerAbort = () => timeoutController.abort();
      if (init?.signal) {
        init.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timeoutHandle = setTimeout(() => timeoutController.abort(), timeoutMs);
        timeoutHandle.unref?.();
      }

      try {
        let reqInput: RequestInfo | URL;
        let reqInit: RequestInit | undefined;
        if (candidateUrl === primaryUrl && !(input instanceof Request)) {
          reqInput = input;
          reqInit = { ...(init || {}), signal: timeoutController.signal };
        } else if (input instanceof Request) {
          reqInput = new Request(candidateUrl, {
            method: input.method,
            headers: init?.headers ?? input.headers,
            body: input.body,
            redirect: input.redirect,
            signal: timeoutController.signal
          });
          reqInit = undefined;
        } else {
          reqInput = candidateUrl;
          reqInit = { ...(init || {}), signal: timeoutController.signal };
        }

        const response = await fetchFn(reqInput, reqInit);

        // Return successful responses as well as non-retryable client responses (e.g. 404, 401)
        // immediately, because @huggingface/transformers checks 404 on optional model files.
        if (response.ok || !isRetryableHttpStatus(response.status)) {
          if (shouldBufferBody && response.ok) {
            // Drain body inside the retry/mirror guard so mid-stream socket drops on large ONNX
            // downloads (e.g. HuggingFace -> Xet/LFS CDN resets) automatically retry & fail over.
            const ab = await response.arrayBuffer();
            if (hostIdx > 0) {
              opts.onMirrorUsed?.(candidateUrl, primaryUrl);
            }
            return new Response(ab, {
              status: response.status,
              statusText: response.statusText,
              headers: cloneDecodedHeaders(response.headers)
            });
          }
          if (hostIdx > 0 && response.ok) {
            opts.onMirrorUsed?.(candidateUrl, primaryUrl);
          }
          return response;
        }

        lastBadResponse = response;
        lastError = new Error(`HTTP ${response.status} fetching ${candidateUrl}`);
      } catch (err) {
        if (init?.signal?.aborted) {
          throw err;
        }
        lastError = err;
        const retryable =
          err instanceof Error && err.name === "AbortError"
            ? true // Timeout triggered by timeoutController
            : isRetryableSpeechFetchError(err);
        if (!retryable) {
          throw err;
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (init?.signal) {
          init.signal.removeEventListener("abort", onCallerAbort);
        }
      }

      if (attempt < maxRetriesPerHost && baseDelayMs > 0) {
        await sleepFn(baseDelayMs * Math.pow(2, attempt));
      }
    }
  }

  if (lastBadResponse) {
    return lastBadResponse;
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || "fetch failed"));
}

/**
 * Removes DC offset and sub-80Hz low-frequency room hum / mic rumble using a
 * lightweight single-pole IIR high-pass filter so ASR encoders receive crisp vocal formants.
 */
export function removeDcAndHighPass(
  samples: Float32Array,
  sampleRate = 16000,
  cutoffHz = 80
): Float32Array {
  const n = samples.length;
  if (n === 0) return samples;
  let mean = 0;
  for (let i = 0; i < n; i++) {
    mean += samples[i];
  }
  mean /= n;

  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);

  const out = new Float32Array(n);
  let prevX = samples[0] - mean;
  let prevY = 0;
  out[0] = 0;
  for (let i = 1; i < n; i++) {
    const x = samples[i] - mean;
    const y = alpha * (prevY + x - prevX);
    out[i] = y;
    prevY = y;
    prevX = x;
  }
  return out;
}

/**
 * Converts normalized Float32 PCM (-1..1) back to signed 16-bit little-endian PCM buffer.
 */
export function float32ToInt16PcmBuffer(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return out;
}

export function getSherpaPlatformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const normalizedPlatform = platform === "win32" ? "win" : platform;
  if (
    (normalizedPlatform === "win" && (arch === "x64" || arch === "arm64" || arch === "ia32")) ||
    (normalizedPlatform === "darwin" && (arch === "x64" || arch === "arm64")) ||
    (normalizedPlatform === "linux" && (arch === "x64" || arch === "arm64"))
  ) {
    return `sherpa-onnx-${normalizedPlatform}-${arch}`;
  }
  return null;
}

export function prependDirToPathEnv(
  currentPath: string | undefined,
  dirToAdd: string,
  delimiter: string = path.delimiter
): string {
  const cleanDir = dirToAdd.trim();
  if (!cleanDir) return currentPath || "";
  const existing = (currentPath || "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalizedTarget = process.platform === "win32" ? cleanDir.toLowerCase() : cleanDir;
  const alreadyPresent = existing.some((entry) =>
    (process.platform === "win32" ? entry.toLowerCase() : entry) === normalizedTarget
  );
  if (alreadyPresent) return currentPath || cleanDir;
  return [cleanDir, ...existing].join(delimiter);
}

export function findSherpaNativePackageDir(
  startDirs: string[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const pkgName = getSherpaPlatformPackageName(platform, arch);
  if (!pkgName) return null;

  for (const baseDir of startDirs) {
    if (!baseDir) continue;
    const candidates = [
      path.join(baseDir, pkgName),
      path.join(baseDir, "node_modules", pkgName)
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(path.join(candidate, "sherpa-onnx.node"))) {
          return candidate;
        }
      } catch {
        // Ignore inaccessible paths
      }
    }
  }
  return null;
}

export function isMissingNativeSpeechAddonError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    /Could not find sherpa-onnx-node/i.test(msg) ||
    /Cannot find module ['"]sherpa-onnx(?:-node|-[a-z0-9-]+)['"]/i.test(msg) ||
    /sherpa-onnx-node OnlineRecognizer export missing/i.test(msg)
  );
}

export function findOnnxRuntimeNodeWinBinDir(
  searchRoots: string[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  if (platform !== "win32") return null;
  const normalizedArch = arch === "arm64" ? "arm64" : "x64";
  for (const root of searchRoots) {
    if (!root) continue;
    const candidates = [
      path.join(root, "bin", "napi-v6", "win32", normalizedArch),
      path.join(root, "onnxruntime-node", "bin", "napi-v6", "win32", normalizedArch),
      path.join(root, "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", normalizedArch)
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(path.join(candidate, "onnxruntime_binding.node"))) {
          return candidate;
        }
      } catch {
        // Ignore inaccessible paths
      }
    }
  }
  return null;
}

export function isNativeBindingLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    /operating system cannot run %1/i.test(msg) ||
    /ERR_DLOPEN_FAILED/i.test(msg) ||
    /dynamic link library \(DLL\) initialization routine failed/i.test(msg) ||
    /specified (?:module|procedure) could not be found/i.test(msg) ||
    /\.node['"\s]/i.test(msg)
  );
}

export function resolveSpeechNumThreads(opts: {
  maxThreads?: number;
  env?: Record<string, string | undefined>;
  availableParallelism?: number;
  cgroupV2CpuMax?: string | null;
  cgroupV1QuotaUs?: string | null;
  cgroupV1PeriodUs?: string | null;
} = {}): number {
  const maxThreads = Math.max(1, opts.maxThreads ?? 2);
  const env = opts.env ?? process.env;

  let cgroupV2Raw = opts.cgroupV2CpuMax;
  if (cgroupV2Raw === undefined) {
    try {
      cgroupV2Raw = fs.existsSync("/sys/fs/cgroup/cpu.max")
        ? fs.readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim()
        : null;
    } catch {
      cgroupV2Raw = null;
    }
  }
  if (cgroupV2Raw) {
    const [quotaStr, periodStr] = cgroupV2Raw.trim().split(/\s+/);
    const quota = Number(quotaStr);
    const period = Number(periodStr);
    if (quotaStr !== "max" && Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      const cgroupCpus = Math.max(1, Math.floor(quota / period));
      return Math.max(1, Math.min(maxThreads, cgroupCpus));
    }
  }

  let v1QuotaRaw = opts.cgroupV1QuotaUs;
  let v1PeriodRaw = opts.cgroupV1PeriodUs;
  if (v1QuotaRaw === undefined || v1PeriodRaw === undefined) {
    try {
      v1QuotaRaw = fs.existsSync("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
        ? fs.readFileSync("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "utf8").trim()
        : null;
      v1PeriodRaw = fs.existsSync("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
        ? fs.readFileSync("/sys/fs/cgroup/cpu/cpu.cfs_period_us", "utf8").trim()
        : null;
    } catch {
      v1QuotaRaw = null;
      v1PeriodRaw = null;
    }
  }
  if (v1QuotaRaw && v1PeriodRaw) {
    const quota = Number(v1QuotaRaw);
    const period = Number(v1PeriodRaw);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      const cgroupCpus = Math.max(1, Math.floor(quota / period));
      return Math.max(1, Math.min(maxThreads, cgroupCpus));
    }
  }

  const hostParallelism =
    opts.availableParallelism ??
    (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) ??
    1;
  const normalizedHostCpus =
    Number.isFinite(hostParallelism) && hostParallelism > 0 ? Math.floor(hostParallelism) : 1;

  if (env.RENDER === "true" && normalizedHostCpus <= 1) {
    return 1;
  }

  return Math.max(1, Math.min(maxThreads, normalizedHostCpus));
}

/**
 * Controls automatic backend speech model warmup at server boot.
 * Paused by default in favor of zero-server-RAM client-side browser ASR;
 * set AI_BRIDGE_WARMUP_WHISPER=true (or AI_BRIDGE_SPEECH_MODE=server) to resume server warmup.
 */
export function shouldWarmUpLocalSpeechOnBoot(opts: {
  nodeEnv?: string;
  env?: Record<string, string | undefined>;
} = {}): boolean {
  const env = opts.env ?? process.env;
  const nodeEnv = opts.nodeEnv ?? env.NODE_ENV;
  if (nodeEnv === "test") return false;
  if (env.K_SERVICE) return false;
  const warmupFlag = String(env.AI_BRIDGE_WARMUP_WHISPER || "").trim().toLowerCase();
  const speechMode = String(env.AI_BRIDGE_SPEECH_MODE || "").trim().toLowerCase();
  return warmupFlag === "true" || warmupFlag === "1" || speechMode === "server";
}

