const fs = require("fs");
const path = require("path");
const { pipeline: streamPipeline } = require("stream/promises");
const {
  buildNativeSearchRoots,
  cleanSpeechTranscriptText,
  findOnnxRuntimeNodeWinBinDir,
  findOnnxRuntimeWebDistDir,
  findSherpaNativePackageDir,
  formatLiveStreamingDraft,
  isMissingNativeSpeechAddonError,
  isNativeBindingLoadError,
  migrateLegacySpeechCacheIfNeeded,
  prependDirToPathEnv,
  preparePcmFloat32,
  resilientFetchWithMirrors,
  resolveElectronSpeechCacheDir,
  resolveElectronSpeechNumThreads
} = require("./speech-helpers");

const MOONSHINE_MODEL =
  process.env.AI_BRIDGE_MOONSHINE_MODEL?.trim() || "onnx-community/moonshine-base-ONNX";
const WHISPER_FALLBACK_MODEL =
  process.env.AI_BRIDGE_WHISPER_MODEL?.trim() || "onnx-community/whisper-base.en";

const ZIPFORMER_BASE_URL =
  "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main";
const ZIPFORMER_FILES = {
  encoder: "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
  decoder: "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
  joiner: "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
  tokens: "tokens.txt"
};

const FAILURE_RETRY_COOLDOWN_MS = 30_000;
const MAX_UTTERANCE_BYTES = 16000 * 2 * 12;
const FIRST_INTERIM_MIN_BYTES = 16000 * 2 * 0.45;
const INTERIM_MIN_STEP_BYTES = 16000 * 2 * 0.35;
const ROLLING_OVERLAP_BYTES = 16000 * 2 * 0.9;
const ZIPFORMER_END_TAIL_PAD = new Float32Array(5120);

let configuredAppUserDataPath = "";
let configuredResourcesPath = "";
let configuredAppPath = "";
let speechCacheMigrated = false;
let preferHfMirror = false;

let activePipelinePromise = null;
let asrCooldownUntil = 0;
let lastAsrInitError = null;
let resolvedAsrEngine = null;
let resolvedAsrModel = null;

let streamingRecognizerPromise = null;
let streamingCooldownUntil = 0;
let lastStreamingInitError = null;
let streamingRecognizerReady = false;

let transformersModulePromise = null;
let asrInferenceLock = Promise.resolve();
let warmupPromise = null;

let statusSnapshot = {
  phase: "idle",
  progressPercent: 0,
  engine: null,
  model: null,
  label: null,
  streamingReady: false,
  asrReady: false,
  error: null
};

const downloadProgressByKey = new Map();
const statusListeners = new Set();
const activeSessions = new Map();
let nextSessionSeq = 1;

function configureDesktopSpeechPaths(opts = {}) {
  if (typeof opts.appUserDataPath === "string") {
    configuredAppUserDataPath = opts.appUserDataPath;
  }
  if (typeof opts.resourcesPath === "string") {
    configuredResourcesPath = opts.resourcesPath;
  }
  if (typeof opts.appPath === "string") {
    configuredAppPath = opts.appPath;
  }
}

function getSpeechDirs() {
  const speechCacheDir = resolveElectronSpeechCacheDir({
    appUserDataPath: configuredAppUserDataPath
  });
  return {
    speechCacheDir,
    transformersCacheDir: path.join(speechCacheDir, "transformers"),
    zipformerCacheDir: path.join(speechCacheDir, "zipformer-en")
  };
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function prepareSpeechCacheDirs() {
  const dirs = getSpeechDirs();
  ensureDir(dirs.speechCacheDir);
  ensureDir(dirs.transformersCacheDir);
  ensureDir(dirs.zipformerCacheDir);
  if (!speechCacheMigrated) {
    speechCacheMigrated = true;
    migrateLegacySpeechCacheIfNeeded(dirs.speechCacheDir);
  }
  return dirs;
}

function markMirrorPreferred() {
  preferHfMirror = true;
}

function getSpeechEngineInfo() {
  const asrEngine = resolvedAsrEngine || "local-moonshine";
  if (streamingRecognizerReady && resolvedAsrEngine) {
    const suffix = asrEngine === "local-whisper" ? "Zipformer + Whisper" : "Zipformer + Moonshine";
    return {
      engine: "local-streaming",
      model:
        asrEngine === "local-whisper"
          ? "zipformer-en-int8 + whisper-base-q8"
          : "zipformer-en-int8 + moonshine-base",
      label: `Desktop Local (${suffix})`
    };
  }
  if (streamingRecognizerReady) {
    return {
      engine: "local-streaming",
      model: "zipformer-en-int8",
      label: "Desktop Local (Zipformer Live)"
    };
  }
  if (asrEngine === "local-whisper") {
    return {
      engine: "local-whisper",
      model: resolvedAsrModel || WHISPER_FALLBACK_MODEL,
      label: "Desktop Local Whisper Base"
    };
  }
  return {
    engine: "local-moonshine",
    model: resolvedAsrModel || MOONSHINE_MODEL,
    label: "Desktop Local Moonshine Base"
  };
}

function getDesktopSpeechStatus() {
  return { ...statusSnapshot };
}

function subscribeDesktopSpeechStatus(listener) {
  if (typeof listener !== "function") return () => {};
  statusListeners.add(listener);
  try {
    listener(getDesktopSpeechStatus());
  } catch {}
  return () => statusListeners.delete(listener);
}

function emitStatusPatch(patch) {
  statusSnapshot = { ...statusSnapshot, ...patch };
  const snap = getDesktopSpeechStatus();
  for (const listener of statusListeners) {
    try {
      listener(snap);
    } catch {}
  }
}

function updateAggregateDownloadProgress() {
  let loadedSum = 0;
  let totalSum = 0;
  for (const item of downloadProgressByKey.values()) {
    if (!item || !Number.isFinite(item.total) || item.total <= 0) continue;
    totalSum += item.total;
    loadedSum += Math.min(item.total, Math.max(0, item.loaded || 0));
  }
  if (totalSum <= 0) return;
  const pct = Math.max(0, Math.min(99, Math.round((loadedSum / totalSum) * 100)));
  if (statusSnapshot.phase === "loading" && pct > statusSnapshot.progressPercent) {
    emitStatusPatch({ progressPercent: pct });
  }
}

function syncEngineReadyStatus() {
  if (!streamingRecognizerReady && !resolvedAsrEngine) return;
  const info = getSpeechEngineInfo();
  emitStatusPatch({
    phase: "ready",
    progressPercent: 100,
    engine: info.engine,
    model: info.model,
    label: info.label,
    streamingReady: streamingRecognizerReady,
    asrReady: Boolean(resolvedAsrEngine),
    error: null
  });
}

function runWithAsrLock(task) {
  const prev = asrInferenceLock;
  let release;
  asrInferenceLock = new Promise((resolve) => {
    release = resolve;
  });
  return prev.then(task).finally(() => {
    release();
  });
}

function getNativeSearchRootsForModule(pkgName) {
  const resolvedDirs = [];
  if (pkgName) {
    try {
      const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
      const pkgDir = path.dirname(pkgJsonPath);
      resolvedDirs.push(pkgDir);
      resolvedDirs.push(path.dirname(pkgDir));
    } catch {}
  }
  return buildNativeSearchRoots({
    resolvedModuleDirs: resolvedDirs,
    resourcesPath: configuredResourcesPath || process.resourcesPath || "",
    appPath: configuredAppPath || "",
    cwd: process.cwd()
  });
}

function ensureOnnxRuntimeLibraryPath() {
  if (process.platform !== "win32") return;
  const roots = getNativeSearchRootsForModule("onnxruntime-node");
  const binDir = findOnnxRuntimeNodeWinBinDir(roots, process.platform, process.arch);
  if (!binDir) return;
  process.env.PATH = prependDirToPathEnv(process.env.PATH, binDir);
  if (typeof process.env.Path === "string") {
    process.env.Path = prependDirToPathEnv(process.env.Path, binDir);
  }
}

function tryLoadNativeOnnxRuntimeNode() {
  ensureOnnxRuntimeLibraryPath();
  try {
    require("onnxruntime-node");
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function resolveTransformersCjsExports(mod) {
  if (!mod) return mod;
  if (typeof mod.pipeline === "function" && mod.env) return mod;
  if (mod.default && typeof mod.default.pipeline === "function") return mod.default;
  return mod;
}

async function loadTransformersWithWasmFallback() {
  const roots = getNativeSearchRootsForModule("onnxruntime-web");
  const wasmDistDir =
    findOnnxRuntimeWebDistDir(roots) ||
    path.join(process.cwd(), "node_modules", "onnxruntime-web", "dist");
  const ortBundlePath = path.join(wasmDistDir, "ort.wasm.bundle.min.mjs");
  const wasmBinaryPath = path.join(wasmDistDir, "ort-wasm-simd-threaded.wasm");
  const { pathToFileURL } = require("url");
  const dynamicImport = new Function("id", "return import(id)");
  const ortWeb = await dynamicImport(pathToFileURL(ortBundlePath).href);

  if (ortWeb.env?.wasm && fs.existsSync(wasmBinaryPath)) {
    ortWeb.env.wasm.wasmBinary = fs.readFileSync(wasmBinaryPath);
    ortWeb.env.wasm.numThreads = resolveElectronSpeechNumThreads({ maxThreads: 4 });
    ortWeb.env.wasm.wasmPaths = {};
  }

  const nodeModule = require("module");
  const origLoad = nodeModule._load;
  nodeModule._load = function patchedOnnxLoad(request, parent, isMain) {
    if (request === "onnxruntime-node") {
      return ortWeb;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    // Load via CommonJS require inside Electron main so module._load intercepts onnxruntime-node cleanly
    let tf;
    try {
      tf = resolveTransformersCjsExports(require("@huggingface/transformers"));
    } catch {
      tf = resolveTransformersCjsExports(await dynamicImport("@huggingface/transformers"));
    }
    const onnxEnv = tf?.env?.backends?.onnx;
    if (onnxEnv?.wasm) {
      onnxEnv.wasm.wasmPaths = undefined;
    }
    return tf;
  } finally {
    nodeModule._load = origLoad;
  }
}

function configureTransformersEnv(tf) {
  const { transformersCacheDir } = prepareSpeechCacheDirs();
  tf.env.cacheDir = transformersCacheDir;
  tf.env.useFSCache = true;
  tf.env.allowLocalModels = true;
  tf.env.allowRemoteModels = true;
  tf.env.fetch = (input, init) =>
    resilientFetchWithMirrors(input, init, {
      preferMirrorFirst: preferHfMirror,
      maxRetriesPerHost: 2,
      timeoutMs: 90_000,
      readBodyInsideRetry: true,
      onMirrorUsed: markMirrorPreferred
    });
}

async function loadTransformers() {
  if (!transformersModulePromise) {
    transformersModulePromise = (async () => {
      const nativeCheck = tryLoadNativeOnnxRuntimeNode();
      let tf;
      if (nativeCheck.ok) {
        try {
          tf = resolveTransformersCjsExports(require("@huggingface/transformers"));
        } catch {
          const dynamicImport = new Function("id", "return import(id)");
          tf = resolveTransformersCjsExports(await dynamicImport("@huggingface/transformers"));
        }
      } else if (isNativeBindingLoadError(nativeCheck.error)) {
        tf = await loadTransformersWithWasmFallback();
      } else {
        try {
          tf = resolveTransformersCjsExports(require("@huggingface/transformers"));
        } catch {
          const dynamicImport = new Function("id", "return import(id)");
          tf = resolveTransformersCjsExports(await dynamicImport("@huggingface/transformers"));
        }
      }
      configureTransformersEnv(tf);
      return tf;
    })().catch((err) => {
      transformersModulePromise = null;
      throw err;
    });
  }
  return transformersModulePromise;
}

async function ensureFileDownloaded(url, destPath, progressKey) {
  try {
    if (fs.existsSync(destPath) && fs.statSync(destPath).size > 100) {
      return;
    }
  } catch {}

  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  const res = await resilientFetchWithMirrors(url, undefined, {
    preferMirrorFirst: preferHfMirror,
    maxRetriesPerHost: 2,
    timeoutMs: 90_000,
    onMirrorUsed: markMirrorPreferred
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${path.basename(destPath)}`);
  }

  const totalBytes = Number(res.headers.get("content-length") || 0);
  let loadedBytes = 0;

  try {
    const outStream = fs.createWriteStream(tmpPath);
    if (totalBytes > 0 && res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      await new Promise((resolve, reject) => {
        outStream.on("error", reject);
        outStream.on("finish", resolve);
        (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                loadedBytes += value.byteLength;
                if (progressKey) {
                  downloadProgressByKey.set(progressKey, {
                    loaded: loadedBytes,
                    total: totalBytes
                  });
                  updateAggregateDownloadProgress();
                }
                if (!outStream.write(Buffer.from(value))) {
                  await new Promise((r) => outStream.once("drain", r));
                }
              }
            }
            outStream.end();
          } catch (err) {
            outStream.destroy();
            reject(err);
          }
        })();
      });
    } else {
      await streamPipeline(res.body, outStream);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function ensureSherpaNativeLibraryPath() {
  const roots = getNativeSearchRootsForModule("sherpa-onnx-node");
  const nativeDir = findSherpaNativePackageDir(roots, process.platform, process.arch);
  if (!nativeDir) return;
  if (process.platform === "win32") {
    process.env.PATH = prependDirToPathEnv(process.env.PATH, nativeDir);
    if (typeof process.env.Path === "string") {
      process.env.Path = prependDirToPathEnv(process.env.Path, nativeDir);
    }
  } else if (process.platform === "linux") {
    process.env.LD_LIBRARY_PATH = prependDirToPathEnv(process.env.LD_LIBRARY_PATH, nativeDir);
  } else if (process.platform === "darwin") {
    process.env.DYLD_LIBRARY_PATH = prependDirToPathEnv(process.env.DYLD_LIBRARY_PATH, nativeDir);
  }
}

function loadSherpaOnnx() {
  ensureSherpaNativeLibraryPath();
  const mod = require("sherpa-onnx-node");
  const resolved = mod?.default?.OnlineRecognizer ? mod.default : mod;
  if (!resolved?.OnlineRecognizer) {
    throw new Error("sherpa-onnx-node OnlineRecognizer export missing");
  }
  return resolved;
}

function hasModelFilesInCache(modelId, requiredOnnxSubstrings) {
  try {
    const { transformersCacheDir } = getSpeechDirs();
    const modelDir = path.join(transformersCacheDir, ...modelId.split("/"));
    const onnxDir = path.join(modelDir, "onnx");
    if (!fs.existsSync(path.join(modelDir, "config.json")) || !fs.existsSync(onnxDir)) {
      return false;
    }
    const onnxFiles = fs.readdirSync(onnxDir).filter((name) => {
      if (!name.endsWith(".onnx")) return false;
      try {
        return fs.statSync(path.join(onnxDir, name)).size > 100_000;
      } catch {
        return false;
      }
    });
    if (onnxFiles.length === 0) return false;
    if (requiredOnnxSubstrings && requiredOnnxSubstrings.length > 0) {
      return requiredOnnxSubstrings.every((sub) => onnxFiles.some((f) => f.includes(sub)));
    }
    return true;
  } catch {
    return false;
  }
}

function makeTransformersProgressCallback(modelId) {
  return (ev) => {
    if (!ev || ev.status !== "progress") return;
    const file = String(ev.file || "");
    if (!file) return;
    const total = Number(ev.total || 0);
    const loaded = Number(ev.loaded || 0);
    if (total > 0) {
      downloadProgressByKey.set(`${modelId}:${file}`, { loaded, total });
      updateAggregateDownloadProgress();
    }
  };
}

async function loadAsrPipelineWithOfflineRecovery(
  transformers,
  modelId,
  dtype = "q8",
  requiredOnnxSubstrings
) {
  const progress_callback = makeTransformersProgressCallback(modelId);
  if (hasModelFilesInCache(modelId, requiredOnnxSubstrings)) {
    try {
      return await transformers.pipeline("automatic-speech-recognition", modelId, {
        dtype,
        local_files_only: true
      });
    } catch {}
  }

  try {
    return await transformers.pipeline("automatic-speech-recognition", modelId, {
      dtype,
      progress_callback
    });
  } catch (onlineErr) {
    try {
      return await transformers.pipeline("automatic-speech-recognition", modelId, {
        dtype,
        local_files_only: true
      });
    } catch {
      throw onlineErr;
    }
  }
}

async function getStreamingRecognizer() {
  if (!streamingRecognizerPromise) {
    if (Date.now() < streamingCooldownUntil && lastStreamingInitError) {
      throw new Error(lastStreamingInitError);
    }
    const { zipformerCacheDir } = prepareSpeechCacheDirs();
    streamingRecognizerPromise = (async () => {
      try {
        const sherpa = loadSherpaOnnx();

        const encoderPath = path.join(zipformerCacheDir, ZIPFORMER_FILES.encoder);
        const decoderPath = path.join(zipformerCacheDir, ZIPFORMER_FILES.decoder);
        const joinerPath = path.join(zipformerCacheDir, ZIPFORMER_FILES.joiner);
        const tokensPath = path.join(zipformerCacheDir, ZIPFORMER_FILES.tokens);

        await Promise.all([
          ensureFileDownloaded(`${ZIPFORMER_BASE_URL}/${ZIPFORMER_FILES.encoder}`, encoderPath, "zipformer:encoder"),
          ensureFileDownloaded(`${ZIPFORMER_BASE_URL}/${ZIPFORMER_FILES.decoder}`, decoderPath, "zipformer:decoder"),
          ensureFileDownloaded(`${ZIPFORMER_BASE_URL}/${ZIPFORMER_FILES.joiner}`, joinerPath, "zipformer:joiner"),
          ensureFileDownloaded(`${ZIPFORMER_BASE_URL}/${ZIPFORMER_FILES.tokens}`, tokensPath, "zipformer:tokens")
        ]);

        const recognizer = new sherpa.OnlineRecognizer({
          featConfig: { sampleRate: 16000, featureDim: 80 },
          modelConfig: {
            transducer: {
              encoder: encoderPath,
              decoder: decoderPath,
              joiner: joinerPath
            },
            tokens: tokensPath,
            numThreads: resolveElectronSpeechNumThreads({ maxThreads: 4 }),
            provider: "cpu",
            debug: 0
          },
          decodingMethod: "modified_beam_search",
          maxActivePaths: 4,
          enableEndpoint: 1,
          rule1MinTrailingSilence: 2.4,
          rule2MinTrailingSilence: 0.75,
          rule3MinUtteranceLength: 20
        });

        streamingRecognizerReady = true;
        streamingCooldownUntil = 0;
        lastStreamingInitError = null;
        syncEngineReadyStatus();
        return recognizer;
      } catch (err) {
        streamingRecognizerPromise = null;
        streamingRecognizerReady = false;
        const msg = err instanceof Error ? err.message : String(err);
        const fullMsg = `Streaming Zipformer initialization failed: ${msg}`;
        lastStreamingInitError = fullMsg;
        streamingCooldownUntil =
          Date.now() + (isMissingNativeSpeechAddonError(err) ? 600_000 : FAILURE_RETRY_COOLDOWN_MS);
        throw new Error(fullMsg);
      }
    })();
  }
  return streamingRecognizerPromise;
}

async function getAsrPipeline() {
  if (!activePipelinePromise) {
    if (Date.now() < asrCooldownUntil && lastAsrInitError) {
      throw new Error(lastAsrInitError);
    }
    prepareSpeechCacheDirs();
    activePipelinePromise = (async () => {
      try {
        const transformers = await loadTransformers();
        configureTransformersEnv(transformers);

        try {
          const fn = await loadAsrPipelineWithOfflineRecovery(
            transformers,
            MOONSHINE_MODEL,
            { encoder_model: "fp32", decoder_model_merged: "q8" },
            ["encoder_model.onnx", "decoder_model_merged"]
          );
          asrCooldownUntil = 0;
          lastAsrInitError = null;
          resolvedAsrEngine = "local-moonshine";
          resolvedAsrModel = MOONSHINE_MODEL;
          syncEngineReadyStatus();
          return { fn, engine: "local-moonshine", model: MOONSHINE_MODEL };
        } catch {}

        try {
          const fn = await loadAsrPipelineWithOfflineRecovery(
            transformers,
            MOONSHINE_MODEL,
            "q8",
            ["encoder_model_quantized.onnx", "decoder_model_merged"]
          );
          asrCooldownUntil = 0;
          lastAsrInitError = null;
          resolvedAsrEngine = "local-moonshine";
          resolvedAsrModel = MOONSHINE_MODEL;
          syncEngineReadyStatus();
          return { fn, engine: "local-moonshine", model: MOONSHINE_MODEL };
        } catch {
          const fn = await loadAsrPipelineWithOfflineRecovery(
            transformers,
            WHISPER_FALLBACK_MODEL,
            "q8"
          );
          asrCooldownUntil = 0;
          lastAsrInitError = null;
          resolvedAsrEngine = "local-whisper";
          resolvedAsrModel = WHISPER_FALLBACK_MODEL;
          syncEngineReadyStatus();
          return { fn, engine: "local-whisper", model: WHISPER_FALLBACK_MODEL };
        }
      } catch (err) {
        activePipelinePromise = null;
        const msg = err instanceof Error ? err.message : "Could not load local desktop speech model.";
        const fullMsg = `Local desktop speech initialization failed: ${msg}`;
        lastAsrInitError = fullMsg;
        asrCooldownUntil = Date.now() + FAILURE_RETRY_COOLDOWN_MS;
        throw new Error(fullMsg);
      }
    })();
  }
  return activePipelinePromise;
}

async function warmUpDesktopSpeech() {
  if (statusSnapshot.phase === "ready" && streamingRecognizerReady && resolvedAsrEngine) {
    return getDesktopSpeechStatus();
  }
  if (warmupPromise) {
    return warmupPromise;
  }

  emitStatusPatch({ phase: "loading", error: null });

  warmupPromise = Promise.allSettled([getStreamingRecognizer(), getAsrPipeline()])
    .then(([streamingRes, asrRes]) => {
      if (streamingRes.status === "fulfilled" || asrRes.status === "fulfilled") {
        syncEngineReadyStatus();
        return getDesktopSpeechStatus();
      }
      const errMsg =
        asrRes.reason?.message ||
        streamingRes.reason?.message ||
        "Desktop local speech models could not be initialized.";
      emitStatusPatch({
        phase: "error",
        error: errMsg
      });
      return getDesktopSpeechStatus();
    })
    .finally(() => {
      warmupPromise = null;
    });

  return warmupPromise;
}

async function createLocalStreamingSession() {
  const recognizer = await getStreamingRecognizer();
  let stream = recognizer.createStream();
  let inputFinishedCalled = false;
  let runningPeak = 0.22;
  let hpfPrevX = 0;
  let hpfPrevY = 0;
  const hpfAlpha = 0.969;

  const replaceFreshStream = () => {
    stream = recognizer.createStream();
    inputFinishedCalled = false;
    runningPeak = 0.22;
    hpfPrevX = 0;
    hpfPrevY = 0;
  };

  const decodeInt16Chunk = (pcmInt16Buffer) => {
    if (!Buffer.isBuffer(pcmInt16Buffer) || pcmInt16Buffer.length < 2) return null;
    const n = Math.floor(pcmInt16Buffer.length / 2);
    const samples = new Float32Array(n);
    let chunkPeak = 0;

    for (let i = 0; i < n; i++) {
      const x = pcmInt16Buffer.readInt16LE(i * 2) / 32768;
      const y = hpfAlpha * (hpfPrevY + x - hpfPrevX);
      hpfPrevX = x;
      hpfPrevY = y;
      samples[i] = y;
      const abs = Math.abs(y);
      if (abs > chunkPeak) chunkPeak = abs;
    }

    if (chunkPeak > 0.008) {
      runningPeak = runningPeak * 0.85 + chunkPeak * 0.15;
    }
    const gain = runningPeak > 0.01 && runningPeak < 0.24 ? Math.min(4.5, 0.24 / runningPeak) : 1;
    if (gain > 1.05) {
      for (let i = 0; i < n; i++) {
        const scaled = samples[i] * gain;
        samples[i] = Math.max(-0.95, Math.min(0.95, scaled));
      }
    }
    return samples;
  };

  return {
    pushPcm16(pcmInt16Buffer, options = {}) {
      if (inputFinishedCalled) {
        replaceFreshStream();
      }
      const samples = decodeInt16Chunk(pcmInt16Buffer);
      if (samples && samples.length > 0) {
        stream.acceptWaveform({ sampleRate: 16000, samples });
        while (recognizer.isReady(stream)) {
          recognizer.decode(stream);
        }
      }
      const rawText = String(recognizer.getResult(stream)?.text || "").trim();
      const text = formatLiveStreamingDraft(rawText, {
        capitalizeStart: options.capitalizeStart !== false
      });
      return {
        text,
        rawText,
        isEndpoint: recognizer.isEndpoint(stream)
      };
    },
    finish(options = {}) {
      try {
        if (!inputFinishedCalled) {
          inputFinishedCalled = true;
          stream.acceptWaveform({ sampleRate: 16000, samples: ZIPFORMER_END_TAIL_PAD });
          stream.inputFinished();
        }
        while (recognizer.isReady(stream)) {
          recognizer.decode(stream);
        }
      } catch {}
      const rawText = String(recognizer.getResult(stream)?.text || "").trim();
      const text = formatLiveStreamingDraft(rawText, {
        capitalizeStart: options.capitalizeStart !== false
      });
      replaceFreshStream();
      return { text, rawText };
    },
    reset() {
      replaceFreshStream();
    }
  };
}

function createTextStreamer(transformers, engine, tokenizer, onPiece) {
  if (!tokenizer) return undefined;
  const Ctor =
    engine === "local-moonshine"
      ? transformers.TextStreamer || transformers.WhisperTextStreamer
      : transformers.WhisperTextStreamer || transformers.TextStreamer;
  if (!Ctor) return undefined;
  try {
    return new Ctor(tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: onPiece
    });
  } catch {
    return undefined;
  }
}

function splitAudioForMoonshine(float32Samples, sampleRate = 16000) {
  const maxSingleSamples = sampleRate * 13;
  if (float32Samples.length <= maxSingleSamples) {
    return [float32Samples];
  }
  const windowSamples = sampleRate * 11;
  const stepSamples = sampleRate * 9;
  const minTailSamples = Math.round(sampleRate * 0.45);
  const chunks = [];
  for (let start = 0; start < float32Samples.length; start += stepSamples) {
    const end = Math.min(float32Samples.length, start + windowSamples);
    const slice = float32Samples.subarray(start, end);
    if (slice.length >= minTailSamples || chunks.length === 0) {
      chunks.push(slice);
    }
    if (end >= float32Samples.length) break;
  }
  return chunks;
}

function mergeTranscriptOverlapSimple(committed, incoming) {
  const left = String(committed || "").replace(/\s+/g, " ").trim();
  const right = String(incoming || "").replace(/\s+/g, " ").trim();
  if (!left) return right;
  if (!right) return left;

  const leftWords = left.split(" ");
  const rightWords = right.split(" ");
  const norm = (w) => w.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "");
  const leftNorm = leftWords.map(norm);
  const rightNorm = rightWords.map(norm);

  const maxK = Math.min(8, leftNorm.length, rightNorm.length);
  let overlapLen = 0;
  for (let k = maxK; k >= 1; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      const a = leftNorm[leftNorm.length - k + i];
      const b = rightNorm[i];
      if (!a || !b || a !== b) {
        matched = false;
        break;
      }
    }
    if (matched) {
      overlapLen = k;
      break;
    }
  }

  if (overlapLen > 0) {
    const prefix = leftWords.slice(0, leftWords.length - overlapLen);
    return [...prefix, ...rightWords].join(" ").replace(/\s+/g, " ").trim();
  }
  return `${left} ${right}`.replace(/\s+/g, " ").trim();
}

function toNodePcmBuffer(raw) {
  if (!raw) return Buffer.alloc(0);
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) return Buffer.from(raw);
  return Buffer.alloc(0);
}

async function transcribePcm16Streaming(pcmInt16Buffer, options = {}) {
  const startMs = Date.now();
  const buf = toNodePcmBuffer(pcmInt16Buffer);
  const { float32, rms } = preparePcmFloat32(buf);
  if (!float32) {
    return { ok: true, text: "", skippedSilence: true, durationMs: Date.now() - startMs };
  }
  if (options.signal?.aborted) {
    return { ok: true, text: "", skippedSilence: true, durationMs: Date.now() - startMs };
  }

  const [transformers, asr] = await Promise.all([loadTransformers(), getAsrPipeline()]);
  if (options.signal?.aborted) {
    return { ok: true, text: "", skippedSilence: true, durationMs: Date.now() - startMs };
  }

  const windows =
    asr.engine === "local-moonshine"
      ? splitAudioForMoonshine(float32, 16000)
      : [float32];

  let combinedText = "";
  for (let wIdx = 0; wIdx < windows.length; wIdx++) {
    if (options.signal?.aborted) {
      return { ok: true, text: "", skippedSilence: true, durationMs: Date.now() - startMs };
    }
    const windowSamples = windows[wIdx];
    let streamedRaw = "";
    let lastPartialEmitted = "";

    const streamer =
      options.onPartialText && windows.length === 1
        ? createTextStreamer(transformers, asr.engine, asr.fn.tokenizer, (piece) => {
            if (options.signal?.aborted) return;
            streamedRaw += piece;
            const partialClean = cleanSpeechTranscriptText(streamedRaw, rms);
            if (partialClean && partialClean !== lastPartialEmitted) {
              lastPartialEmitted = partialClean;
              options.onPartialText(partialClean);
            }
          })
        : undefined;

    const inferOptions = {
      repetition_penalty: 1.15,
      no_repeat_ngram_size: 4
    };
    if (asr.engine === "local-whisper" && windowSamples.length > 16000 * 24) {
      inferOptions.chunk_length_s = 12;
      inferOptions.stride_length_s = 2;
    }
    if (streamer) {
      inferOptions.streamer = streamer;
    }

    const result = await runWithAsrLock(async () => {
      if (options.signal?.aborted) return null;
      return asr.fn(windowSamples, inferOptions);
    });
    if (options.signal?.aborted && !result) {
      return { ok: true, text: "", skippedSilence: true, durationMs: Date.now() - startMs };
    }

    const segmentText = cleanSpeechTranscriptText(result?.text || streamedRaw || "", rms);
    if (segmentText) {
      combinedText = combinedText
        ? mergeTranscriptOverlapSimple(combinedText, segmentText)
        : segmentText;
    }
  }

  const info = getSpeechEngineInfo();
  return {
    ok: true,
    text: combinedText,
    engine: asr.engine,
    label: info.label,
    durationMs: Date.now() - startMs
  };
}

function flushSessionUtterance(session, isRolling = false) {
  if (!session || session.closed || session.utteranceChunks.length === 0) return;

  const merged = Buffer.concat(session.utteranceChunks);
  if (session.activeInterimAbort) {
    try {
      session.activeInterimAbort.abort();
    } catch {}
    session.activeInterimAbort = null;
  }

  let zipformerFallbackDraft = "";
  if (session.localStream) {
    try {
      const finished = isRolling
        ? session.localStream.pushPcm16(Buffer.alloc(0), { capitalizeStart: !session.hasRollingContext })
        : session.localStream.finish({ capitalizeStart: !session.hasRollingContext });
      zipformerFallbackDraft = finished.text || session.lastInterimTextForSeq;
      if (isRolling) {
        session.localStream.reset();
      }
    } catch {
      zipformerFallbackDraft = session.lastInterimTextForSeq;
    }
  } else {
    zipformerFallbackDraft = session.lastInterimTextForSeq;
  }

  if (isRolling) {
    const overlapStart = Math.max(0, merged.length - ROLLING_OVERLAP_BYTES);
    const tailOverlap = Buffer.from(merged.subarray(overlapStart));
    session.utteranceChunks = tailOverlap.length > 0 ? [tailOverlap] : [];
    session.utteranceBytes = tailOverlap.length;
    session.hasRollingContext = true;
    if (session.localStream && tailOverlap.length > 0) {
      try {
        session.localStream.pushPcm16(tailOverlap, { capitalizeStart: false });
      } catch {}
    }
  } else {
    session.utteranceChunks = [];
    session.utteranceBytes = 0;
    session.hasRollingContext = false;
    if (!session.localStream && session.pendingLocalStream) {
      session.localStream = session.pendingLocalStream;
      session.pendingLocalStream = null;
    }
  }

  session.lastInterimBytes = 0;
  session.pendingInterim = false;
  const currentSeq = session.seqCounter++;
  session.lastInterimTextForSeq = "";

  session.localQueue = session.localQueue
    .then(async () => {
      if (session.forceDestroyed) return;
      let lastFinalPartial = "";
      const result = await transcribePcm16Streaming(merged, {
        onPartialText: session.localStream
          ? undefined
          : (partial) => {
              if (session.forceDestroyed || !partial || partial === lastFinalPartial) return;
              lastFinalPartial = partial;
              session.emit({
                type: "interim",
                sessionId: session.id,
                text: partial,
                seq: currentSeq,
                isPartialStream: true
              });
            }
      });
      if (session.forceDestroyed) return;
      const finalText = (result?.text || zipformerFallbackDraft || "").trim();
      if (finalText) {
        const engineLabel = getSpeechEngineInfo().label;
        session.emit({
          type: "final",
          sessionId: session.id,
          text: finalText,
          engine: result?.engine || (session.localStream ? "local-streaming" : "local-moonshine"),
          label: result?.label || engineLabel,
          durationMs: result?.durationMs,
          seq: currentSeq
        });
      }
    })
    .catch((err) => {
      if (zipformerFallbackDraft && !session.forceDestroyed) {
        session.emit({
          type: "final",
          sessionId: session.id,
          text: zipformerFallbackDraft,
          engine: "local-streaming",
          label: "Desktop Local (Zipformer)",
          seq: currentSeq
        });
        return;
      }
      if (!session.forceDestroyed) {
        session.emit({
          type: "error",
          sessionId: session.id,
          error: err instanceof Error ? err.message : "Desktop speech transcription failed."
        });
      }
    });
}

function runFallbackInterimPass(session) {
  if (!session || session.closed || session.utteranceChunks.length === 0) return;
  if (session.interimBusy) {
    session.pendingInterim = true;
    return;
  }

  session.interimBusy = true;
  session.pendingInterim = false;
  session.lastInterimBytes = session.utteranceBytes;
  const targetSeq = session.seqCounter;
  const snapshot = Buffer.concat(session.utteranceChunks);
  const abortCtrl = new AbortController();
  session.activeInterimAbort = abortCtrl;

  transcribePcm16Streaming(snapshot, {
    signal: abortCtrl.signal,
    onPartialText: (partial) => {
      if (session.closed || abortCtrl.signal.aborted || targetSeq !== session.seqCounter) return;
      if (partial && partial !== session.lastInterimTextForSeq) {
        session.lastInterimTextForSeq = partial;
        session.emit({
          type: "interim",
          sessionId: session.id,
          text: partial,
          seq: targetSeq,
          isPartialStream: true
        });
      }
    }
  })
    .then((result) => {
      if (
        !session.closed &&
        !abortCtrl.signal.aborted &&
        targetSeq === session.seqCounter &&
        result?.text &&
        result.text !== session.lastInterimTextForSeq
      ) {
        session.lastInterimTextForSeq = result.text;
        session.emit({
          type: "interim",
          sessionId: session.id,
          text: result.text,
          seq: targetSeq,
          durationMs: result.durationMs,
          isPartialStream: false
        });
      }
    })
    .catch(() => {})
    .finally(() => {
      if (session.activeInterimAbort === abortCtrl) {
        session.activeInterimAbort = null;
      }
      session.interimBusy = false;
      if (
        session.pendingInterim &&
        !session.closed &&
        session.utteranceChunks.length > 0 &&
        targetSeq === session.seqCounter &&
        session.utteranceBytes - session.lastInterimBytes >= 3200
      ) {
        session.pendingInterim = false;
        runFallbackInterimPass(session);
      }
    });
}

async function startSpeechSession(options = {}) {
  for (const existingId of Array.from(activeSessions.keys())) {
    const existing = activeSessions.get(existingId);
    if (existing) {
      existing.forceDestroyed = true;
      existing.closed = true;
      existing.utteranceChunks = [];
      activeSessions.delete(existingId);
    }
  }

  const sessionId = `desktop-speech-${nextSessionSeq++}`;
  const emit = typeof options.emitEvent === "function" ? options.emitEvent : () => {};

  const session = {
    id: sessionId,
    closed: false,
    forceDestroyed: false,
    localStream: null,
    pendingLocalStream: null,
    utteranceChunks: [],
    utteranceBytes: 0,
    lastInterimBytes: 0,
    interimBusy: false,
    pendingInterim: false,
    seqCounter: 0,
    lastInterimTextForSeq: "",
    hasRollingContext: false,
    activeInterimAbort: null,
    localQueue: Promise.resolve(),
    emit
  };
  activeSessions.set(sessionId, session);

  const bootPromise = createLocalStreamingSession()
    .then((streamInstance) => {
      if (session.closed) return null;
      if (!session.localStream && session.utteranceChunks.length === 0) {
        session.localStream = streamInstance;
      } else {
        session.pendingLocalStream = streamInstance;
      }
      return streamInstance;
    })
    .catch(() => null);

  // Trigger ASR warmup quietly in background so Moonshine is ready on first pause
  void warmUpDesktopSpeech().catch(() => {});

  // Wait briefly so warm Zipformer attaches immediately when already loaded
  await Promise.race([
    bootPromise,
    new Promise((resolve) => setTimeout(resolve, 120))
  ]);

  const info = getSpeechEngineInfo();
  return {
    ok: true,
    sessionId,
    status: getDesktopSpeechStatus(),
    ...info
  };
}

function pushSpeechPcm(sessionId, pcmInt16Data) {
  const session = activeSessions.get(sessionId);
  if (!session || session.closed) {
    return { ok: false, error: "Speech session is not active." };
  }

  const pcmBuffer = toNodePcmBuffer(pcmInt16Data);
  if (pcmBuffer.length === 0) {
    return { ok: true };
  }

  if (!session.localStream && session.pendingLocalStream && session.utteranceChunks.length === 0) {
    session.localStream = session.pendingLocalStream;
    session.pendingLocalStream = null;
  }

  session.utteranceChunks.push(pcmBuffer);
  session.utteranceBytes += pcmBuffer.length;

  // Stage 1: Instant ~12ms word-by-word Zipformer live transcription
  if (session.localStream) {
    try {
      const streamOut = session.localStream.pushPcm16(pcmBuffer, {
        capitalizeStart: !session.hasRollingContext
      });
      if (streamOut.text && streamOut.text !== session.lastInterimTextForSeq) {
        session.lastInterimTextForSeq = streamOut.text;
        session.emit({
          type: "interim",
          sessionId: session.id,
          text: streamOut.text,
          seq: session.seqCounter,
          isPartialStream: false
        });
      }
    } catch {}
  } else {
    if (session.lastInterimBytes === 0 && session.utteranceBytes >= FIRST_INTERIM_MIN_BYTES) {
      runFallbackInterimPass(session);
    } else if (
      session.lastInterimBytes > 0 &&
      session.utteranceBytes - session.lastInterimBytes >= INTERIM_MIN_STEP_BYTES
    ) {
      runFallbackInterimPass(session);
    }
  }

  if (session.utteranceBytes >= MAX_UTTERANCE_BYTES) {
    flushSessionUtterance(session, true);
  }

  return { ok: true };
}

function endSpeechUtterance(sessionId, rolling = false) {
  const session = activeSessions.get(sessionId);
  if (!session || session.closed) {
    return { ok: false };
  }
  flushSessionUtterance(session, Boolean(rolling));
  return { ok: true };
}

async function stopSpeechSession(sessionId, waitMs = 2400) {
  const session = activeSessions.get(sessionId);
  if (!session) {
    return { ok: true };
  }

  if (!session.closed) {
    flushSessionUtterance(session, false);
    session.closed = true;
    await Promise.race([
      session.localQueue.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, waitMs))
    ]);
  }

  session.forceDestroyed = true;
  session.utteranceChunks = [];
  if (session.activeInterimAbort) {
    try {
      session.activeInterimAbort.abort();
    } catch {}
    session.activeInterimAbort = null;
  }
  session.localStream = null;
  session.pendingLocalStream = null;
  activeSessions.delete(sessionId);
  return { ok: true };
}

async function transcribeSpeechPcm(pcmInt16Data) {
  return transcribePcm16Streaming(pcmInt16Data);
}

async function disposeDesktopSpeech() {
  for (const session of activeSessions.values()) {
    session.closed = true;
    session.forceDestroyed = true;
    session.utteranceChunks = [];
    if (session.activeInterimAbort) {
      try {
        session.activeInterimAbort.abort();
      } catch {}
    }
  }
  activeSessions.clear();
}

module.exports = {
  configureDesktopSpeechPaths,
  getDesktopSpeechStatus,
  getSpeechEngineInfo,
  subscribeDesktopSpeechStatus,
  warmUpDesktopSpeech,
  startSpeechSession,
  pushSpeechPcm,
  endSpeechUtterance,
  stopSpeechSession,
  transcribeSpeechPcm,
  disposeDesktopSpeech
};
