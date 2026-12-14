const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_HF_HOST = "https://huggingface.co";
const FALLBACK_HF_MIRROR = "https://hf-mirror.com";

const ALLOWED_DOUBLE_WORDS = new Set([
  "had",
  "that",
  "is",
  "do",
  "can",
  "was",
  "were",
  "so",
  "too"
]);

const SILENCE_HALLUCINATIONS = new Set([
  "you",
  "you.",
  "thank you",
  "thank you.",
  "thanks for watching",
  "thanks for watching.",
  "thank you for watching",
  "thank you for watching.",
  "bye",
  "bye.",
  "bye-bye",
  "bye-bye.",
  "okay",
  "okay.",
  "ok",
  "ok.",
  "yeah",
  "uh",
  "um",
  "hmm",
  "subtitles by",
  "amara.org",
  "[blank_audio]",
  "[silence]",
  "[music]",
  "(music)",
  "(silence)",
  "[applause]",
  "..."
]);

const TECH_TERM_REPLACEMENTS = [
  [/\b(?:no\s+js|no\.?\s*js|no\s+jason|no\s+jas|nogeas|nodjs|node\s+gs|node\s+js|node\s+dot\s+js)\b/gi, "Node.js"],
  [/\b(?:react\s+js|react\.js)\b/gi, "React.js"],
  [/\b(?:next\s+js|next\.js)\b/gi, "Next.js"],
  [/\b(?:express\s+js|express\.js)\b/gi, "Express.js"],
  [/\bvue\s+js\b/gi, "Vue.js"],
  [/\b(?:mongo\s+db|mongo\s+d\.?\s*b\.?)\b/gi, "MongoDB"],
  [/\b(?:mongos|mongoos)\b/gi, "Mongoose"],
  [/\b(?:post\s+gress(?:\s+sql)?|postgres\s+ql)\b/gi, "PostgreSQL"],
  [/\b(?:my\s+sql|my\s+sequel)\b/gi, "MySQL"],
  [/\btype\s+script\b/gi, "TypeScript"],
  [/\bjava\s+script\b/gi, "JavaScript"],
  [/\buse\s+effect\b/gi, "useEffect"],
  [/\buse\s+state\b/gi, "useState"],
  [/\buse\s+ref\b/gi, "useRef"],
  [/\buse\s+memo\b/gi, "useMemo"],
  [/\buse\s+callback\b/gi, "useCallback"],
  [/\buse\s+context\b/gi, "useContext"],
  [/\b(?:rest\s+api|rest\s+full)\b/gi, "REST API"],
  [/\bgraph\s+ql\b/gi, "GraphQL"],
  [/\bweb\s+sockets?\b/gi, (m) => (/s$/i.test(m) ? "WebSockets" : "WebSocket")],
  [/\bj\s*w\s*t\b/gi, "JWT"],
  [/\bo\s+auth\b/gi, "OAuth"],
  [/\bm\s+e\s+r\s+n\b/gi, "MERN"],
  [/\b(?:ci\s+cd|c\s+i\s+c\s+d)\b/gi, "CI/CD"],
  [/\b(?:red\s+is|redis|reddest(?=\s+(?:pub|cache|cluster|stream|queue)))\b/gi, "Redis"],
  [/\bcube\s+control\b/gi, "kubectl"],
  [/\b(?:kube\s+netes|cube\s+ernetes|coober\s+nettes|coopernatis|coopernetties|cooperneties|cubernities|cubanetes)\b/gi, "Kubernetes"],
  [/\bdocker\s+compose\b/gi, "Docker Compose"],
  [/\b(?:micro\s+services|macroservices|macro\s+services|might\s+grow\s+services)\b/gi, "microservices"],
  [/\b(?:micro\s+service|macroservice|might\s+grow\s+service)\b/gi, "microservice"],
  [/\breact\s+fibre\b/gi, "React Fiber"],
  [/\bfibre\s+architecture\b/gi, "Fiber Architecture"],
  [/\bdynamic\s+programing\b/gi, "dynamic programming"],
  [/\b(?:movementam|moment\s+am|momentam)\b/gi, "momentum"],
  [/\bdehidration\b/gi, "dehydration"],
  [/\breconcilation\b/gi, "reconciliation"],
  [/\bmemoisation\b/gi, "memoization"]
];

function getLegacyTmpSpeechCacheDir(tmpdir = os.tmpdir()) {
  return path.join(tmpdir, "ai-bridge-speech");
}

function isWritableDirectoryCandidate(dirPath, probeWritability) {
  if (!probeWritability) return true;
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveElectronSpeechCacheDir(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const probe = opts.probeWritability !== false;
  const appUserDataPath = typeof opts.appUserDataPath === "string" ? opts.appUserDataPath.trim() : "";

  const candidates = [];
  const explicit = String(env.AI_BRIDGE_SPEECH_CACHE_DIR || "").trim();
  if (explicit) {
    candidates.push(path.resolve(explicit));
  }

  if (platform === "win32") {
    const localAppData = String(env.LOCALAPPDATA || "").trim() || path.join(homedir, "AppData", "Local");
    if (localAppData) {
      candidates.push(path.join(localAppData, "AI-Bridge", "speech-models"));
    }
    if (appUserDataPath) {
      candidates.push(path.join(appUserDataPath, "speech-models"));
    }
  } else if (platform === "darwin") {
    if (homedir) {
      candidates.push(path.join(homedir, "Library", "Caches", "ai-bridge-speech"));
    }
    if (appUserDataPath) {
      candidates.push(path.join(appUserDataPath, "speech-models"));
    }
  } else {
    if (appUserDataPath) {
      candidates.push(path.join(appUserDataPath, "speech-models"));
    }
    const xdgCache = String(env.XDG_CACHE_HOME || "").trim();
    if (xdgCache) {
      candidates.push(path.join(xdgCache, "ai-bridge-speech"));
    } else if (homedir && homedir !== "/") {
      candidates.push(path.join(homedir, ".cache", "ai-bridge-speech"));
    }
  }

  if (cwd && !String(cwd).includes("app.asar")) {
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

function migrateLegacySpeechCacheIfNeeded(
  targetCacheDir,
  legacyCacheDir = getLegacyTmpSpeechCacheDir()
) {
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
    const hasModelDataAlready = targetEntries.some(
      (name) => name === "transformers" || name === "zipformer-en"
    );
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

function toUnpackedAsarPath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return "";
  if (targetPath.includes("app.asar.unpacked")) return targetPath;
  if (!targetPath.includes("app.asar")) return targetPath;
  return targetPath.replace(/app\.asar(?=[/\\]|$)/g, "app.asar.unpacked");
}

function buildNativeSearchRoots(opts = {}) {
  const roots = [];
  const seen = new Set();
  const push = (val) => {
    if (!val || typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    roots.push(trimmed);
  };

  if (Array.isArray(opts.resolvedModuleDirs)) {
    for (const dir of opts.resolvedModuleDirs) {
      push(toUnpackedAsarPath(dir));
      push(dir);
    }
  }
  if (opts.resourcesPath) {
    push(path.join(opts.resourcesPath, "app.asar.unpacked", "node_modules"));
    push(path.join(opts.resourcesPath, "app.asar.unpacked"));
    push(path.join(opts.resourcesPath, "node_modules"));
  }
  if (opts.appPath) {
    push(path.join(toUnpackedAsarPath(opts.appPath), "node_modules"));
    push(toUnpackedAsarPath(opts.appPath));
  }
  if (opts.cwd) {
    push(opts.cwd);
  }
  return roots;
}

function getSherpaPlatformPackageName(
  platform = process.platform,
  arch = process.arch
) {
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

function prependDirToPathEnv(currentPath, dirToAdd, delimiter = path.delimiter) {
  const cleanDir = String(dirToAdd || "").trim();
  if (!cleanDir) return currentPath || "";
  const existing = String(currentPath || "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalizedTarget = process.platform === "win32" ? cleanDir.toLowerCase() : cleanDir;
  const alreadyPresent = existing.some(
    (entry) => (process.platform === "win32" ? entry.toLowerCase() : entry) === normalizedTarget
  );
  if (alreadyPresent) return currentPath || cleanDir;
  return [cleanDir, ...existing].join(delimiter);
}

function findSherpaNativePackageDir(
  startDirs,
  platform = process.platform,
  arch = process.arch
) {
  const pkgName = getSherpaPlatformPackageName(platform, arch);
  if (!pkgName) return null;

  for (const baseDir of startDirs) {
    if (!baseDir) continue;
    const candidates = [
      path.join(baseDir, pkgName),
      path.join(baseDir, "node_modules", pkgName)
    ];
    for (const candidate of candidates) {
      const unpacked = toUnpackedAsarPath(candidate);
      try {
        if (fs.existsSync(path.join(unpacked, "sherpa-onnx.node"))) {
          return unpacked;
        }
      } catch {}
    }
  }
  return null;
}

function findOnnxRuntimeNodeWinBinDir(
  searchRoots,
  platform = process.platform,
  arch = process.arch
) {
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
      const unpacked = toUnpackedAsarPath(candidate);
      try {
        if (fs.existsSync(path.join(unpacked, "onnxruntime_binding.node"))) {
          return unpacked;
        }
      } catch {}
    }
  }
  return null;
}

function findOnnxRuntimeWebDistDir(searchRoots) {
  for (const root of searchRoots) {
    if (!root) continue;
    const candidates = [
      path.join(root, "dist"),
      path.join(root, "onnxruntime-web", "dist"),
      path.join(root, "node_modules", "onnxruntime-web", "dist")
    ];
    for (const candidate of candidates) {
      const unpacked = toUnpackedAsarPath(candidate);
      try {
        if (fs.existsSync(path.join(unpacked, "ort.wasm.bundle.min.mjs"))) {
          return unpacked;
        }
      } catch {}
    }
  }
  return null;
}

function isMissingNativeSpeechAddonError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    /Could not find sherpa-onnx-node/i.test(msg) ||
    /Cannot find module ['"]sherpa-onnx(?:-node|-[a-z0-9-]+)['"]/i.test(msg) ||
    /sherpa-onnx-node OnlineRecognizer export missing/i.test(msg)
  );
}

function isNativeBindingLoadError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    /operating system cannot run %1/i.test(msg) ||
    /ERR_DLOPEN_FAILED/i.test(msg) ||
    /dynamic link library \(DLL\) initialization routine failed/i.test(msg) ||
    /specified (?:module|procedure) could not be found/i.test(msg) ||
    /\.node['"\s]/i.test(msg)
  );
}

function resolveElectronSpeechNumThreads(opts = {}) {
  const maxThreads = Math.max(1, opts.maxThreads ?? 4);
  const hostParallelism =
    opts.availableParallelism ??
    (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) ??
    2;
  const normalizedHostCpus =
    Number.isFinite(hostParallelism) && hostParallelism > 0 ? Math.floor(hostParallelism) : 2;
  return Math.max(1, Math.min(maxThreads, normalizedHostCpus));
}

function normalizeOrigin(urlStr) {
  const trimmed = String(urlStr || "").trim().replace(/\/+$/, "");
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function buildHuggingFaceCandidateUrls(rawUrl, opts = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [rawUrl];
  }

  const env = opts.env ?? process.env;
  const customMirror = normalizeOrigin(env.AI_BRIDGE_HF_MIRROR || env.HF_ENDPOINT);
  const hfHosts = new Set(["huggingface.co", "www.huggingface.co", "hf-mirror.com"]);
  if (customMirror) {
    try {
      hfHosts.add(new URL(customMirror).hostname);
    } catch {}
  }

  if (!hfHosts.has(parsed.hostname)) {
    return [rawUrl];
  }

  const origins = [];
  if (customMirror) origins.push(customMirror);
  if (opts.preferMirrorFirst) {
    origins.push(FALLBACK_HF_MIRROR, DEFAULT_HF_HOST);
  } else {
    origins.push(DEFAULT_HF_HOST, FALLBACK_HF_MIRROR);
  }

  const seen = new Set();
  const out = [];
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

function isRetryableHttpStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableSpeechFetchError(err) {
  if (!err) return true;
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const msg = `${String(err.message || err)} ${String(err.cause?.message || "")}`;
  const code = `${String(err.code || "")} ${String(err.cause?.code || "")}`;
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

function getRequestUrlString(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function cloneDecodedHeaders(headers) {
  const clean = new Headers(headers);
  clean.delete("content-encoding");
  clean.delete("content-length");
  clean.delete("transfer-encoding");
  return clean;
}

async function resilientFetchWithMirrors(input, init, opts = {}) {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const sleepFn = opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxRetriesPerHost = opts.maxRetriesPerHost ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 300;
  const timeoutMs = opts.timeoutMs ?? 25000;
  const method =
    (init?.method || (typeof Request !== "undefined" && input instanceof Request && input.method) || "GET").toUpperCase();
  const hasRange = (() => {
    try {
      if (init?.headers && new Headers(init.headers).has("range")) return true;
      if (typeof Request !== "undefined" && input instanceof Request && input.headers.has("range")) return true;
    } catch {}
    return false;
  })();
  const shouldBufferBody = Boolean(opts.readBodyInsideRetry) && method === "GET" && !hasRange;

  const primaryUrl = getRequestUrlString(input);
  const candidates = buildHuggingFaceCandidateUrls(primaryUrl, {
    env: opts.env,
    preferMirrorFirst: opts.preferMirrorFirst
  });

  let lastError = null;
  let lastBadResponse = null;

  for (let hostIdx = 0; hostIdx < candidates.length; hostIdx++) {
    const candidateUrl = candidates[hostIdx];

    for (let attempt = 0; attempt <= maxRetriesPerHost; attempt++) {
      if (init?.signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const timeoutController = new AbortController();
      let timeoutHandle = null;
      const onCallerAbort = () => timeoutController.abort();
      if (init?.signal) {
        init.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timeoutHandle = setTimeout(() => timeoutController.abort(), timeoutMs);
        timeoutHandle.unref?.();
      }

      try {
        let reqInput;
        let reqInit;
        if (candidateUrl === primaryUrl && (typeof Request === "undefined" || !(input instanceof Request))) {
          reqInput = input;
          reqInit = { ...(init || {}), signal: timeoutController.signal };
        } else if (typeof Request !== "undefined" && input instanceof Request) {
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
        if (response.ok || !isRetryableHttpStatus(response.status)) {
          if (shouldBufferBody && response.ok) {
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
            ? true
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

function removeDcAndHighPass(samples, sampleRate = 16000, cutoffHz = 80) {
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

function preparePcmFloat32(pcmInt16Buffer) {
  if (!Buffer.isBuffer(pcmInt16Buffer) || pcmInt16Buffer.length < 3200) {
    return { float32: null, rms: 0, peak: 0 };
  }

  const sampleCount = Math.floor(pcmInt16Buffer.length / 2);
  const raw = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    raw[i] = pcmInt16Buffer.readInt16LE(i * 2) / 32768;
  }

  const filtered = removeDcAndHighPass(raw, 16000, 80);

  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = filtered[i];
    sumSq += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
  }

  const rms = Math.sqrt(sumSq / sampleCount);
  if (rms < 0.0018 && peak < 0.01) {
    return { float32: null, rms, peak };
  }

  const frameLen = 320;
  const frameCount = Math.max(1, Math.floor(sampleCount / frameLen));
  const frameRms = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const offset = f * frameLen;
    let fSq = 0;
    for (let j = 0; j < frameLen; j++) {
      const v = filtered[offset + j];
      fSq += v * v;
    }
    frameRms[f] = Math.sqrt(fSq / frameLen);
  }

  const sortedRms = Array.from(frameRms).sort((a, b) => a - b);
  const p90Rms = sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))] || rms;
  const activeRmsThresh = Math.max(0.0016, p90Rms * 0.05);

  let firstActiveFrame = 0;
  let lastActiveFrame = frameCount - 1;
  while (firstActiveFrame < frameCount && frameRms[firstActiveFrame] < activeRmsThresh) {
    firstActiveFrame++;
  }
  while (lastActiveFrame > firstActiveFrame && frameRms[lastActiveFrame] < activeRmsThresh) {
    lastActiveFrame--;
  }

  const padSamples = 4000;
  const trimStart = Math.max(0, firstActiveFrame * frameLen - padSamples);
  const trimEnd = Math.min(sampleCount, (lastActiveFrame + 1) * frameLen + padSamples);
  const sliced = filtered.subarray(trimStart, trimEnd);

  if (sliced.length < 2400) {
    return { float32: null, rms, peak };
  }

  const normalized = new Float32Array(sliced.length);
  const effectiveRms = p90Rms > 0.002 ? p90Rms : rms;
  const gain = effectiveRms > 0.002 && effectiveRms < 0.18 ? Math.min(5.5, 0.18 / effectiveRms) : 1;

  for (let i = 0; i < sliced.length; i++) {
    const scaled = sliced[i] * gain;
    const abs = Math.abs(scaled);
    if (abs <= 0.9) {
      normalized[i] = scaled;
    } else {
      const sign = scaled < 0 ? -1 : 1;
      normalized[i] = sign * (0.9 + 0.1 * Math.tanh((abs - 0.9) / 0.1));
    }
  }

  return { float32: normalized, rms, peak };
}

function normalizeWordToken(word) {
  return String(word || "")
    .toLowerCase()
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "")
    .replace(/\.js$/i, "js");
}

function splitWords(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function cleanInterviewTranscript(rawText) {
  let text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  for (const [pattern, replacement] of TECH_TERM_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function deduplicateRepeatedPhrases(rawText) {
  let text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return "";

  const words = splitWords(text);
  if (words.length < 2) return text;
  const norm = words.map(normalizeWordToken);

  for (let n = Math.min(12, Math.floor(words.length / 2)); n >= 1; n--) {
    let i = 0;
    const out = [];
    const outNorm = [];
    let changed = false;

    while (i < words.length) {
      out.push(words[i]);
      outNorm.push(norm[i]);
      i++;

      if (outNorm.length >= n && i + n <= words.length) {
        while (i + n <= words.length) {
          let matches = true;
          for (let j = 0; j < n; j++) {
            const prevTok = outNorm[outNorm.length - n + j];
            const nextTok = norm[i + j];
            if (!prevTok || !nextTok || prevTok !== nextTok) {
              matches = false;
              break;
            }
          }
          if (matches && n === 1) {
            const tok = outNorm[outNorm.length - 1];
            if (tok.length <= 1 || ALLOWED_DOUBLE_WORDS.has(tok)) {
              matches = false;
            }
          }
          if (!matches) break;
          i += n;
          changed = true;
        }
      }
    }

    if (changed) {
      text = out.join(" ").replace(/\s+/g, " ").trim();
      return deduplicateRepeatedPhrases(text);
    }
  }

  return text;
}

function formatLiveStreamingDraft(rawText, options = {}) {
  const cleanedRaw = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!cleanedRaw) return "";

  const isMostlyUpper = /[A-Z]{2,}/.test(cleanedRaw) && cleanedRaw === cleanedRaw.toUpperCase();
  let working = isMostlyUpper ? cleanedRaw.toLowerCase() : cleanedRaw;

  working = working
    .replace(/\bi\b/g, "I")
    .replace(/\bi(['’](?:m|ve|ll|d))\b/gi, (_m, suf) => `I${suf.toLowerCase()}`);

  working = cleanInterviewTranscript(deduplicateRepeatedPhrases(working));
  if (!working) return "";

  if (options.capitalizeStart !== false) {
    working = working.charAt(0).toUpperCase() + working.slice(1);
  }
  return working;
}

function cleanSpeechTranscriptText(rawText, rms = 1) {
  if (!rawText || typeof rawText !== "string") return "";
  const preCleaned = rawText
    .replace(/\[BLANK_AUDIO\]/gi, "")
    .replace(/\[MUSIC\]/gi, "")
    .replace(/\[SILENCE\]/gi, "")
    .replace(/\(music\)/gi, "")
    .replace(/\(silence\)/gi, "")
    .replace(/\[inaudible\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!preCleaned) return "";
  const deduped = deduplicateRepeatedPhrases(preCleaned);
  if (!deduped) return "";
  const lower = deduped.toLowerCase();
  if (SILENCE_HALLUCINATIONS.has(lower) && rms < 0.08) {
    return "";
  }
  if (/^[^\w]+$/.test(deduped)) return "";
  return cleanInterviewTranscript(deduped);
}

module.exports = {
  DEFAULT_HF_HOST,
  FALLBACK_HF_MIRROR,
  getLegacyTmpSpeechCacheDir,
  resolveElectronSpeechCacheDir,
  migrateLegacySpeechCacheIfNeeded,
  toUnpackedAsarPath,
  buildNativeSearchRoots,
  getSherpaPlatformPackageName,
  prependDirToPathEnv,
  findSherpaNativePackageDir,
  findOnnxRuntimeNodeWinBinDir,
  findOnnxRuntimeWebDistDir,
  isMissingNativeSpeechAddonError,
  isNativeBindingLoadError,
  resolveElectronSpeechNumThreads,
  buildHuggingFaceCandidateUrls,
  isRetryableHttpStatus,
  isRetryableSpeechFetchError,
  resilientFetchWithMirrors,
  removeDcAndHighPass,
  preparePcmFloat32,
  cleanInterviewTranscript,
  deduplicateRepeatedPhrases,
  formatLiveStreamingDraft,
  cleanSpeechTranscriptText
};
