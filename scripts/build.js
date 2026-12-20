const path = require("node:path");
const fsModule = require("node:fs");
const { spawnSync } = require("node:child_process");
const { syncSharedDirectories } = require("./sync-shared");

const ROOT_DIR = path.resolve(__dirname, "..");
const CLIENT_DIR = path.join(ROOT_DIR, "client");
const SERVER_DIR = path.join(ROOT_DIR, "server");

function resolveLocalBin(name) {
  const binName = process.platform === "win32" ? `${name}.cmd` : name;
  return path.join(ROOT_DIR, "node_modules", ".bin", binName);
}

function runStep(label, command, args, env, cwd = ROOT_DIR) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: "inherit",
    // Only .cmd launchers need a shell on Windows. Running node.exe through
    // cmd.exe breaks when its install path contains spaces (for example,
    // C:\Program Files\nodejs\node.exe).
    shell: process.platform === "win32" && /\.cmd$/i.test(command)
  });

  if (result.error) {
    console.error(`[build] Failed to start ${label}:`, result.error.message);
    process.exit(1);
  }
  if (typeof result.status === "number" && result.status !== 0) {
    process.exit(result.status);
  }
  if (result.signal) {
    console.error(`[build] ${label} terminated by signal ${result.signal}`);
    process.exit(1);
  }
}

syncSharedDirectories();

const buildEnv = {
  ...process.env,
  NODE_ENV: "production"
};

runStep(
  "server TypeScript build",
  resolveLocalBin("tsc"),
  ["-p", path.join(SERVER_DIR, "tsconfig.json")],
  buildEnv,
  SERVER_DIR
);
runStep(
  "Playwright cloud browser check",
  process.execPath,
  [path.join(SERVER_DIR, "scripts", "ensure-playwright-browser.cjs")],
  buildEnv,
  SERVER_DIR
);
runStep(
  "Next.js production build",
  resolveLocalBin("next"),
  ["build"],
  buildEnv,
  CLIENT_DIR
);

for (const pruneDir of [path.join(CLIENT_DIR, ".next", "cache")]) {
  try {
    if (fsModule.existsSync(pruneDir)) {
      fsModule.rmSync(pruneDir, { recursive: true, force: true });
    }
  } catch {
    // Non-fatal cleanup
  }
}
