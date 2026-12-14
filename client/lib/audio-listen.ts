"use client";

import { cleanInterviewTranscript } from "@/shared/interview-helpers";
import {
  getWsReconnectDelayMs,
  hasDesktopLocalSpeechBridge,
  hasLiveMediaTrack,
  isJwtExpiredOrExpiringSoon
} from "@/shared/listen-connection";
import { StreamingBoxDownsampler } from "@/shared/listen-transcript";
import type { ListenWsServerMessage, LocalSpeechEngineId } from "@/shared/types";
import { authFetch, fetchAuthMe, getAuthToken } from "./api-client";
import { wsUrl as resolveBackendWsUrl } from "./backend-url";
import { browserSpeechClient } from "./browser-speech";
import {
  findQuietSplitOffset,
  shouldPromoteBrowserInterimToFinal
} from "./browser-speech-helpers";
import { requestDisplayMediaWithoutFocusSwitch } from "./display-capture";

const TARGET_SAMPLE_RATE = 16000;
const RING_BUFFER_SECONDS = 30;
const RING_BUFFER_SAMPLES = TARGET_SAMPLE_RATE * RING_BUFFER_SECONDS;
const SYSTEM_SPEECH_RMS_THRESHOLD = 0.0022;
const MIC_SPEECH_RMS_THRESHOLD = 0.0032;
const SPEECH_CONTINUE_FACTOR = 0.65;
const SILENCE_FLUSH_MS = 380;
const CLAUSE_PAUSE_FLUSH_MS = 280;
const CLAUSE_MIN_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 3.2);
const MAX_LOCAL_UTTERANCE_MS = 7500;
const BROWSER_MAX_UTTERANCE_MS = 10000;
const ROLLING_OVERLAP_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.9);
const BROWSER_ROLLING_OVERLAP_MS = 2000;
const BROWSER_ROLLING_OVERLAP_SAMPLES = Math.round(
  (TARGET_SAMPLE_RATE * BROWSER_ROLLING_OVERLAP_MS) / 1000
);
const BROWSER_QUIET_SPLIT_SEARCH_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.6);
const BROWSER_FIRST_INTERIM_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.3);
const BROWSER_INTERIM_STEP_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.34);
const AUTO_SEND_SILENCE_MS = 1600;
const MAX_WS_RECONNECT_ATTEMPTS = 3;
const STOP_FLUSH_WAIT_MS = 1100;
const BROWSER_STOP_FLUSH_WAIT_MS = 1200;

export type ListenAudioSource = "system" | "mic";
export type ListenStatusTone = "info" | "success" | "warn" | "error";
export type ListenErrorCode =
  | "IFRAME_BLOCKED"
  | "CANCELLED"
  | "NO_AUDIO_TRACK"
  | "MIC_DENIED"
  | "UNAVAILABLE";

export class ListenError extends Error {
  readonly code: ListenErrorCode;
  constructor(code: ListenErrorCode, message: string) {
    super(message);
    this.name = "ListenError";
    this.code = code;
  }
}

export interface ListenCallbacks {
  onListeningChange: (listening: boolean) => void;
  onAudioSourceChange?: (source: ListenAudioSource | null) => void;
  onStatus: (text: string, tone?: ListenStatusTone) => void;
  onInterimTranscript: (text: string, seq?: number, isPartialStream?: boolean) => void;
  onFinalTranscript: (text: string, engineLabel?: string, seq?: number) => void;
  onAutoSendTrigger: () => void;
  onDisplayStreamChange: (hasVideo: boolean) => void;
  onAudioLevel?: (rms: number) => void;
}

export class AudioListenController {
  private callbacks: ListenCallbacks;
  private listening = false;
  private activeSource: ListenAudioSource | null = null;
  private autoSendEnabled = false;
  private audioContext: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private legacyProcessor: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private silenceGain: GainNode | null = null;
  private activeStream: MediaStream | null = null;
  private cachedVideoStream: MediaStream | null = null;
  private cachedSystemStream: MediaStream | null = null;
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private autoSendTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private startSeq = 0;
  private capturingAudio = false;
  private stopPromise: Promise<void> | null = null;
  private stoppedWaitResolver: (() => void) | null = null;
  private reconnectAttempts = 0;
  private httpFallbackMode = false;
  private desktopSpeechMode = false;
  private desktopSessionId: string | null = null;
  private desktopEventUnsub: (() => void) | null = null;
  private desktopStatusUnsub: (() => void) | null = null;
  private browserAsrMode = false;
  private browserStatusUnsub: (() => void) | null = null;
  private browserUtteranceChunks: Int16Array[] = [];
  private browserUtteranceSamples = 0;
  private browserLastSpeechSample = 0;
  private browserLastInterimSamples = 0;
  private browserInterimBusy = false;
  private browserCompletedInterims = new Map<
    number,
    { coveredSamples: number; text: string; label: string }
  >();
  private browserInFlightInterim: {
    seq: number;
    coveredSamples: number;
    promise: Promise<void>;
  } | null = null;
  private browserSeq = 0;
  private browserQueue: Promise<void> = Promise.resolve();
  private fallbackUtteranceChunks: Int16Array[] = [];
  private fallbackUtteranceSamples = 0;
  private fallbackSeq = 0;
  private fallbackQueue: Promise<void> = Promise.resolve();

  private engineMode: LocalSpeechEngineId = "browser-moonshine-wasm";
  private engineLabel = "Browser Moonshine Base";
  private hasSpokenSegment = false;
  private lastSpeechAt = 0;
  private utteranceStartedAt = 0;
  private inSpeech = false;
  private preRollFrames: Int16Array[] = [];

  // 30-second rolling PCM16 ring buffer at 16kHz mono
  private ringBuffer = new Int16Array(RING_BUFFER_SAMPLES);
  private ringWriteIdx = 0;
  private ringTotalSamples = 0;

  constructor(callbacks: ListenCallbacks) {
    this.callbacks = callbacks;
  }

  public isListening(): boolean {
    return this.listening;
  }

  public getActiveSource(): ListenAudioSource | null {
    return this.activeSource;
  }

  public setAutoSendEnabled(enabled: boolean): void {
    this.autoSendEnabled = enabled;
    if (!enabled && this.autoSendTimer) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }
  }

  public notifyComposerTextChanged(): void {
    if (this.autoSendTimer) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }
  }

  public hasCachedDisplayVideo(): boolean {
    if (this.cachedVideoStream && hasLiveMediaTrack(this.cachedVideoStream.getVideoTracks())) {
      return true;
    }
    if (this.cachedSystemStream && hasLiveMediaTrack(this.cachedSystemStream.getVideoTracks())) {
      return true;
    }
    return false;
  }

  public hasCachedDisplayAudio(): boolean {
    return Boolean(
      this.cachedSystemStream && hasLiveMediaTrack(this.cachedSystemStream.getAudioTracks())
    );
  }

  public hasCachedDisplayLink(): boolean {
    return this.hasCachedDisplayVideo() || this.hasCachedDisplayAudio();
  }

  public getCachedDisplayStream(): MediaStream | null {
    if (this.cachedVideoStream && hasLiveMediaTrack(this.cachedVideoStream.getVideoTracks())) {
      return this.cachedVideoStream;
    }
    if (this.cachedSystemStream && hasLiveMediaTrack(this.cachedSystemStream.getVideoTracks())) {
      return this.cachedSystemStream;
    }
    return null;
  }

  public setCachedDisplayStream(stream: MediaStream | null): void {
    if (this.cachedVideoStream && this.cachedVideoStream !== stream) {
      this.cachedVideoStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
    }
    this.cachedVideoStream = stream;
    if (stream) {
      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          this.cachedVideoStream = null;
          this.callbacks.onDisplayStreamChange(this.hasCachedDisplayLink());
        };
      });
    }
    this.callbacks.onDisplayStreamChange(this.hasCachedDisplayLink());
  }

  public stopCachedDisplayStream(): void {
    if (this.listening && this.activeSource === "system") {
      void this.stop();
    }
    if (this.cachedSystemStream) {
      this.cachedSystemStream.getTracks().forEach((t) => {
        try {
          t.onended = null;
          t.stop();
        } catch {}
      });
      this.cachedSystemStream = null;
    }
    if (this.cachedVideoStream) {
      this.cachedVideoStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      this.cachedVideoStream = null;
    }
    this.callbacks.onDisplayStreamChange(false);
  }

  public hasRingAudio(minSeconds = 1): boolean {
    return this.ringTotalSamples >= TARGET_SAMPLE_RATE * minSeconds;
  }

  private pushRingSamples(samples: Int16Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.ringBuffer[this.ringWriteIdx] = samples[i];
      this.ringWriteIdx = (this.ringWriteIdx + 1) % RING_BUFFER_SAMPLES;
    }
    this.ringTotalSamples = Math.min(RING_BUFFER_SAMPLES, this.ringTotalSamples + samples.length);
  }

  public getLastSecondsPcm16(seconds = 30): Int16Array | null {
    const available = Math.min(this.ringTotalSamples, TARGET_SAMPLE_RATE * seconds);
    if (available < TARGET_SAMPLE_RATE * 0.5) return null;
    const out = new Int16Array(available);
    const startIdx = (this.ringWriteIdx - available + RING_BUFFER_SAMPLES) % RING_BUFFER_SAMPLES;
    if (startIdx + available <= RING_BUFFER_SAMPLES) {
      out.set(this.ringBuffer.subarray(startIdx, startIdx + available), 0);
    } else {
      const firstPart = RING_BUFFER_SAMPLES - startIdx;
      out.set(this.ringBuffer.subarray(startIdx), 0);
      out.set(this.ringBuffer.subarray(0, available - firstPart), firstPart);
    }
    return out;
  }

  public async transcribeLast30Seconds(): Promise<{ text: string; engine?: string } | null> {
    const pcm = this.getLastSecondsPcm16(30);
    if (!pcm) {
      throw new Error("Start Listen first so recent speaker audio is buffered (need at least 1s of audio).");
    }

    if (typeof window !== "undefined" && hasDesktopLocalSpeechBridge(window.aiBridgeDesktop) && window.aiBridgeDesktop?.transcribeSpeechPcm) {
      const result = await window.aiBridgeDesktop.transcribeSpeechPcm(pcm.slice());
      if (!result?.ok && result?.error) {
        throw new Error(result.error);
      }
      if (result.skippedSilence) return null;
      const cleaned = cleanInterviewTranscript(result.text || "");
      if (!cleaned) return null;
      const label = String(result.label || result.engine || this.engineLabel);
      this.callbacks.onFinalTranscript(cleaned, label);
      return { text: cleaned, engine: label };
    }

    if (browserSpeechClient.isSupported()) {
      try {
        const result = await browserSpeechClient.transcribePcm16(pcm, {
          mode: "replay"
        });
        if (result.skippedSilence) return null;
        const cleaned = cleanInterviewTranscript(result.text || "");
        if (!cleaned) return null;
        const label = result.label || this.engineLabel;
        this.callbacks.onFinalTranscript(cleaned, label);
        return { text: cleaned, engine: label };
      } catch {
        // Fall back cleanly to server /api/transcribe-pcm if browser runtime failed
      }
    }

    const res = await authFetch("/api/transcribe-pcm", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: pcm.buffer as ArrayBuffer
    });
    const data = (await res.json().catch(() => ({}))) as {
      text?: string;
      engine?: string;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || "Could not transcribe recent audio buffer.");
    }
    const cleaned = cleanInterviewTranscript(data.text || "");
    if (!cleaned) return null;
    this.callbacks.onFinalTranscript(cleaned, data.engine || this.engineLabel);
    return { text: cleaned, engine: data.engine };
  }

  private scheduleAutoSend(): void {
    if (this.autoSendTimer) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }
    if (!this.autoSendEnabled || !this.hasSpokenSegment) return;
    this.autoSendTimer = setTimeout(() => {
      this.autoSendTimer = null;
      if (this.listening && this.autoSendEnabled && this.hasSpokenSegment) {
        this.hasSpokenSegment = false;
        this.callbacks.onAutoSendTrigger();
      }
    }, AUTO_SEND_SILENCE_MS);
  }

  private detachWebSocket(ws: WebSocket | null): void {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  private closeCurrentWebSocket(sendStop = false): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const resolveStopWait = this.stoppedWaitResolver;
    this.stoppedWaitResolver = null;
    resolveStopWait?.();

    const current = this.ws;
    this.ws = null;
    if (!current) return;
    this.detachWebSocket(current);
    try {
      if (sendStop && current.readyState === WebSocket.OPEN) {
        current.send(JSON.stringify({ type: "stop" }));
      }
      if (
        current.readyState === WebSocket.OPEN ||
        current.readyState === WebSocket.CONNECTING
      ) {
        current.close(1000, "Stopped");
      }
    } catch {}
  }

  private async gracefulStopWebSocket(maxWaitMs = STOP_FLUSH_WAIT_MS): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const current = this.ws;
    if (!current || current.readyState !== WebSocket.OPEN) {
      this.closeCurrentWebSocket(false);
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.stoppedWaitResolver === done) {
          this.stoppedWaitResolver = null;
        }
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      this.stoppedWaitResolver = done;
      try {
        current.send(JSON.stringify({ type: "stop" }));
      } catch {
        done();
      }
    });

    this.closeCurrentWebSocket(false);
  }

  private async ensureFreshAuthToken(): Promise<{ token: string; authenticated: boolean }> {
    let token = getAuthToken();
    if (!token || isJwtExpiredOrExpiringSoon(token)) {
      const me = await fetchAuthMe().catch(() => ({ authenticated: false, user: null }));
      token = getAuthToken();
      return {
        token,
        authenticated: Boolean(token || me.authenticated)
      };
    }
    return { token, authenticated: true };
  }

  private async activateHttpFallbackIfAuthorized(): Promise<boolean> {
    try {
      const res = await authFetch("/api/speech/status", { method: "GET" });
      if (!res.ok) return false;
      const info = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        engine?: LocalSpeechEngineId;
        label?: string;
      };
      if (!info.ok) return false;
      this.httpFallbackMode = true;
      this.engineMode = info.engine || "local-moonshine";
      this.engineLabel = info.label || "Local Moonshine Base";
      this.callbacks.onStatus(
        this.activeSource === "mic"
          ? `Listening: Outside Mic Only (${this.engineLabel})`
          : `Listening: System Audio Only (${this.engineLabel} · ignores outside noise)`,
        "info"
      );
      return true;
    } catch {
      return false;
    }
  }

  private flushFallbackUtterance(): void {
    if (this.fallbackUtteranceSamples < TARGET_SAMPLE_RATE * 0.28) {
      this.fallbackUtteranceChunks = [];
      this.fallbackUtteranceSamples = 0;
      return;
    }
    const merged = new Int16Array(this.fallbackUtteranceSamples);
    let offset = 0;
    for (const chunk of this.fallbackUtteranceChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.fallbackUtteranceChunks = [];
    this.fallbackUtteranceSamples = 0;

    const seq = this.fallbackSeq++;
    const sourceSnapshot = this.activeSource;

    this.fallbackQueue = this.fallbackQueue
      .then(async () => {
        if (!this.listening || this.activeSource !== sourceSnapshot) return;
        const res = await authFetch("/api/transcribe-pcm", {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: merged.buffer as ArrayBuffer
        });
        if (!res.ok) return;
        const data = (await res.json().catch(() => ({}))) as {
          text?: string;
          engine?: string;
        };
        const cleaned = cleanInterviewTranscript(data.text || "");
        if (cleaned && this.listening) {
          this.hasSpokenSegment = true;
          this.callbacks.onFinalTranscript(cleaned, data.engine || this.engineLabel, seq);
          this.scheduleAutoSend();
        }
      })
      .catch(() => {});
  }

  private mergeBrowserUtteranceChunks(chunks: Int16Array[], totalSamples: number): Int16Array {
    const merged = new Int16Array(totalSamples);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  private runBrowserInterimPass(): void {
    if (!this.browserAsrMode || !this.listening || this.browserInterimBusy) return;
    if (this.browserUtteranceSamples < BROWSER_FIRST_INTERIM_SAMPLES) return;

    this.browserInterimBusy = true;
    const targetSeq = this.browserSeq;
    const sourceSnapshot = this.activeSource;
    const coveredSamples = this.browserUtteranceSamples;
    this.browserLastInterimSamples = coveredSamples;
    const snapshot = this.mergeBrowserUtteranceChunks(
      this.browserUtteranceChunks,
      coveredSamples
    );

    const runPromise = browserSpeechClient
      .transcribePcm16(snapshot, {
        mode: "interim",
        seq: targetSeq,
        onPartialText: (partialRaw) => {
          if (
            !this.listening ||
            !this.browserAsrMode ||
            this.activeSource !== sourceSnapshot ||
            targetSeq !== this.browserSeq
          ) {
            return;
          }
          const partialClean = cleanInterviewTranscript(partialRaw || "");
          if (partialClean) {
            this.callbacks.onInterimTranscript(partialClean, targetSeq, true);
          }
        }
      })
      .then((res) => {
        if (
          !this.browserAsrMode ||
          this.activeSource !== sourceSnapshot ||
          res.superseded ||
          res.skippedSilence
        ) {
          return;
        }
        const cleaned = cleanInterviewTranscript(res.text || "");
        if (cleaned) {
          this.browserCompletedInterims.set(targetSeq, {
            coveredSamples,
            text: cleaned,
            label: res.label || this.engineLabel
          });
          if (this.browserCompletedInterims.size > 12) {
            const oldestKey = this.browserCompletedInterims.keys().next().value;
            if (typeof oldestKey === "number") {
              this.browserCompletedInterims.delete(oldestKey);
            }
          }
          if (this.listening && targetSeq === this.browserSeq) {
            this.callbacks.onInterimTranscript(cleaned, targetSeq, false);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        this.browserInterimBusy = false;
        if (this.browserInFlightInterim?.promise === runPromise) {
          this.browserInFlightInterim = null;
        }
      });

    this.browserInFlightInterim = {
      seq: targetSeq,
      coveredSamples,
      promise: runPromise
    };
  }

  private flushBrowserUtterance(rolling: boolean, allowDuringStop = false): void {
    if (this.browserUtteranceSamples <= 0) return;
    const merged = this.mergeBrowserUtteranceChunks(
      this.browserUtteranceChunks,
      this.browserUtteranceSamples
    );
    const speechSampleSnapshot = this.browserLastSpeechSample;
    const inFlightSnapshot = this.browserInFlightInterim;

    let chunkToTranscribe = merged;
    let keptTailSamples = 0;

    if (rolling && merged.length > BROWSER_ROLLING_OVERLAP_SAMPLES) {
      const searchMin = Math.max(
        BROWSER_ROLLING_OVERLAP_SAMPLES,
        merged.length - BROWSER_QUIET_SPLIT_SEARCH_SAMPLES
      );
      const splitEnd = findQuietSplitOffset(merged, searchMin, merged.length);
      chunkToTranscribe = merged.subarray(0, splitEnd);
      const overlapStart = Math.max(0, splitEnd - BROWSER_ROLLING_OVERLAP_SAMPLES);
      const tail = merged.slice(overlapStart);
      this.browserUtteranceChunks = [tail];
      this.browserUtteranceSamples = tail.length;
      keptTailSamples = Math.max(0, speechSampleSnapshot - overlapStart);
    } else {
      this.browserUtteranceChunks = [];
      this.browserUtteranceSamples = 0;
    }
    this.browserLastInterimSamples = 0;
    this.browserLastSpeechSample = keptTailSamples;

    if (chunkToTranscribe.length < TARGET_SAMPLE_RATE * 0.22) {
      return;
    }

    const seq = this.browserSeq++;
    const sourceSnapshot = this.activeSource;

    const commitFinal = (cleaned: string, label: string) => {
      if (cleaned && (this.listening || allowDuringStop)) {
        this.hasSpokenSegment = true;
        this.callbacks.onInterimTranscript("", seq);
        this.callbacks.onFinalTranscript(cleaned, label, seq);
        if (this.capturingAudio && this.listening) {
          this.scheduleAutoSend();
        }
      }
    };

    this.browserQueue = this.browserQueue
      .then(async () => {
        if ((!this.listening && !allowDuringStop) || this.activeSource !== sourceSnapshot) {
          return;
        }

        if (!rolling) {
          if (
            inFlightSnapshot &&
            inFlightSnapshot.seq === seq &&
            inFlightSnapshot.coveredSamples >= Math.max(0, speechSampleSnapshot - 1200)
          ) {
            await inFlightSnapshot.promise.catch(() => {});
          }

          const cachedInterim = this.browserCompletedInterims.get(seq) ?? null;
          this.browserCompletedInterims.delete(seq);
          if (
            cachedInterim &&
            shouldPromoteBrowserInterimToFinal({
              lastInterim: { seq, ...cachedInterim },
              seq,
              lastSpeechSample: speechSampleSnapshot
            })
          ) {
            commitFinal(cachedInterim.text, cachedInterim.label);
            return;
          }
        } else {
          this.browserCompletedInterims.delete(seq);
        }

        const result = await browserSpeechClient.transcribePcm16(chunkToTranscribe, {
          mode: "final",
          seq,
          onPartialText: rolling
            ? undefined
            : (partialRaw) => {
                if (!this.listening || !this.browserAsrMode || this.activeSource !== sourceSnapshot) {
                  return;
                }
                const partialClean = cleanInterviewTranscript(partialRaw || "");
                if (partialClean) {
                  this.callbacks.onInterimTranscript(partialClean, seq, true);
                }
              }
        });
        if (result.skippedSilence) return;
        const cleaned = cleanInterviewTranscript(result.text || "");
        commitFinal(cleaned, result.label || this.engineLabel);
      })
      .catch(() => {});
  }

  private unsubscribeBrowserStatus(): void {
    if (this.browserStatusUnsub) {
      this.browserStatusUnsub();
      this.browserStatusUnsub = null;
    }
  }

  private unsubscribeDesktopSpeech(): void {
    if (this.desktopEventUnsub) {
      this.desktopEventUnsub();
      this.desktopEventUnsub = null;
    }
    if (this.desktopStatusUnsub) {
      this.desktopStatusUnsub();
      this.desktopStatusUnsub = null;
    }
  }

  private emitListeningReadyStatus(source: ListenAudioSource | null, label: string): void {
    this.callbacks.onStatus(
      source === "mic"
        ? `Listening: Outside Mic Only (${label})`
        : `Listening: System Audio Only (${label} · ignores outside noise)`,
      "info"
    );
  }

  private async activateDesktopSpeechMode(
    attemptId: number,
    source: ListenAudioSource
  ): Promise<boolean> {
    if (typeof window === "undefined" || !hasDesktopLocalSpeechBridge(window.aiBridgeDesktop)) {
      return false;
    }
    const desktop = window.aiBridgeDesktop!;
    this.unsubscribeDesktopSpeech();
    this.desktopSpeechMode = true;
    this.desktopSessionId = null;

    this.desktopEventUnsub = desktop.onSpeechEvent!((ev) => {
      if (!ev || ev.sessionId !== this.desktopSessionId) return;
      if (ev.type === "interim") {
        const cleaned = cleanInterviewTranscript(ev.text || "");
        if (cleaned) {
          this.callbacks.onInterimTranscript(cleaned, ev.seq, Boolean(ev.isPartialStream));
        }
        return;
      }
      if (ev.type === "final") {
        const cleaned = cleanInterviewTranscript(ev.text || "");
        if (cleaned) {
          this.hasSpokenSegment = true;
          this.callbacks.onInterimTranscript("", ev.seq);
          this.callbacks.onFinalTranscript(
            cleaned,
            String(ev.label || ev.engine || this.engineLabel),
            ev.seq
          );
          if (this.capturingAudio && this.listening) {
            this.scheduleAutoSend();
          }
        }
        return;
      }
      if (ev.type === "error" && ev.error) {
        this.callbacks.onStatus(ev.error, "error");
      }
    });

    if (typeof desktop.onSpeechStatus === "function") {
      this.desktopStatusUnsub = desktop.onSpeechStatus((snap) => {
        if (attemptId !== this.startSeq || !this.desktopSpeechMode) return;
        if (snap.phase === "loading") {
          const pct = snap.progressPercent > 0 ? ` (${snap.progressPercent}%)` : "";
          this.callbacks.onStatus(
            `Preparing local desktop speech AI${pct} — saved offline on your PC...`,
            "info"
          );
        } else if (snap.phase === "ready" && snap.label) {
          this.engineMode = snap.engine || "local-streaming";
          this.engineLabel = snap.label;
          if (this.listening && this.activeSource === source) {
            this.emitListeningReadyStatus(source, this.engineLabel);
          }
        }
      });
    }

    const started = await desktop.startSpeechSession!({ source });
    if (attemptId !== this.startSeq || !started?.ok || !started.sessionId) {
      if (started?.sessionId) {
        void desktop.stopSpeechSession?.(started.sessionId).catch(() => {});
      }
      this.unsubscribeDesktopSpeech();
      this.desktopSpeechMode = false;
      this.desktopSessionId = null;
      return false;
    }

    this.desktopSessionId = started.sessionId;
    this.engineMode = started.engine || "local-streaming";
    this.engineLabel = started.label || "Desktop Local (Zipformer + Moonshine)";
    if (started.status?.phase === "loading") {
      const pct = started.status.progressPercent > 0 ? ` (${started.status.progressPercent}%)` : "";
      this.callbacks.onStatus(
        `Preparing local desktop speech AI${pct} — saved offline on your PC...`,
        "info"
      );
    } else {
      this.emitListeningReadyStatus(source, this.engineLabel);
    }
    return true;
  }

  private async activateBrowserSpeechMode(attemptId: number, source: ListenAudioSource): Promise<boolean> {
    if (!browserSpeechClient.isSupported()) {
      return false;
    }

    this.unsubscribeBrowserStatus();
    this.browserAsrMode = true;
    this.browserUtteranceChunks = [];
    this.browserUtteranceSamples = 0;
    this.browserLastSpeechSample = 0;
    this.browserLastInterimSamples = 0;
    this.browserInterimBusy = false;
    this.browserCompletedInterims.clear();
    this.browserInFlightInterim = null;

    const currentSnap = browserSpeechClient.getStatus();
    if (currentSnap.phase === "ready" && currentSnap.engine) {
      this.engineMode = currentSnap.engine;
      this.engineLabel = currentSnap.label || "Browser Moonshine Base";
      this.emitListeningReadyStatus(source, this.engineLabel);
      return true;
    }

    this.browserStatusUnsub = browserSpeechClient.subscribe((snap) => {
      if (attemptId !== this.startSeq || !this.browserAsrMode) return;
      if (snap.phase === "loading") {
        const pct = snap.progressPercent > 0 ? ` (${snap.progressPercent}%)` : "";
        this.callbacks.onStatus(
          `Preparing browser speech AI${pct} — saved offline after first load...`,
          "info"
        );
      } else if (snap.phase === "ready" && snap.engine) {
        this.engineMode = snap.engine;
        this.engineLabel = snap.label || "Browser Moonshine Base";
        if (this.listening && this.activeSource === source) {
          this.emitListeningReadyStatus(source, this.engineLabel);
        }
        this.unsubscribeBrowserStatus();
      }
    });

    // Warm in background so audio ring capture starts immediately without dropping initial words;
    // if browser WASM/WebGPU initialization fails, fall back automatically to server WS/HTTP ASR.
    void browserSpeechClient.prewarm().catch(async () => {
      this.unsubscribeBrowserStatus();
      if (attemptId !== this.startSeq || !this.listening || !this.browserAsrMode) return;
      this.browserAsrMode = false;
      this.callbacks.onStatus("Browser speech unavailable — switching to server speech stream...", "warn");
      try {
        await this.connectWebSocket();
      } catch {
        const httpOk = await this.activateHttpFallbackIfAuthorized();
        if (!httpOk && this.listening) {
          this.callbacks.onStatus("Speech transcription unavailable right now.", "error");
        }
      }
    });

    return true;
  }

  private scheduleWebSocketReconnect(): void {
    if (!this.listening || this.httpFallbackMode) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.reconnectAttempts >= MAX_WS_RECONNECT_ATTEMPTS) {
      void this.activateHttpFallbackIfAuthorized().then((activated) => {
        if (!activated && this.listening) {
          this.callbacks.onStatus("Speech stream disconnected.", "error");
        }
      });
      return;
    }

    const delayMs = getWsReconnectDelayMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.callbacks.onStatus("Reconnecting speech stream...", "warn");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.listening || this.httpFallbackMode) return;
      this.connectWebSocket().catch(() => {
        this.scheduleWebSocketReconnect();
      });
    }, delayMs);
  }

  private async connectWebSocket(): Promise<void> {
    const auth = await this.ensureFreshAuthToken();
    if (!auth.authenticated) {
      throw new Error("Please sign in to use Listen.");
    }

    // Close any prior socket cleanly before opening a fresh stream
    this.closeCurrentWebSocket(false);

    return new Promise((resolve, reject) => {
      const query = auth.token ? `?token=${encodeURIComponent(auth.token)}` : "";
      const targetWsUrl = resolveBackendWsUrl(`/ws/listen${query}`);
      const ws = new WebSocket(targetWsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      let settled = false;
      let connectTimeout: ReturnType<typeof setTimeout> | null = null;

      const finishResolve = () => {
        if (connectTimeout) {
          clearTimeout(connectTimeout);
          connectTimeout = null;
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const finishReject = (err: Error) => {
        if (connectTimeout) {
          clearTimeout(connectTimeout);
          connectTimeout = null;
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.onopen = () => {
        if (this.ws !== ws) {
          this.detachWebSocket(ws);
          try {
            ws.close(1000, "Superseded");
          } catch {}
          return;
        }
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
            } catch {}
          }
        }, 15000);
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        let msg: ListenWsServerMessage | null = null;
        try {
          msg = JSON.parse(String(event.data || "")) as ListenWsServerMessage;
        } catch {
          return;
        }
        if (!msg) return;

        if (msg.type === "ready") {
          this.reconnectAttempts = 0;
          this.httpFallbackMode = false;
          this.engineMode = msg.engine;
          this.engineLabel = msg.label || msg.engine;
          this.callbacks.onStatus(
            this.activeSource === "mic"
              ? `Listening: Outside Mic Only (${this.engineLabel})`
              : `Listening: System Audio Only (${this.engineLabel} · ignores outside noise)`,
            "info"
          );
          finishResolve();
          return;
        }

        if (msg.type === "interim") {
          const cleaned = cleanInterviewTranscript(msg.text || "");
          if (cleaned) {
            this.callbacks.onInterimTranscript(cleaned, msg.seq);
          }
          return;
        }

        if (msg.type === "transcript") {
          const cleaned = cleanInterviewTranscript(msg.text || "");
          if (cleaned) {
            this.hasSpokenSegment = true;
            this.callbacks.onInterimTranscript("", msg.seq);
            this.callbacks.onFinalTranscript(cleaned, msg.engine || this.engineLabel, msg.seq);
            if (this.capturingAudio && this.listening) {
              this.scheduleAutoSend();
            }
          }
          return;
        }

        if (msg.type === "stopped") {
          const resolveStopWait = this.stoppedWaitResolver;
          this.stoppedWaitResolver = null;
          resolveStopWait?.();
          return;
        }

        if (msg.type === "error") {
          const errText = msg.error || "WebSocket speech error";
          if (!settled) {
            finishReject(new Error(errText));
          } else {
            this.callbacks.onStatus(errText, "error");
          }
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        finishReject(new Error("Could not connect to /ws/listen speech stream."));
      };

      ws.onclose = (ev) => {
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (this.ws !== ws) return;
        this.ws = null;
        this.detachWebSocket(ws);

        if (!settled) {
          finishReject(
            new Error(
              ev?.code === 1008
                ? "Please sign in to use Listen."
                : "Could not connect to /ws/listen speech stream."
            )
          );
          return;
        }

        if (this.listening && !this.httpFallbackMode) {
          this.scheduleWebSocketReconnect();
        }
      };

      connectTimeout = setTimeout(() => {
        connectTimeout = null;
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          finishResolve();
        } else {
          if (this.ws === ws) {
            this.ws = null;
          }
          this.detachWebSocket(ws);
          try {
            ws.close(1000, "Connect timeout");
          } catch {}
          finishReject(new Error("Speech socket connection timed out."));
        }
      }, 8000);
    });
  }

  private handlePcmFrame(samples: Int16Array, rms: number): void {
    if (!this.capturingAudio) return;
    this.pushRingSamples(samples);
    if (this.callbacks.onAudioLevel) {
      this.callbacks.onAudioLevel(rms);
    }

    const desktopReady =
      this.desktopSpeechMode && Boolean(this.desktopSessionId && typeof window !== "undefined" && window.aiBridgeDesktop?.pushSpeechPcm);
    const wsReady =
      !desktopReady &&
      !this.httpFallbackMode &&
      !this.browserAsrMode &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN;
    if (!desktopReady && !wsReady && !this.httpFallbackMode && !this.browserAsrMode) return;

    // Isolated progressive VAD + low-latency PCM frames (never merges system and mic audio)
    const now = Date.now();
    const speechThreshold =
      this.activeSource === "mic" ? MIC_SPEECH_RMS_THRESHOLD : SYSTEM_SPEECH_RMS_THRESHOLD;
    const activeThreshold = this.inSpeech
      ? speechThreshold * SPEECH_CONTINUE_FACTOR
      : speechThreshold;

    const pushChunk = (buf: Int16Array) => {
      if (desktopReady && this.desktopSessionId) {
        void window.aiBridgeDesktop?.pushSpeechPcm?.(this.desktopSessionId, buf.slice()).catch(() => {});
      } else if (this.browserAsrMode) {
        this.browserUtteranceChunks.push(buf);
        this.browserUtteranceSamples += buf.length;
      } else if (this.httpFallbackMode) {
        this.fallbackUtteranceChunks.push(buf);
        this.fallbackUtteranceSamples += buf.length;
      } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(buf.buffer.slice(0) as ArrayBuffer);
        } catch {}
      }
    };

    const endUtterance = (rolling: boolean) => {
      if (desktopReady && this.desktopSessionId) {
        void window.aiBridgeDesktop?.endSpeechUtterance?.(this.desktopSessionId, rolling).catch(() => {});
      } else if (this.browserAsrMode) {
        this.flushBrowserUtterance(rolling, false);
      } else if (this.httpFallbackMode) {
        this.flushFallbackUtterance();
      } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: "utterance_end", rolling }));
        } catch {}
      }
    };

    if (rms >= activeThreshold) {
      if (this.autoSendTimer) {
        clearTimeout(this.autoSendTimer);
        this.autoSendTimer = null;
      }
      if (!this.inSpeech) {
        this.inSpeech = true;
        this.utteranceStartedAt = now;
        // Flush 400ms pre-roll frames first so weak initial consonants aren't clipped
        for (const pre of this.preRollFrames) {
          pushChunk(pre);
        }
        this.preRollFrames = [];
      }
      this.lastSpeechAt = now;
      pushChunk(samples);
      if (this.browserAsrMode) {
        this.browserLastSpeechSample = this.browserUtteranceSamples;
      }

      if (this.browserAsrMode && !this.browserInterimBusy) {
        if (
          (this.browserLastInterimSamples === 0 &&
            this.browserUtteranceSamples >= BROWSER_FIRST_INTERIM_SAMPLES) ||
          (this.browserLastInterimSamples > 0 &&
            this.browserUtteranceSamples - this.browserLastInterimSamples >=
              BROWSER_INTERIM_STEP_SAMPLES)
        ) {
          this.runBrowserInterimPass();
        }
      }

      const maxUtteranceMs = this.browserAsrMode ? BROWSER_MAX_UTTERANCE_MS : MAX_LOCAL_UTTERANCE_MS;
      const rollingOverlapMs = this.browserAsrMode ? BROWSER_ROLLING_OVERLAP_MS : 900;
      if (now - this.utteranceStartedAt >= maxUtteranceMs) {
        // Keep continuous speech active and advance timer cleanly with rolling overlap
        this.utteranceStartedAt = now - rollingOverlapMs;
        endUtterance(true);
      }
    } else if (this.inSpeech) {
      pushChunk(samples);
      const silenceElapsed = now - this.lastSpeechAt;
      const flushThresholdMs =
        this.browserAsrMode && this.browserUtteranceSamples >= CLAUSE_MIN_SAMPLES
          ? CLAUSE_PAUSE_FLUSH_MS
          : SILENCE_FLUSH_MS;
      if (silenceElapsed >= flushThresholdMs) {
        this.inSpeech = false;
        this.utteranceStartedAt = 0;
        endUtterance(false);
      }
    } else {
      this.preRollFrames.push(samples);
      if (this.preRollFrames.length > 7) {
        this.preRollFrames.shift();
      }
    }
  }

  private async acquireSystemAudioStream(): Promise<MediaStream> {
    const isElectronDesktop = Boolean(
      typeof window !== "undefined" && window.aiBridgeDesktop?.isElectron
    );
    const inIframe =
      typeof window !== "undefined" && (() => {
        try {
          return window.self !== window.top;
        } catch {
          return true;
        }
      })();

    // Reuse previously allowed system-audio display stream within this browser session (zero re-prompt)
    if (
      !isElectronDesktop &&
      this.cachedSystemStream &&
      hasLiveMediaTrack(this.cachedSystemStream.getAudioTracks())
    ) {
      return this.cachedSystemStream;
    }

    const featurePolicy =
      typeof document !== "undefined"
        ? (document as unknown as {
            permissionsPolicy?: { allowsFeature?: (f: string) => boolean };
            featurePolicy?: { allowsFeature?: (f: string) => boolean };
          })
        : null;
    const allowsDisplayCapture =
      featurePolicy?.permissionsPolicy?.allowsFeature?.("display-capture") ??
      featurePolicy?.featurePolicy?.allowsFeature?.("display-capture") ??
      true;

    if (!isElectronDesktop && inIframe && allowsDisplayCapture === false) {
      throw new ListenError(
        "IFRAME_BLOCKED",
        "System audio capture is blocked inside this embedded preview frame. Open Quick Round AI in a top-level browser tab or the Desktop App to capture speaker/earphone audio."
      );
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      throw new ListenError(
        inIframe ? "IFRAME_BLOCKED" : "UNAVAILABLE",
        inIframe
          ? "System audio capture is unavailable inside this embedded preview frame. Open Quick Round AI in a top-level browser tab or the Desktop App."
          : "Live system audio capture requires a desktop browser (Chrome/Edge) or the Quick Round AI Desktop App."
      );
    }

    const requestStart = Date.now();
    try {
      if (isElectronDesktop) {
        // Electron setDisplayMediaRequestHandler auto-grants system loopback audio with zero prompt
        return await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: true
        });
      }

      const stream = await requestDisplayMediaWithoutFocusSwitch({
        video: { displaySurface: "monitor" },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          // Keep audio playing in user's wired earphones or Bluetooth earbuds
          suppressLocalAudioPlayback: false
        } as MediaTrackConstraints,
        systemAudio: "include",
        monitorTypeSurfaces: "include",
        windowAudio: "system",
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        preferCurrentTab: false
      });

      this.cachedSystemStream = stream;
      this.callbacks.onDisplayStreamChange(this.hasCachedDisplayLink());
      stream.getTracks().forEach((track) => {
        track.onended = () => {
          if (this.cachedSystemStream === stream) {
            this.cachedSystemStream = null;
          }
          if (this.activeStream === stream) {
            void this.stop();
          }
          this.callbacks.onDisplayStreamChange(this.hasCachedDisplayLink());
        };
      });
      return stream;
    } catch (err) {
      const elapsedMs = Date.now() - requestStart;
      const errMsg = err instanceof Error ? err.message : "";
      const isPolicyDenied =
        !isElectronDesktop &&
        (/permissions policy|disallowed|feature policy/i.test(errMsg) ||
          (inIframe && err instanceof Error && err.name === "NotAllowedError" && elapsedMs < 250));

      if (isPolicyDenied) {
        throw new ListenError(
          "IFRAME_BLOCKED",
          "System audio capture is blocked inside this embedded preview frame. Open Quick Round AI in a top-level browser tab or use the Desktop App for automatic system loopback."
        );
      }

      if (err instanceof Error && err.name === "NotAllowedError") {
        if (isElectronDesktop) {
          throw new ListenError(
            "CANCELLED",
            "OS blocked system loopback audio. Allow Screen & System Audio Recording for Quick Round AI in your OS privacy settings and click Listen again."
          );
        }
        throw new ListenError(
          "CANCELLED",
          "System audio share was dismissed. Click Listen and select Entire Screen with 'Also share system audio' checked (stays linked for instant reuse)."
        );
      }

      throw new Error(errMsg || "Could not start system audio capture.");
    }
  }

  private async acquireMicrophoneAudioStream(): Promise<MediaStream> {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new ListenError(
        "UNAVAILABLE",
        "Microphone capture is unavailable in this browser context."
      );
    }

    try {
      const permStatus = await navigator.permissions?.query?.({
        name: "microphone" as PermissionName
      });
      if (permStatus?.state === "denied") {
        throw new ListenError(
          "MIC_DENIED",
          "Microphone permission is blocked in browser settings. Click the site settings icon in your address bar, allow Microphone, and click Outside Mic again."
        );
      }
    } catch (err) {
      if (err instanceof ListenError) throw err;
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        },
        video: false
      });
    } catch (err) {
      const errName = err instanceof Error ? err.name : "";
      const errMsg = err instanceof Error ? err.message : "";
      if (errName === "NotAllowedError" || errName === "PermissionDeniedError") {
        throw new ListenError(
          "MIC_DENIED",
          "Microphone access was denied. Allow microphone permission in your browser or OS settings to capture outside voice."
        );
      }
      if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
        throw new ListenError(
          "NO_AUDIO_TRACK",
          "No external or built-in microphone was detected on this device."
        );
      }
      throw new Error(errMsg || "Could not start outside microphone capture.");
    }
  }

  public async start(source: ListenAudioSource = "system"): Promise<void> {
    if (this.listening) {
      if (this.activeSource === source) return;
      await this.stop();
    }

    const attemptId = ++this.startSeq;
    this.activeSource = source;
    this.httpFallbackMode = false;
    this.reconnectAttempts = 0;
    this.callbacks.onAudioSourceChange?.(source);

    const isElectronDesktop = Boolean(
      typeof window !== "undefined" && window.aiBridgeDesktop?.isElectron
    );

    if (source === "mic") {
      this.callbacks.onStatus("Starting Outside Mic capture (noise suppressed)...", "info");
    } else {
      const reusedCachedAudio =
        !isElectronDesktop &&
        this.cachedSystemStream &&
        hasLiveMediaTrack(this.cachedSystemStream.getAudioTracks());
      this.callbacks.onStatus(
        isElectronDesktop
          ? "Linking System Audio Only (speakers/earphones · auto-allowed)..."
          : reusedCachedAudio
            ? "Resuming linked System Audio (no prompt)..."
            : "Select Entire Screen + 'Also share system audio' (remembered for session)...",
        "info"
      );
    }

    let stream: MediaStream;
    try {
      stream =
        source === "mic"
          ? await this.acquireMicrophoneAudioStream()
          : await this.acquireSystemAudioStream();
    } catch (err) {
      if (attemptId === this.startSeq) {
        this.activeSource = null;
        this.callbacks.onAudioSourceChange?.(null);
      }
      throw err;
    }

    if (attemptId !== this.startSeq) {
      if (stream !== this.cachedSystemStream) {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {}
        });
      }
      return;
    }

    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      if (stream === this.cachedSystemStream) {
        this.cachedSystemStream = null;
      }
      stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      if (attemptId === this.startSeq) {
        this.activeSource = null;
        this.callbacks.onAudioSourceChange?.(null);
      }
      throw new ListenError(
        "NO_AUDIO_TRACK",
        source === "mic"
          ? "No microphone audio track available."
          : "No system audio track shared. Re-click Listen and enable 'Also share system audio' (or 'Share tab audio') so opponent speech plays into Listen."
      );
    }

    if (source === "system") {
      // Keep raw digital audio un-distorted (no mic AEC/NS/AGC)
      await audioTracks[0]
        .applyConstraints({
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        })
        .catch(() => {});

      const videoTracks = stream.getVideoTracks();
      if (isElectronDesktop) {
        // Electron Read Screen captures directly via desktopCapturer IPC; stop dummy video track to save CPU/GPU
        videoTracks.forEach((t) => {
          try {
            t.stop();
          } catch {}
        });
      } else if (
        videoTracks.length > 0 &&
        !(this.cachedVideoStream && hasLiveMediaTrack(this.cachedVideoStream.getVideoTracks()))
      ) {
        // Preserve video track in browsers so Read Screen can capture silently without re-prompting
        const clonedVideoStream = new MediaStream([videoTracks[0].clone()]);
        this.setCachedDisplayStream(clonedVideoStream);
      } else {
        this.callbacks.onDisplayStreamChange(this.hasCachedDisplayLink());
      }
    } else {
      audioTracks[0].onended = () => {
        if (this.activeStream === stream) {
          void this.stop();
        }
      };
    }

    this.activeStream = stream;

    try {
      const desktopReady = await this.activateDesktopSpeechMode(attemptId, source);
      if (!desktopReady) {
        const browserReady = await this.activateBrowserSpeechMode(attemptId, source);
        if (!browserReady) {
          try {
            await this.connectWebSocket();
          } catch (wsErr) {
            const msg = wsErr instanceof Error ? wsErr.message : "";
            if (/sign in/i.test(msg)) {
              throw wsErr;
            }
            // Retry WS once after fresh auth check; if proxy still blocks WS upgrade, fall back to HTTP PCM streaming
            let connected = false;
            try {
              await this.connectWebSocket();
              connected = true;
            } catch {
              connected = await this.activateHttpFallbackIfAuthorized();
            }
            if (!connected) {
              throw wsErr;
            }
          }
        }
      }

      if (attemptId !== this.startSeq) {
        await this.stop();
        return;
      }

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({ latencyHint: "interactive" });
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      if (attemptId !== this.startSeq) {
        await ctx.close().catch(() => {});
        return;
      }
      this.audioContext = ctx;

      const audioOnlyStream = new MediaStream(audioTracks);
      const mediaSource = ctx.createMediaStreamSource(audioOnlyStream);
      this.sourceNode = mediaSource;

      const gain = ctx.createGain();
      gain.gain.value = 0;
      this.silenceGain = gain;

      let workletAttached = false;
      if (ctx.audioWorklet) {
        try {
          await ctx.audioWorklet.addModule("/audio-capture-worklet.js");
          if (attemptId !== this.startSeq) {
            await this.stop();
            return;
          }
          const worklet = new AudioWorkletNode(ctx, "pcm-downsample-processor", {
            processorOptions: { targetRate: TARGET_SAMPLE_RATE, frameSize: 800 }
          });
          worklet.port.onmessage = (
            ev: MessageEvent<{ type?: string; buffer?: ArrayBuffer; rms?: number }>
          ) => {
            if (ev.data?.type === "pcm" && ev.data.buffer) {
              this.handlePcmFrame(new Int16Array(ev.data.buffer), ev.data.rms || 0);
            }
          };
          mediaSource.connect(worklet);
          worklet.connect(gain);
          gain.connect(ctx.destination);
          this.workletNode = worklet;
          workletAttached = true;
        } catch {
          workletAttached = false;
        }
      }

      if (!workletAttached) {
        // Fallback for contexts without AudioWorklet (anti-aliased box filter + stereo-to-mono mixdown)
        const processor = ctx.createScriptProcessor(2048, 2, 1);
        const downsampler = new StreamingBoxDownsampler(ctx.sampleRate, TARGET_SAMPLE_RATE);
        processor.onaudioprocess = (e) => {
          const chCount = e.inputBuffer.numberOfChannels;
          const ch0 = e.inputBuffer.getChannelData(0);
          const ch1 = chCount > 1 ? e.inputBuffer.getChannelData(1) : null;
          const mono = new Float32Array(ch0.length);
          for (let i = 0; i < ch0.length; i++) {
            mono[i] = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
          }
          const downsampled = downsampler.pushSamples(mono);
          if (downsampled.length === 0) return;
          const pcm = new Int16Array(downsampled.length);
          let sumSq = 0;
          for (let i = 0; i < downsampled.length; i++) {
            const s = Math.max(-1, Math.min(1, downsampled[i]));
            sumSq += s * s;
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          this.handlePcmFrame(pcm, Math.sqrt(sumSq / downsampled.length));
        };
        mediaSource.connect(processor);
        processor.connect(gain);
        gain.connect(ctx.destination);
        this.legacyProcessor = processor;
      }

      this.capturingAudio = true;
      this.listening = true;
      this.callbacks.onListeningChange(true);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  public async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.startSeq += 1;
    const wasListening = this.listening;
    const stoppedSource = this.activeSource;

    this.capturingAudio = false;
    if (this.autoSendTimer) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }

    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }
    if (this.legacyProcessor) {
      try {
        this.legacyProcessor.disconnect();
      } catch {}
      this.legacyProcessor = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }
    if (this.silenceGain) {
      try {
        this.silenceGain.disconnect();
      } catch {}
      this.silenceGain = null;
    }
    if (this.audioContext) {
      try {
        await this.audioContext.close();
      } catch {}
      this.audioContext = null;
    }
    if (this.activeStream) {
      // Keep browser cachedSystemStream alive across Listen <-> Outside Mic switches so user isn't re-prompted
      if (this.activeStream !== this.cachedSystemStream) {
        this.activeStream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {}
        });
      }
      this.activeStream = null;
    }

    this.unsubscribeBrowserStatus();

    if (this.desktopSpeechMode && this.desktopSessionId) {
      const stopSessionId = this.desktopSessionId;
      this.desktopSessionId = null;
      await Promise.race([
        window.aiBridgeDesktop?.stopSpeechSession?.(stopSessionId).catch(() => {}) ?? Promise.resolve(),
        new Promise<void>((resolve) => setTimeout(resolve, 2600))
      ]);
      this.unsubscribeDesktopSpeech();
      this.closeCurrentWebSocket(false);
    } else if (this.browserAsrMode) {
      this.unsubscribeDesktopSpeech();
      if (this.browserUtteranceSamples > 0) {
        this.flushBrowserUtterance(false, true);
      }
      await Promise.race([
        this.browserQueue.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, BROWSER_STOP_FLUSH_WAIT_MS))
      ]);
      this.closeCurrentWebSocket(false);
    } else if (this.httpFallbackMode) {
      this.unsubscribeDesktopSpeech();
      if (this.fallbackUtteranceSamples > 0) {
        this.flushFallbackUtterance();
      }
      await this.fallbackQueue.catch(() => {});
      this.closeCurrentWebSocket(false);
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.unsubscribeDesktopSpeech();
      // Allow server to return final Moonshine upgrade before closing WS
      await this.gracefulStopWebSocket();
    } else {
      this.unsubscribeDesktopSpeech();
      this.closeCurrentWebSocket(false);
    }

    this.listening = false;
    this.activeSource = null;
    this.httpFallbackMode = false;
    this.desktopSpeechMode = false;
    this.desktopSessionId = null;
    this.browserAsrMode = false;
    this.reconnectAttempts = 0;
    this.inSpeech = false;
    this.preRollFrames = [];
    this.browserUtteranceChunks = [];
    this.browserUtteranceSamples = 0;
    this.browserLastSpeechSample = 0;
    this.browserLastInterimSamples = 0;
    this.browserInterimBusy = false;
    this.browserCompletedInterims.clear();
    this.browserInFlightInterim = null;
    this.fallbackUtteranceChunks = [];
    this.fallbackUtteranceSamples = 0;
    this.callbacks.onListeningChange(false);
    this.callbacks.onAudioSourceChange?.(null);

    this.callbacks.onInterimTranscript("");
    if (wasListening) {
      this.callbacks.onStatus(
        stoppedSource === "mic" ? "Outside microphone stopped." : "System audio listening stopped.",
        "info"
      );
    }
  }

  public destroy(): void {
    void this.stop();
    this.stopCachedDisplayStream();
  }
}
