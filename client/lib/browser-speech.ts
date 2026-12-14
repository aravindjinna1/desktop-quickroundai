"use client";

import type { LocalSpeechEngineId } from "../shared/types";
import { prepareBrowserPcmFloat32, type BrowserAsrDevice } from "./browser-speech-helpers";

export type BrowserSpeechPhase = "idle" | "loading" | "ready" | "error";

export interface BrowserSpeechStatusSnapshot {
  phase: BrowserSpeechPhase;
  progressPercent: number;
  engine: LocalSpeechEngineId | null;
  model: string | null;
  label: string | null;
  device: BrowserAsrDevice | null;
  error: string | null;
}

export interface BrowserTranscribeResult {
  text: string;
  skippedSilence?: boolean;
  superseded?: boolean;
  engine?: LocalSpeechEngineId;
  label?: string;
  device?: BrowserAsrDevice;
  durationMs: number;
}

type WorkerOutMessage =
  | {
      type: "progress";
      percent: number;
      file?: string;
      modelId?: string;
      device?: BrowserAsrDevice;
    }
  | {
      type: "ready";
      engine: LocalSpeechEngineId;
      model: string;
      label: string;
      device: BrowserAsrDevice;
    }
  | {
      type: "partial";
      id: number;
      text: string;
      seq?: number;
    }
  | {
      type: "result";
      id: number;
      text: string;
      engine: LocalSpeechEngineId;
      label: string;
      device: BrowserAsrDevice;
      durationMs: number;
      superseded?: boolean;
    }
  | {
      type: "error";
      id?: number;
      error: string;
    };

interface PendingJob {
  resolve: (result: BrowserTranscribeResult) => void;
  reject: (err: Error) => void;
  onPartialText?: (text: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_PREWARM_TIMEOUT_MS = 180_000;
const DEFAULT_INFER_TIMEOUT_MS = 45_000;

class BrowserSpeechClientManager {
  private worker: Worker | null = null;
  private status: BrowserSpeechStatusSnapshot = {
    phase: "idle",
    progressPercent: 0,
    engine: null,
    model: null,
    label: null,
    device: null,
    error: null
  };
  private listeners = new Set<(snapshot: BrowserSpeechStatusSnapshot) => void>();
  private warmupPromise: Promise<BrowserSpeechStatusSnapshot> | null = null;
  private warmupWaiters: Array<{
    resolve: (snapshot: BrowserSpeechStatusSnapshot) => void;
    reject: (err: Error) => void;
  }> = [];
  private nextJobId = 1;
  private pendingJobs = new Map<number, PendingJob>();

  public isSupported(): boolean {
    return typeof window !== "undefined" && typeof Worker !== "undefined" && typeof WebAssembly !== "undefined";
  }

  public getStatus(): BrowserSpeechStatusSnapshot {
    return { ...this.status };
  }

  public subscribe(listener: (snapshot: BrowserSpeechStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitStatus(patch: Partial<BrowserSpeechStatusSnapshot>): void {
    this.status = { ...this.status, ...patch };
    const snap = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {}
    }
  }

  private ensureWorker(): Worker {
    if (!this.isSupported()) {
      throw new Error("Web Workers or WebAssembly are not available in this browser.");
    }
    if (this.worker) return this.worker;

    const worker = new Worker(new URL("./browser-speech.worker.ts", import.meta.url), {
      type: "module"
    });

    worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === "progress") {
        this.emitStatus({
          phase: "loading",
          progressPercent: msg.percent,
          device: msg.device || this.status.device,
          error: null
        });
        return;
      }

      if (msg.type === "ready") {
        this.emitStatus({
          phase: "ready",
          progressPercent: 100,
          engine: msg.engine,
          model: msg.model,
          label: msg.label,
          device: msg.device,
          error: null
        });
        const snap = this.getStatus();
        const waiters = this.warmupWaiters.splice(0);
        for (const w of waiters) {
          w.resolve(snap);
        }
        return;
      }

      if (msg.type === "partial") {
        const job = this.pendingJobs.get(msg.id);
        if (job?.onPartialText && msg.text) {
          job.onPartialText(msg.text);
        }
        return;
      }

      if (msg.type === "result") {
        const job = this.pendingJobs.get(msg.id);
        if (!job) return;
        this.pendingJobs.delete(msg.id);
        clearTimeout(job.timer);
        job.resolve({
          text: msg.text,
          superseded: msg.superseded,
          engine: msg.engine,
          label: msg.label,
          device: msg.device,
          durationMs: msg.durationMs
        });
        return;
      }

      if (msg.type === "error") {
        if (typeof msg.id === "number") {
          const job = this.pendingJobs.get(msg.id);
          if (job) {
            this.pendingJobs.delete(msg.id);
            clearTimeout(job.timer);
            job.reject(new Error(msg.error || "Browser transcription failed."));
          }
        } else {
          const err = new Error(msg.error || "Could not load browser speech model.");
          this.emitStatus({
            phase: "error",
            error: err.message
          });
          this.warmupPromise = null;
          const waiters = this.warmupWaiters.splice(0);
          for (const w of waiters) {
            w.reject(err);
          }
        }
      }
    };

    worker.onerror = (ev) => {
      const errMsg = ev?.message || "Browser speech worker crashed.";
      this.emitStatus({ phase: "error", error: errMsg });
      this.warmupPromise = null;
      this.worker = null;
      try {
        worker.terminate();
      } catch {}
      const err = new Error(errMsg);
      const waiters = this.warmupWaiters.splice(0);
      for (const w of waiters) {
        w.reject(err);
      }
      for (const [id, job] of this.pendingJobs.entries()) {
        this.pendingJobs.delete(id);
        clearTimeout(job.timer);
        job.reject(err);
      }
    };

    this.worker = worker;
    return worker;
  }

  public prewarm(): Promise<BrowserSpeechStatusSnapshot> {
    if (this.status.phase === "ready") {
      return Promise.resolve(this.getStatus());
    }
    if (this.warmupPromise) {
      return this.warmupPromise;
    }

    const worker = this.ensureWorker();
    this.emitStatus({ phase: "loading", error: null });

    this.warmupPromise = new Promise<BrowserSpeechStatusSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.warmupWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.warmupWaiters.splice(idx, 1);
        this.warmupPromise = null;
        reject(new Error("Browser speech model download timed out."));
      }, DEFAULT_PREWARM_TIMEOUT_MS);

      const wrappedResolve = (snap: BrowserSpeechStatusSnapshot) => {
        clearTimeout(timer);
        resolve(snap);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };

      this.warmupWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
      worker.postMessage({ type: "warmup" });
    });

    return this.warmupPromise;
  }

  public async transcribePcm16(
    pcmInt16: Int16Array,
    options: {
      mode: "interim" | "final" | "replay";
      seq?: number;
      onPartialText?: (text: string) => void;
      timeoutMs?: number;
    }
  ): Promise<BrowserTranscribeResult> {
    const startMs = Date.now();
    const { float32, rms } = prepareBrowserPcmFloat32(pcmInt16);
    if (!float32) {
      return { text: "", skippedSilence: true, durationMs: Date.now() - startMs };
    }

    // Wait for pipeline initialization before submitting inference buffers
    await this.prewarm();
    const worker = this.ensureWorker();

    // Clone slice if subarray shares a larger buffer so transfer detaches cleanly
    const ownedFloat32 =
      float32.byteOffset === 0 && float32.byteLength === float32.buffer.byteLength
        ? float32
        : float32.slice();
    const samplesBuffer = ownedFloat32.buffer as ArrayBuffer;
    const jobId = this.nextJobId++;
    const timeoutMs =
      options.timeoutMs ?? (options.mode === "replay" ? 75_000 : DEFAULT_INFER_TIMEOUT_MS);

    return new Promise<BrowserTranscribeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingJobs.delete(jobId)) {
          reject(new Error("Browser speech inference timed out."));
        }
      }, timeoutMs);

      this.pendingJobs.set(jobId, {
        resolve,
        reject,
        onPartialText: options.onPartialText,
        timer
      });

      worker.postMessage(
        {
          type: "transcribe",
          id: jobId,
          samplesBuffer,
          rms,
          mode: options.mode,
          seq: options.seq
        },
        [samplesBuffer]
      );
    });
  }
}

export const browserSpeechClient = new BrowserSpeechClientManager();
