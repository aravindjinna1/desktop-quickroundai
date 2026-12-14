import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import {
  hasDesktopLocalSpeechBridge,
  selectSpeechTransportMode
} from "../client/shared/listen-connection";

const require = createRequire(import.meta.url);

describe("Hybrid desktop local speech architecture", () => {
  it("prioritizes Electron desktop-local speech over browser WASM and server WS", () => {
    const fullDesktopBridge = {
      isElectron: true,
      startSpeechSession: async () => ({ ok: true, sessionId: "s1" }),
      pushSpeechPcm: async () => ({ ok: true }),
      stopSpeechSession: async () => ({ ok: true }),
      onSpeechEvent: () => () => {}
    };

    expect(hasDesktopLocalSpeechBridge(fullDesktopBridge)).toBe(true);
    expect(
      selectSpeechTransportMode({
        desktop: fullDesktopBridge,
        browserSpeechSupported: true
      })
    ).toBe("desktop-local");

    expect(
      selectSpeechTransportMode({
        desktop: { isElectron: true },
        browserSpeechSupported: true
      })
    ).toBe("browser-wasm");

    expect(
      selectSpeechTransportMode({
        desktop: null,
        browserSpeechSupported: false
      })
    ).toBe("server-ws");
  });

  it("packages Sherpa-ONNX, Moonshine/Transformers, and ONNX Runtime deps cleanly in electron-builder", () => {
    const rootDir = path.resolve(__dirname, "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as {
      build: { asarUnpack: string[]; files: string[] };
      scripts: { lint: string };
    };

    expect(pkg.build.asarUnpack).toContain("node_modules/sherpa-onnx-node/**");
    expect(pkg.build.asarUnpack).toContain("node_modules/sherpa-onnx-*/**");
    expect(pkg.build.asarUnpack).toContain("node_modules/onnxruntime-node/**");
    expect(pkg.build.asarUnpack).toContain("node_modules/onnxruntime-web/**");
    expect(pkg.build.asarUnpack).toContain("node_modules/@huggingface/tokenizers/**");

    expect(pkg.build.files).toContain("node_modules/@huggingface/**/*");
    expect(pkg.build.files).toContain("node_modules/onnxruntime-node/**/*");
    expect(pkg.build.files).toContain("node_modules/onnxruntime-web/**/*");
    expect(pkg.build.files).toContain("node_modules/onnxruntime-common/**/*");
    expect(pkg.build.files).toContain("node_modules/sherpa-onnx-node/**/*");
    expect(pkg.build.files).toContain("node_modules/sherpa-onnx-*/**/*");
    expect(pkg.scripts.lint).toContain("electron/speech-helpers.js");
    expect(pkg.scripts.lint).toContain("electron/speech-service.js");
  });

  it("exposes local speech IPC APIs from electron/preload.js and electron/main.js", () => {
    const rootDir = path.resolve(__dirname, "..");
    const preloadSrc = fs.readFileSync(path.join(rootDir, "electron", "preload.js"), "utf8");
    const mainSrc = fs.readFileSync(path.join(rootDir, "electron", "main.js"), "utf8");

    for (const method of [
      "getSpeechStatus",
      "prewarmSpeech",
      "startSpeechSession",
      "pushSpeechPcm",
      "endSpeechUtterance",
      "stopSpeechSession",
      "transcribeSpeechPcm",
      "onSpeechEvent",
      "onSpeechStatus"
    ]) {
      expect(preloadSrc).toContain(method);
    }

    for (const channel of [
      "ai-bridge:speech-get-status",
      "ai-bridge:speech-prewarm",
      "ai-bridge:speech-start-session",
      "ai-bridge:speech-push-pcm",
      "ai-bridge:speech-end-utterance",
      "ai-bridge:speech-stop-session",
      "ai-bridge:speech-transcribe-pcm"
    ]) {
      expect(preloadSrc).toContain(channel);
      expect(mainSrc).toContain(channel);
    }
  });

  it("executes Electron speech-service session lifecycle cleanly", async () => {
    const speechService = require("../electron/speech-service.js") as {
      getDesktopSpeechStatus: () => { phase: string };
      startSpeechSession: (opts?: Record<string, unknown>) => Promise<{ ok: boolean; sessionId: string }>;
      pushSpeechPcm: (sessionId: string, pcm: Buffer) => { ok: boolean };
      endSpeechUtterance: (sessionId: string, rolling?: boolean) => { ok: boolean };
      stopSpeechSession: (sessionId: string, waitMs?: number) => Promise<{ ok: boolean }>;
      disposeDesktopSpeech: () => Promise<void>;
    };

    const statusBefore = speechService.getDesktopSpeechStatus();
    expect(typeof statusBefore.phase).toBe("string");

    const started = await speechService.startSpeechSession({ emitEvent: () => {} });
    expect(started.ok).toBe(true);
    expect(started.sessionId).toMatch(/^desktop-speech-/);

    // Silence frame processes cleanly with no crash or throw
    const pushed = speechService.pushSpeechPcm(started.sessionId, Buffer.alloc(1600));
    expect(pushed.ok).toBe(true);

    const ended = speechService.endSpeechUtterance(started.sessionId, false);
    expect(ended.ok).toBe(true);

    const stopped = await speechService.stopSpeechSession(started.sessionId, 200);
    expect(stopped.ok).toBe(true);

    await speechService.disposeDesktopSpeech();
  });
});
