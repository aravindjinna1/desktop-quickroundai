import test from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_MOONSHINE_MODEL,
  BROWSER_MOONSHINE_TINY_MODEL,
  buildBrowserHfMirrorUrls,
  cleanBrowserTranscriptText,
  computeAggregateDownloadPercent,
  computeMoonshineMaxNewTokens,
  findQuietSplitOffset,
  prepareBrowserPcmFloat32,
  removeDcAndHighPassFloat32,
  selectBrowserAsrConfigs,
  shouldPromoteBrowserInterimToFinal,
  splitAudioForBrowserAsr
} from "./browser-speech-helpers";

test("selectBrowserAsrConfigs prioritizes WebGPU, Base q8 on >=4-core WASM, and Tiny q8 on low-core WASM", () => {
  const gpuConfigs = selectBrowserAsrConfigs({ hasWebGpu: true, hardwareConcurrency: 8 });
  assert.equal(gpuConfigs[0].device, "webgpu");
  assert.equal(gpuConfigs[0].modelKind, "moonshine");
  assert.deepEqual(gpuConfigs[0].dtype, { encoder_model: "fp32", decoder_model_merged: "q4" });
  assert.ok(gpuConfigs.some((c) => c.device === "wasm" && c.modelKind === "whisper"));

  const multiCoreWasm = selectBrowserAsrConfigs({
    hasWebGpu: false,
    hardwareConcurrency: 4,
    crossOriginIsolated: false
  });
  assert.equal(multiCoreWasm[0].device, "wasm");
  assert.equal(multiCoreWasm[0].modelId, BROWSER_MOONSHINE_MODEL);
  assert.equal(multiCoreWasm[0].dtype, "q8");
  assert.equal(multiCoreWasm[1].modelId, BROWSER_MOONSHINE_TINY_MODEL);

  const lowCoreWasm = selectBrowserAsrConfigs({
    hasWebGpu: false,
    hardwareConcurrency: 2,
    crossOriginIsolated: false
  });
  assert.equal(lowCoreWasm[0].device, "wasm");
  assert.equal(lowCoreWasm[0].modelId, BROWSER_MOONSHINE_TINY_MODEL);
  assert.equal(lowCoreWasm[0].dtype, "q8");
});

test("prepareBrowserPcmFloat32 removes DC offset/hum, trims silence, and boosts quiet voice", () => {
  const silence = new Int16Array(16000);
  assert.equal(prepareBrowserPcmFloat32(silence).float32, null);

  const sampleRate = 16000;
  const totalSamples = sampleRate * 2;
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    // Low-amplitude 350Hz vocal tone between 0.5s and 1.5s + DC offset
    const envelope = i >= 8000 && i < 24000 ? 0.025 : 0;
    const tone = envelope * Math.sin((2 * Math.PI * 350 * i) / sampleRate);
    pcm[i] = Math.round((tone + 0.04) * 32767);
  }

  const prep = prepareBrowserPcmFloat32(pcm);
  assert.ok(prep.float32);
  assert.ok(prep.float32.length < totalSamples);

  const dcRemoved = removeDcAndHighPassFloat32(new Float32Array(2000).fill(0.5));
  let tailAvg = 0;
  for (let i = 1500; i < 2000; i++) tailAvg += Math.abs(dcRemoved[i]);
  assert.ok(tailAvg / 500 < 0.02);
});

test("splitAudioForBrowserAsr chunks 30s audio cleanly for Moonshine and clamps short utterance tokens", () => {
  const shortBuf = new Float32Array(16000 * 5);
  assert.equal(splitAudioForBrowserAsr(shortBuf, { modelKind: "moonshine" }).length, 1);

  const longBuf = new Float32Array(16000 * 30);
  const chunks = splitAudioForBrowserAsr(longBuf, { modelKind: "moonshine" });
  assert.equal(chunks.length, 4);
  assert.equal(chunks[0].length, 16000 * 11);

  assert.equal(computeMoonshineMaxNewTokens(6400, 16000), 24);
  assert.ok(computeMoonshineMaxNewTokens(16000 * 10, 16000) >= 70);
});

test("findQuietSplitOffset selects the quietest 20ms pause and shouldPromoteBrowserInterimToFinal avoids duplicate decodes", () => {
  const samples = new Int16Array(3200).fill(9000);
  // Make frame [960..1280) quiet
  for (let i = 960; i < 1280; i++) samples[i] = 20;
  assert.equal(findQuietSplitOffset(samples, 640, 2240, 320), 1280);

  assert.equal(
    shouldPromoteBrowserInterimToFinal({
      lastInterim: { seq: 2, coveredSamples: 24000, text: "Explain React hydration" },
      seq: 2,
      lastSpeechSample: 24200
    }),
    true
  );
  assert.equal(
    shouldPromoteBrowserInterimToFinal({
      lastInterim: { seq: 2, coveredSamples: 16000, text: "Explain" },
      seq: 2,
      lastSpeechSample: 24000
    }),
    false
  );
  assert.equal(
    shouldPromoteBrowserInterimToFinal({
      lastInterim: { seq: 1, coveredSamples: 24000, text: "Old seq" },
      seq: 2,
      lastSpeechSample: 24000
    }),
    false
  );
});

test("cleanBrowserTranscriptText filters hallucinations and stutters while preserving interview speech", () => {
  assert.equal(cleanBrowserTranscriptText("[BLANK_AUDIO] thank you.", 0.01), "");
  assert.equal(cleanBrowserTranscriptText("Thank you.", 0.2), "Thank you.");
  assert.equal(
    cleanBrowserTranscriptText("What is react js and docker compose?", 0.15),
    "What is React.js and Docker Compose?"
  );
});

test("buildBrowserHfMirrorUrls and computeAggregateDownloadPercent behave deterministically", () => {
  assert.deepEqual(
    buildBrowserHfMirrorUrls("https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/config.json"),
    [
      "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/main/config.json",
      "https://hf-mirror.com/onnx-community/moonshine-base-ONNX/resolve/main/config.json"
    ]
  );
  assert.equal(
    computeAggregateDownloadPercent({
      a: { loaded: 50, total: 100 },
      b: { loaded: 25, total: 100 }
    }),
    38
  );
});
