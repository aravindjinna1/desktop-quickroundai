import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const helpers = require("./speech-helpers.js");

test("toUnpackedAsarPath and buildNativeSearchRoots handle packaged Electron app.asar paths", () => {
  assert.equal(
    helpers.toUnpackedAsarPath("C:\\Program Files\\QuickRound\\resources\\app.asar\\node_modules\\sherpa-onnx-win-x64"),
    "C:\\Program Files\\QuickRound\\resources\\app.asar.unpacked\\node_modules\\sherpa-onnx-win-x64"
  );
  const roots = helpers.buildNativeSearchRoots({
    resourcesPath: "/opt/QuickRound/resources",
    appPath: "/opt/QuickRound/resources/app.asar",
    cwd: "/opt/QuickRound"
  });
  assert.ok(roots.includes(path.join("/opt/QuickRound/resources", "app.asar.unpacked", "node_modules")));
  assert.ok(roots.includes(path.join("/opt/QuickRound/resources", "app.asar.unpacked")));
});

test("resolveElectronSpeechCacheDir selects persistent OS paths and honors overrides", () => {
  const winDir = helpers.resolveElectronSpeechCacheDir({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\Dev\\AppData\\Local" },
    homedir: "C:\\Users\\Dev",
    appUserDataPath: "C:\\Users\\Dev\\AppData\\Roaming\\Quick Round AI",
    probeWritability: false
  });
  assert.equal(winDir, path.join("C:\\Users\\Dev\\AppData\\Local", "AI-Bridge", "speech-models"));

  const linuxDir = helpers.resolveElectronSpeechCacheDir({
    platform: "linux",
    env: {},
    homedir: "/home/dev",
    appUserDataPath: "/home/dev/.config/Quick Round AI",
    probeWritability: false
  });
  assert.equal(linuxDir, path.join("/home/dev/.config/Quick Round AI", "speech-models"));

  const overrideDir = helpers.resolveElectronSpeechCacheDir({
    platform: "linux",
    env: { AI_BRIDGE_SPEECH_CACHE_DIR: "/tmp/custom-qr-models" },
    probeWritability: false
  });
  assert.equal(overrideDir, path.resolve("/tmp/custom-qr-models"));
});

test("formatLiveStreamingDraft and cleanSpeechTranscriptText normalize Zipformer/Moonshine outputs", () => {
  assert.equal(
    helpers.formatLiveStreamingDraft("HOW DO MICRO SERVICES SCALE IN KUBE NETES AND NODE JS"),
    "How do microservices scale in Kubernetes and Node.js"
  );
  assert.equal(helpers.cleanSpeechTranscriptText("[MUSIC] thanks for watching.", 0.01), "");
  assert.equal(
    helpers.cleanSpeechTranscriptText("explain react fibre and next js", 0.2),
    "explain React Fiber and Next.js"
  );
});

test("preparePcmFloat32 drops pure silence and normalizes soft speech cleanly", () => {
  assert.equal(helpers.preparePcmFloat32(Buffer.alloc(16000 * 2)).float32, null);

  const pcm = Buffer.alloc(16000 * 2);
  for (let i = 0; i < 16000; i++) {
    const voice = i >= 3200 && i < 12800 ? 0.03 * Math.sin((2 * Math.PI * 260 * i) / 16000) : 0;
    pcm.writeInt16LE(Math.round((voice + 0.015) * 32767), i * 2);
  }
  const prep = helpers.preparePcmFloat32(pcm);
  assert.ok(prep.float32 instanceof Float32Array);
  assert.ok((prep.float32 as Float32Array).length >= 2400);
});

test("findSherpaNativePackageDir resolves unpacked sherpa native node addon", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qr-sherpa-native-"));
  try {
    const pkgDir = path.join(tmpRoot, "node_modules", "sherpa-onnx-win-x64");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "sherpa-onnx.node"), "stub");
    const found = helpers.findSherpaNativePackageDir([tmpRoot], "win32", "x64");
    assert.equal(found, pkgDir);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
