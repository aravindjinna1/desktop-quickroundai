import { cleanInterviewTranscript } from "../shared/interview-helpers";
import { deduplicateRepeatedPhrases } from "../shared/listen-transcript";
import type { LocalSpeechEngineId } from "../shared/types";

export const BROWSER_MOONSHINE_MODEL = "onnx-community/moonshine-base-ONNX";
export const BROWSER_MOONSHINE_TINY_MODEL = "onnx-community/moonshine-tiny-ONNX";
export const BROWSER_WHISPER_BASE_MODEL = "onnx-community/whisper-base.en";
export const BROWSER_WHISPER_TINY_MODEL = "onnx-community/whisper-tiny.en";

export const DEFAULT_HF_HOST = "https://huggingface.co";
export const FALLBACK_HF_MIRROR = "https://hf-mirror.com";

export type BrowserAsrDevice = "webgpu" | "wasm";
export type BrowserAsrModelKind = "moonshine" | "whisper";
export type BrowserAsrDtype =
  | "q8"
  | "q4"
  | "fp32"
  | "fp16"
  | {
      encoder_model: "fp32" | "q8" | "fp16" | "q4";
      decoder_model_merged: "fp32" | "q8" | "q4" | "fp16";
    };

export interface BrowserAsrCandidateConfig {
  modelId: string;
  modelKind: BrowserAsrModelKind;
  device: BrowserAsrDevice;
  dtype: BrowserAsrDtype;
  engine: LocalSpeechEngineId;
  label: string;
}

export const BROWSER_SILENCE_HALLUCINATIONS = new Set([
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

/**
 * Picks an ordered cascade of browser ASR model + quantization + device configurations
 * balancing ultra-low real-time latency and conversational accuracy across WebGPU and WASM devices.
 */
export function selectBrowserAsrConfigs(opts: {
  hasWebGpu: boolean;
  hardwareConcurrency?: number;
  crossOriginIsolated?: boolean;
} = { hasWebGpu: false }): BrowserAsrCandidateConfig[] {
  const cores = Math.max(1, Math.floor(opts.hardwareConcurrency || 2));
  const useBaseFirstWasm = Boolean(opts.crossOriginIsolated) || cores >= 4;

  if (opts.hasWebGpu) {
    return [
      {
        modelId: BROWSER_MOONSHINE_MODEL,
        modelKind: "moonshine",
        device: "webgpu",
        dtype: { encoder_model: "fp32", decoder_model_merged: "q4" },
        engine: "browser-moonshine-webgpu",
        label: "Browser Moonshine Base · WebGPU"
      },
      {
        modelId: BROWSER_MOONSHINE_MODEL,
        modelKind: "moonshine",
        device: "webgpu",
        dtype: "q8",
        engine: "browser-moonshine-webgpu",
        label: "Browser Moonshine Base · WebGPU"
      },
      {
        modelId: BROWSER_MOONSHINE_TINY_MODEL,
        modelKind: "moonshine",
        device: "webgpu",
        dtype: "q8",
        engine: "browser-moonshine-webgpu",
        label: "Browser Moonshine Tiny · WebGPU"
      },
      {
        modelId: BROWSER_WHISPER_BASE_MODEL,
        modelKind: "whisper",
        device: "webgpu",
        dtype: { encoder_model: "fp32", decoder_model_merged: "q4" },
        engine: "browser-whisper-webgpu",
        label: "Browser Whisper Base · WebGPU"
      },
      {
        modelId: BROWSER_MOONSHINE_TINY_MODEL,
        modelKind: "moonshine",
        device: "wasm",
        dtype: "q8",
        engine: "browser-moonshine-wasm",
        label: "Browser Moonshine Tiny · WASM"
      },
      {
        modelId: BROWSER_MOONSHINE_MODEL,
        modelKind: "moonshine",
        device: "wasm",
        dtype: "q8",
        engine: "browser-moonshine-wasm",
        label: "Browser Moonshine Base · WASM"
      },
      {
        modelId: BROWSER_WHISPER_TINY_MODEL,
        modelKind: "whisper",
        device: "wasm",
        dtype: "q8",
        engine: "browser-whisper-wasm",
        label: "Browser Whisper Tiny · WASM"
      }
    ];
  }

  const baseWasm: BrowserAsrCandidateConfig = {
    modelId: BROWSER_MOONSHINE_MODEL,
    modelKind: "moonshine",
    device: "wasm",
    dtype: "q8",
    engine: "browser-moonshine-wasm",
    label: "Browser Moonshine Base · WASM"
  };

  const tinyWasm: BrowserAsrCandidateConfig = {
    modelId: BROWSER_MOONSHINE_TINY_MODEL,
    modelKind: "moonshine",
    device: "wasm",
    dtype: "q8",
    engine: "browser-moonshine-wasm",
    label: "Browser Moonshine Tiny · WASM"
  };

  // Quantized Base q8 runs fast on 4+ cores with superior conversational accuracy; low-core WASM uses Tiny q8
  const wasmConfigs: BrowserAsrCandidateConfig[] = useBaseFirstWasm
    ? [baseWasm, tinyWasm]
    : [tinyWasm, baseWasm];

  wasmConfigs.push(
    {
      modelId: BROWSER_WHISPER_BASE_MODEL,
      modelKind: "whisper",
      device: "wasm",
      dtype: "q8",
      engine: "browser-whisper-wasm",
      label: "Browser Whisper Base · WASM"
    },
    {
      modelId: BROWSER_WHISPER_TINY_MODEL,
      modelKind: "whisper",
      device: "wasm",
      dtype: "q8",
      engine: "browser-whisper-wasm",
      label: "Browser Whisper Tiny · WASM"
    }
  );

  return wasmConfigs;
}

/**
 * Builds candidate URLs across HuggingFace Hub and hf-mirror.com so browser model downloads
 * succeed even when huggingface.co is slow or unreachable.
 */
export function buildBrowserHfMirrorUrls(
  rawUrl: string,
  preferMirrorFirst = false
): string[] {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [rawUrl];
  }

  const hfHosts = new Set(["huggingface.co", "www.huggingface.co", "hf-mirror.com"]);
  if (!hfHosts.has(parsed.hostname.toLowerCase())) {
    return [rawUrl];
  }

  const origins = preferMirrorFirst
    ? [FALLBACK_HF_MIRROR, DEFAULT_HF_HOST]
    : [DEFAULT_HF_HOST, FALLBACK_HF_MIRROR];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const origin of origins) {
    try {
      const candidate = new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, origin).toString();
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    } catch {}
  }
  if (!seen.has(rawUrl)) {
    out.push(rawUrl);
  }
  return out;
}

/**
 * Strips DC bias and sub-80Hz room/mic rumble using a single-pole IIR high-pass filter.
 */
export function removeDcAndHighPassFloat32(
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
 * Normalizes, high-pass filters, trims dead silence (preserving 250ms phoneme onset/release),
 * and applies gentle soft-knee AGC to Int16 mono PCM so browser Moonshine/Whisper models decode
 * quiet speaker/earbud audio accurately.
 */
export function prepareBrowserPcmFloat32(pcmInt16: Int16Array): {
  float32: Float32Array | null;
  rms: number;
  peak: number;
} {
  if (!pcmInt16 || pcmInt16.length < 1600) {
    return { float32: null, rms: 0, peak: 0 };
  }

  const sampleCount = pcmInt16.length;
  const raw = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    raw[i] = pcmInt16[i] / 32768;
  }

  const filtered = removeDcAndHighPassFloat32(raw, 16000, 80);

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

  const frameLen = 320; // 20ms at 16kHz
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
  const p90Rms =
    sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))] || rms;
  const activeRmsThresh = Math.max(0.0016, p90Rms * 0.05);

  let firstActiveFrame = 0;
  let lastActiveFrame = frameCount - 1;
  while (firstActiveFrame < frameCount && frameRms[firstActiveFrame] < activeRmsThresh) {
    firstActiveFrame++;
  }
  while (lastActiveFrame > firstActiveFrame && frameRms[lastActiveFrame] < activeRmsThresh) {
    lastActiveFrame--;
  }

  const padSamples = 2880; // 180ms onset/release padding protects soft initial consonants
  const trimStart = Math.max(0, firstActiveFrame * frameLen - padSamples);
  const trimEnd = Math.min(sampleCount, (lastActiveFrame + 1) * frameLen + padSamples);
  const sliced = filtered.subarray(trimStart, trimEnd);

  if (sliced.length < 1920) {
    return { float32: null, rms, peak };
  }

  const normalized = new Float32Array(sliced.length);
  const effectiveRms = p90Rms > 0.002 ? p90Rms : rms;
  const gain =
    effectiveRms > 0.002 && effectiveRms < 0.18 ? Math.min(5.5, 0.18 / effectiveRms) : 1;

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

/**
 * Splits long audio buffers (e.g. 30-second replays) into overlapping windows so Moonshine
 * (which does not internally chunk audio in Transformers.js) and Whisper decode accurately.
 */
export function splitAudioForBrowserAsr(
  samples: Float32Array,
  options: {
    modelKind: BrowserAsrModelKind;
    sampleRate?: number;
  }
): Float32Array[] {
  const sampleRate = options.sampleRate ?? 16000;
  const maxSingleSeconds = options.modelKind === "moonshine" ? 13 : 28;
  const chunkSeconds = options.modelKind === "moonshine" ? 11 : 24;
  const overlapSeconds = options.modelKind === "moonshine" ? 2 : 3;

  const maxSingleSamples = Math.round(sampleRate * maxSingleSeconds);
  if (samples.length <= maxSingleSamples) {
    return [samples];
  }

  const windowSamples = Math.round(sampleRate * chunkSeconds);
  const stepSamples = Math.max(sampleRate, Math.round(sampleRate * (chunkSeconds - overlapSeconds)));
  const minTailSamples = Math.round(sampleRate * 0.45);

  const chunks: Float32Array[] = [];
  for (let start = 0; start < samples.length; start += stepSamples) {
    const end = Math.min(samples.length, start + windowSamples);
    const slice = samples.subarray(start, end);
    if (slice.length >= minTailSamples || chunks.length === 0) {
      chunks.push(slice);
    }
    if (end >= samples.length) break;
  }

  return chunks;
}

/**
 * Guards against Moonshine's `Math.floor(sec) * 6 === 0` bug on short (<1s) speech clips
 * so quick one-word utterances still decode cleanly.
 */
export function computeMoonshineMaxNewTokens(sampleCount: number, sampleRate = 16000): number {
  const seconds = Math.max(0.25, sampleCount / Math.max(1, sampleRate));
  return Math.max(24, Math.min(256, Math.ceil(seconds * 7)));
}

/**
 * Cleans raw ASR output by stripping hallucination tags, collapsing decoder repetition loops,
 * suppressing silent hallucinations, and applying domain interview-term normalization.
 */
export function cleanBrowserTranscriptText(rawText: string, rms = 1): string {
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
  if (BROWSER_SILENCE_HALLUCINATIONS.has(lower) && rms < 0.08) {
    return "";
  }
  if (/^[^\w]+$/.test(deduped)) return "";
  return cleanInterviewTranscript(deduped);
}

/**
 * Aggregates multi-file HuggingFace download progress bytes into a single bounded 0..100 percentage.
 */
export function computeAggregateDownloadPercent(
  files: Record<string, { loaded: number; total: number }>
): number {
  let loadedSum = 0;
  let totalSum = 0;
  for (const entry of Object.values(files)) {
    if (!entry || !Number.isFinite(entry.total) || entry.total <= 0) continue;
    totalSum += entry.total;
    loadedSum += Math.min(entry.total, Math.max(0, entry.loaded || 0));
  }
  if (totalSum <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((loadedSum / totalSum) * 100)));
}

/**
 * Finds the lowest-energy 20ms frame boundary within `[minOffsetSamples, maxOffsetSamples]`
 * so continuous speech rolls at a micro-pause between syllables/words instead of mid-phoneme.
 */
export function findQuietSplitOffset(
  samples: Int16Array,
  minOffsetSamples: number,
  maxOffsetSamples: number,
  frameLen = 320
): number {
  const total = samples.length;
  if (total === 0) return 0;

  const minIdx = Math.max(0, Math.min(total, Math.floor(minOffsetSamples)));
  const maxIdx = Math.max(minIdx, Math.min(total, Math.floor(maxOffsetSamples)));
  if (maxIdx - minIdx < frameLen) {
    return maxIdx;
  }

  let bestEnd = maxIdx;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let start = minIdx; start + frameLen <= maxIdx; start += frameLen) {
    let sumSq = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = samples[start + i];
      sumSq += v * v;
    }
    if (sumSq <= bestEnergy) {
      bestEnergy = sumSq;
      bestEnd = start + frameLen;
    }
  }
  return Math.min(total, Math.max(minIdx, bestEnd));
}

/**
 * Determines whether the latest completed interim transcript already decoded all spoken audio
 * in the utterance and can be promoted directly to final in 0ms without duplicate WASM inference.
 */
export function shouldPromoteBrowserInterimToFinal(params: {
  lastInterim: { seq: number; coveredSamples: number; text: string } | null;
  seq: number;
  lastSpeechSample: number;
  toleranceSamples?: number;
}): boolean {
  const { lastInterim, seq, lastSpeechSample, toleranceSamples = 1200 } = params;
  if (!lastInterim || lastInterim.seq !== seq) return false;
  if (!lastInterim.text || !lastInterim.text.trim()) return false;
  return lastInterim.coveredSamples >= Math.max(0, lastSpeechSample - Math.max(0, toleranceSamples));
}

