import { cleanInterviewTranscript } from "../shared/interview-helpers";
import { mergeTranscriptOverlap } from "../shared/listen-transcript";
import type { LocalSpeechEngineId } from "../shared/types";
import {
  buildBrowserHfMirrorUrls,
  cleanBrowserTranscriptText,
  computeAggregateDownloadPercent,
  computeMoonshineMaxNewTokens,
  selectBrowserAsrConfigs,
  splitAudioForBrowserAsr,
  type BrowserAsrCandidateConfig,
  type BrowserAsrDevice
} from "./browser-speech-helpers";

type IncomingWorkerMessage =
  | { type: "warmup" }
  | {
      type: "transcribe";
      id: number;
      samplesBuffer: ArrayBuffer;
      rms: number;
      mode: "interim" | "final" | "replay";
      seq?: number;
    };

interface TextStreamerLike {
  put?: (value: unknown) => void;
  end?: () => void;
}

type AsrPipelineCallable = ((
  audio: Float32Array,
  options?: Record<string, unknown>
) => Promise<{ text?: string } | Array<{ text?: string }> | null>) & {
  tokenizer?: unknown;
};

interface ActivePipelineState {
  fn: AsrPipelineCallable;
  config: BrowserAsrCandidateConfig;
  transformers: typeof import("@huggingface/transformers");
}

const workerScope = globalThis as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  addEventListener: (type: "message", listener: (ev: MessageEvent<IncomingWorkerMessage>) => void) => void;
};

let preferHfMirror = false;
let activePipelinePromise: Promise<ActivePipelineState> | null = null;
let pipelineCooldownUntil = 0;
let lastPipelineError = "";
let inferenceChain: Promise<void> = Promise.resolve();
let latestSupersedingRequestId = 0;

function extractRequestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

async function resilientBrowserFetch(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const primaryUrl = extractRequestUrl(input);
  const candidates = buildBrowserHfMirrorUrls(primaryUrl, preferHfMirror);
  let lastError: unknown = null;
  let lastBadResponse: Response | null = null;

  for (let hostIdx = 0; hostIdx < candidates.length; hostIdx++) {
    const candidateUrl = candidates[hostIdx];
    const maxAttempts = candidates.length > 1 ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const timeoutCtrl = new AbortController();
      const timeoutHandle = setTimeout(() => timeoutCtrl.abort(), 45_000);
      const onCallerAbort = () => timeoutCtrl.abort();
      init?.signal?.addEventListener("abort", onCallerAbort, { once: true });

      try {
        const reqInit: RequestInit = {
          ...(init || {}),
          signal: timeoutCtrl.signal
        };
        const target =
          candidateUrl === primaryUrl && !(input instanceof Request) ? input : candidateUrl;
        const response = await fetch(target, reqInit);

        if (response.ok || !isRetryableStatus(response.status)) {
          if (hostIdx > 0 && response.ok && candidateUrl.includes("hf-mirror.com")) {
            preferHfMirror = true;
          }
          return response;
        }
        lastBadResponse = response;
        lastError = new Error(`HTTP ${response.status}`);
      } catch (err) {
        if (init?.signal?.aborted) {
          throw err;
        }
        lastError = err;
      } finally {
        clearTimeout(timeoutHandle);
        init?.signal?.removeEventListener("abort", onCallerAbort);
      }

      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }

  if (lastBadResponse) return lastBadResponse;
  throw lastError instanceof Error ? lastError : new Error("Failed to fetch speech model asset.");
}

let webGpuAdapterPatched = false;

function patchWorkerWebGpuPowerPreference(): void {
  if (webGpuAdapterPatched) return;
  webGpuAdapterPatched = true;
  try {
    const nav = navigator as unknown as {
      gpu?: {
        requestAdapter?: (opts?: Record<string, unknown>) => Promise<unknown>;
      };
    };
    const gpu = nav?.gpu;
    if (!gpu || typeof gpu.requestAdapter !== "function") return;
    const origRequestAdapter = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = (opts?: Record<string, unknown>) => {
      if (opts && typeof opts === "object" && "powerPreference" in opts) {
        const { powerPreference: _ignored, ...rest } = opts;
        return Object.keys(rest).length > 0 ? origRequestAdapter(rest) : origRequestAdapter();
      }
      return origRequestAdapter(opts);
    };
  } catch {
    // Non-fatal if navigator.gpu is non-configurable
  }
}

async function detectWebGpuSupport(): Promise<boolean> {
  try {
    patchWorkerWebGpuPowerPreference();
    const nav = navigator as unknown as {
      gpu?: {
        requestAdapter?: () => Promise<unknown>;
      };
    };
    if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
      return false;
    }
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

function createWorkerTextStreamer(
  transformers: typeof import("@huggingface/transformers"),
  modelKind: "moonshine" | "whisper",
  tokenizer: unknown,
  onPiece: (piece: string) => void
): TextStreamerLike | undefined {
  if (!tokenizer) return undefined;
  const mod = transformers as unknown as {
    TextStreamer?: new (
      tok: unknown,
      opts: { skip_prompt?: boolean; skip_special_tokens?: boolean; callback_function?: (p: string) => void }
    ) => TextStreamerLike;
    WhisperTextStreamer?: new (
      tok: unknown,
      opts: { skip_prompt?: boolean; skip_special_tokens?: boolean; callback_function?: (p: string) => void }
    ) => TextStreamerLike;
  };
  const Ctor =
    modelKind === "moonshine"
      ? mod.TextStreamer || mod.WhisperTextStreamer
      : mod.WhisperTextStreamer || mod.TextStreamer;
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

async function ensureBrowserPipeline(): Promise<ActivePipelineState> {
  if (activePipelinePromise) {
    return activePipelinePromise;
  }

  if (Date.now() < pipelineCooldownUntil && lastPipelineError) {
    throw new Error(lastPipelineError);
  }

  activePipelinePromise = (async () => {
    try {
      patchWorkerWebGpuPowerPreference();
      const transformers = await import("@huggingface/transformers");
      transformers.env.allowLocalModels = false;
      transformers.env.allowRemoteModels = true;
      transformers.env.useBrowserCache = true;
      transformers.env.useWasmCache = true;
      transformers.env.fetch = resilientBrowserFetch as typeof transformers.env.fetch;

      const onnxEnv = transformers.env.backends?.onnx as
        | {
            wasm?: { proxy?: boolean; numThreads?: number };
            webgpu?: { powerPreference?: string };
          }
        | undefined;
      const onnxWasm = onnxEnv?.wasm;
      if (onnxEnv?.webgpu && "powerPreference" in onnxEnv.webgpu) {
        onnxEnv.webgpu.powerPreference = undefined;
      }
      const isolated =
        typeof globalThis.crossOriginIsolated === "boolean" && globalThis.crossOriginIsolated;
      const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
      if (onnxWasm) {
        onnxWasm.proxy = false;
        onnxWasm.numThreads = isolated ? Math.min(4, Math.max(1, cores)) : 1;
      }

      const hasWebGpu = await detectWebGpuSupport();
      const candidates = selectBrowserAsrConfigs({
        hasWebGpu,
        hardwareConcurrency: cores,
        crossOriginIsolated: isolated
      });

      let lastErr: unknown = null;

      for (const candidate of candidates) {
        const fileProgress: Record<string, { loaded: number; total: number }> = {};
        let lastEmittedPercent = -1;

        try {
          const fn = (await transformers.pipeline(
            "automatic-speech-recognition",
            candidate.modelId,
            {
              device: candidate.device,
              dtype: candidate.dtype,
              progress_callback: (info: {
                status?: string;
                file?: string;
                loaded?: number;
                total?: number;
                progress?: number;
              }) => {
                if (info.file && typeof info.total === "number" && info.total > 0) {
                  fileProgress[info.file] = {
                    loaded: typeof info.loaded === "number" ? info.loaded : 0,
                    total: info.total
                  };
                  const percent = computeAggregateDownloadPercent(fileProgress);
                  if (percent !== lastEmittedPercent) {
                    lastEmittedPercent = percent;
                    workerScope.postMessage({
                      type: "progress",
                      percent,
                      file: info.file,
                      modelId: candidate.modelId,
                      device: candidate.device
                    });
                  }
                } else if (typeof info.progress === "number" && Number.isFinite(info.progress)) {
                  const pct = Math.max(0, Math.min(100, Math.round(info.progress)));
                  if (pct !== lastEmittedPercent) {
                    lastEmittedPercent = pct;
                    workerScope.postMessage({
                      type: "progress",
                      percent: pct,
                      file: info.file,
                      modelId: candidate.modelId,
                      device: candidate.device
                    });
                  }
                }
              }
            } as Parameters<typeof transformers.pipeline>[2]
          )) as unknown as AsrPipelineCallable;

          // Pre-compile ONNX WASM/WebGPU inference graph kernels on 200ms silence so first real word is instant
          await fn(
            new Float32Array(3200),
            candidate.modelKind === "moonshine"
              ? { max_new_tokens: 4 }
              : { language: "english", task: "transcribe", max_new_tokens: 4 }
          ).catch(() => {});

          pipelineCooldownUntil = 0;
          lastPipelineError = "";
          workerScope.postMessage({
            type: "ready",
            engine: candidate.engine,
            model: candidate.modelId,
            label: candidate.label,
            device: candidate.device
          });
          return { fn, config: candidate, transformers };
        } catch (err) {
          lastErr = err;
        }
      }

      throw lastErr instanceof Error ? lastErr : new Error("Could not initialize browser speech model.");
    } catch (err) {
      activePipelinePromise = null;
      lastPipelineError = err instanceof Error ? err.message : "Browser speech initialization failed.";
      pipelineCooldownUntil = Date.now() + 20_000;
      throw err;
    }
  })();

  return activePipelinePromise;
}

async function runSingleChunkInference(
  pipelineState: ActivePipelineState,
  chunk: Float32Array,
  rms: number,
  options: {
    mode: "interim" | "final" | "replay";
    id: number;
    seq?: number;
    enableStreamer: boolean;
  }
): Promise<string> {
  const { fn, config, transformers } = pipelineState;
  let streamedRaw = "";
  let lastPartial = "";

  const streamer = options.enableStreamer
    ? createWorkerTextStreamer(transformers, config.modelKind, fn.tokenizer, (piece: string) => {
        streamedRaw += piece;
        const partialClean = cleanBrowserTranscriptText(streamedRaw, rms);
        if (partialClean && partialClean !== lastPartial) {
          lastPartial = partialClean;
          workerScope.postMessage({
            type: "partial",
            id: options.id,
            text: partialClean,
            seq: options.seq
          });
        }
      })
    : undefined;

  const inferOptions: Record<string, unknown> = {
    repetition_penalty: 1.06,
    no_repeat_ngram_size: 6
  };

  if (config.modelKind === "moonshine") {
    inferOptions.max_new_tokens = computeMoonshineMaxNewTokens(chunk.length, 16000);
  } else {
    inferOptions.language = "english";
    inferOptions.task = "transcribe";
    if (chunk.length > 16000 * 24) {
      inferOptions.chunk_length_s = 15;
      inferOptions.stride_length_s = 3;
    }
  }

  if (streamer) {
    inferOptions.streamer = streamer;
  }

  const rawOutput = await fn(chunk, inferOptions);
  const rawText = Array.isArray(rawOutput) ? rawOutput[0]?.text || "" : rawOutput?.text || "";
  return cleanBrowserTranscriptText(rawText || streamedRaw, rms);
}

workerScope.addEventListener("message", (event: MessageEvent<IncomingWorkerMessage>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "warmup") {
    void ensureBrowserPipeline().catch((err) => {
      workerScope.postMessage({
        type: "error",
        error: err instanceof Error ? err.message : "Failed to load browser speech model."
      });
    });
    return;
  }

  if (msg.type === "transcribe") {
    if (msg.mode === "interim" || msg.mode === "final") {
      latestSupersedingRequestId = msg.id;
    }

    inferenceChain = inferenceChain
      .then(async () => {
        // Drop unstarted queued interims if a newer interim or final request already supersedes them
        if (msg.mode === "interim" && msg.id !== latestSupersedingRequestId) {
          workerScope.postMessage({
            type: "result",
            id: msg.id,
            text: "",
            engine: "browser-moonshine-wasm" as LocalSpeechEngineId,
            label: "Browser ASR",
            device: "wasm" as BrowserAsrDevice,
            durationMs: 0,
            superseded: true
          });
          return;
        }

        const startMs = Date.now();
        const pipelineState = await ensureBrowserPipeline();
        const float32 = new Float32Array(msg.samplesBuffer);
        const windows =
          msg.mode === "replay"
            ? splitAudioForBrowserAsr(float32, { modelKind: pipelineState.config.modelKind })
            : [float32];

        let combinedText = "";
        for (let i = 0; i < windows.length; i++) {
          const piece = await runSingleChunkInference(pipelineState, windows[i], msg.rms, {
            mode: msg.mode,
            id: msg.id,
            seq: msg.seq,
            enableStreamer: windows.length === 1
          });
          if (piece) {
            combinedText = combinedText ? mergeTranscriptOverlap(combinedText, piece) : piece;
          }
        }

        const finalClean = combinedText ? cleanInterviewTranscript(combinedText) : "";
        workerScope.postMessage({
          type: "result",
          id: msg.id,
          text: finalClean,
          engine: pipelineState.config.engine,
          label: pipelineState.config.label,
          device: pipelineState.config.device,
          durationMs: Date.now() - startMs
        });
      })
      .catch((err) => {
        workerScope.postMessage({
          type: "error",
          id: msg.id,
          error: err instanceof Error ? err.message : "Browser transcription failed."
        });
      });
  }
});
