import { describe, expect, it } from "vitest";
import { shouldWarmUpLocalSpeechOnBoot } from "../server/services/speech.helpers";
import {
  BROWSER_MOONSHINE_MODEL,
  BROWSER_MOONSHINE_TINY_MODEL,
  buildBrowserHfMirrorUrls,
  cleanBrowserTranscriptText,
  computeAggregateDownloadPercent,
  computeMoonshineMaxNewTokens,
  findQuietSplitOffset,
  prepareBrowserPcmFloat32,
  selectBrowserAsrConfigs,
  shouldPromoteBrowserInterimToFinal,
  splitAudioForBrowserAsr
} from "../client/lib/browser-speech-helpers";

describe("server local speech warmup pause & opt-in", () => {
  it("pauses server speech warmup by default while preserving env opt-in", () => {
    expect(shouldWarmUpLocalSpeechOnBoot({ nodeEnv: "production", env: {} })).toBe(false);
    expect(shouldWarmUpLocalSpeechOnBoot({ nodeEnv: "development", env: {} })).toBe(false);
    expect(
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: "production",
        env: { AI_BRIDGE_WARMUP_WHISPER: "false" }
      })
    ).toBe(false);
    expect(
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: "test",
        env: { AI_BRIDGE_WARMUP_WHISPER: "true" }
      })
    ).toBe(false);
    expect(
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: "production",
        env: { K_SERVICE: "cloud-run-svc", AI_BRIDGE_WARMUP_WHISPER: "true" }
      })
    ).toBe(false);

    expect(
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: "production",
        env: { AI_BRIDGE_WARMUP_WHISPER: "true" }
      })
    ).toBe(true);
    expect(
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: "production",
        env: { AI_BRIDGE_SPEECH_MODE: "server" }
      })
    ).toBe(true);
  });
});

describe("client-side Transformers.js WebGPU & WASM speech optimization", () => {
  it("selects WebGPU fp32+q4 first when WebGPU exists, Base q8 on >=4-core WASM, and Tiny q8 on low-core WASM", () => {
    const gpuCascade = selectBrowserAsrConfigs({ hasWebGpu: true, hardwareConcurrency: 8 });
    expect(gpuCascade[0]).toMatchObject({
      device: "webgpu",
      modelKind: "moonshine",
      engine: "browser-moonshine-webgpu"
    });
    expect(gpuCascade.map((c) => c.engine)).toContain("browser-whisper-webgpu");
    expect(gpuCascade.map((c) => c.engine)).toContain("browser-whisper-wasm");

    const fastCpu = selectBrowserAsrConfigs({
      hasWebGpu: false,
      hardwareConcurrency: 6,
      crossOriginIsolated: false
    });
    expect(fastCpu[0]).toMatchObject({
      modelId: BROWSER_MOONSHINE_MODEL,
      device: "wasm",
      dtype: "q8"
    });

    const lowCpu = selectBrowserAsrConfigs({
      hasWebGpu: false,
      hardwareConcurrency: 2,
      crossOriginIsolated: false
    });
    expect(lowCpu[0]).toMatchObject({
      modelId: BROWSER_MOONSHINE_TINY_MODEL,
      device: "wasm",
      dtype: "q8"
    });
  });

  it("cleans quiet silence vs clear vocal PCM frames, splits 30s audio, and optimizes live pauses", () => {
    expect(prepareBrowserPcmFloat32(new Int16Array(16000)).float32).toBeNull();

    const samples = new Int16Array(16000 * 2);
    for (let i = 0; i < samples.length; i++) {
      const voice = i >= 8000 && i < 24000 ? 0.03 * Math.sin((2 * Math.PI * 320 * i) / 16000) : 0;
      samples[i] = Math.round((voice + 0.02) * 32767);
    }
    const prepared = prepareBrowserPcmFloat32(samples);
    expect(prepared.float32).not.toBeNull();

    const windows = splitAudioForBrowserAsr(new Float32Array(16000 * 30), {
      modelKind: "moonshine"
    });
    expect(windows).toHaveLength(4);
    expect(computeMoonshineMaxNewTokens(4800, 16000)).toBe(24);

    const rollBuf = new Int16Array(2560).fill(7000);
    for (let i = 640; i < 960; i++) rollBuf[i] = 10;
    expect(findQuietSplitOffset(rollBuf, 320, 1920, 320)).toBe(960);

    expect(
      shouldPromoteBrowserInterimToFinal({
        lastInterim: { seq: 4, coveredSamples: 19200, text: "Explain Docker layers" },
        seq: 4,
        lastSpeechSample: 19300
      })
    ).toBe(true);
    expect(
      shouldPromoteBrowserInterimToFinal({
        lastInterim: { seq: 4, coveredSamples: 12000, text: "Explain" },
        seq: 4,
        lastSpeechSample: 19300
      })
    ).toBe(false);
  });

  it("applies hallucination filtering, HF mirror failover, and aggregate progress math", () => {
    expect(cleanBrowserTranscriptText("[MUSIC] thanks for watching.", 0.01)).toBe("");
    expect(cleanBrowserTranscriptText("Explain kube netes and node js", 0.14)).toBe(
      "Explain Kubernetes and Node.js"
    );
    expect(
      buildBrowserHfMirrorUrls(
        "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/model.onnx",
        true
      )[0]
    ).toContain("https://hf-mirror.com/");
    expect(
      computeAggregateDownloadPercent({
        "onnx/encoder_model.onnx": { loaded: 80, total: 100 },
        "onnx/decoder_model_merged.onnx": { loaded: 20, total: 100 }
      })
    ).toBe(50);
  });
});
