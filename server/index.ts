import fs from "fs";
import http from "http";
import path from "path";
import express from "express";
import { getConfig } from "./config/env";
import { createApiApp } from "./app";
import { closeDatabase, connectToDatabase } from "./db/client";
import {
  ensureDesktopReleasesSeeded,
  ensurePricingCardsSeeded,
  getProductConfigRepo
} from "./db/admin.repo";
import { closeBrowserBridge, scheduleBootBrowserPrewarm } from "./services/ai-providers.service";
import { warmUpLocalWhisper } from "./services/speech.service";
import { shouldWarmUpLocalSpeechOnBoot } from "./services/speech.helpers";
import { terminateOcrWorker } from "./services/ocr.service";
import { createListenWebSocketHandler } from "./ws/listen.ws";
import { parseAllowedCorsOrigins, isAllowedCorsOrigin } from "./middleware/security.middleware";
import { logger } from "./utils/logger";

interface NextAppLike {
  prepare: () => Promise<void>;
  getRequestHandler: () => (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  getUpgradeHandler?: () => (req: http.IncomingMessage, socket: unknown, head: Buffer) => void;
  close?: () => Promise<void>;
}

type NextFactory = (opts: { dev: boolean; dir: string }) => NextAppLike;

function resolveClientDirectory(): { clientDir: string; hasClientApp: boolean } {
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, "client"),
    path.resolve(cwd, "..", "client")
  ];
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "app")) ||
      fs.existsSync(path.join(candidate, ".next"))
    ) {
      return { clientDir: candidate, hasClientApp: true };
    }
  }
  return { clientDir: candidates[0], hasClientApp: false };
}

function loadOptionalNextFactory(hasClientApp: boolean): NextFactory | null {
  if (process.env.STANDALONE_BACKEND === "true" || !hasClientApp) {
    return null;
  }
  try {
    // Loaded dynamically so standalone Render deployments (without Next installed) run cleanly
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("next") as NextFactory;
  } catch {
    return null;
  }
}

function isServerPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdlinePath = `/proc/${pid}/cmdline`;
    if (fs.existsSync(cmdlinePath)) {
      const cmdline = fs.readFileSync(cmdlinePath, "utf8").replace(/\0/g, " ");
      if (cmdline && !/(node|tsx|next)/i.test(cmdline)) {
        return false;
      }
    }
  } catch {
    // Non-Linux or unreadable /proc entry; fall back to kill(pid, 0) result
  }
  return true;
}

function getNextDevLockPath(clientDir: string): string {
  return path.join(clientDir, ".next", "dev", "lock");
}

function removeOwnDevLock(clientDir: string): void {
  try {
    const lockPath = getNextDevLockPath(clientDir);
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (!parsed.pid || parsed.pid === process.pid) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Best-effort cleanup
  }
}

async function clearStaleNextDevLock(clientDir: string): Promise<void> {
  const lockPath = getNextDevLockPath(clientDir);
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, "utf8");
    let lockPid = 0;
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number") lockPid = parsed.pid;
    } catch {
      // Corrupt lock file — safe to remove
    }

    if (lockPid && isServerPidAlive(lockPid)) {
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (!isServerPidAlive(lockPid)) break;
      }
    }

    if (!lockPid || !isServerPidAlive(lockPid)) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Non-fatal
  }
}

export async function bootstrap(): Promise<void> {
  const cfg = getConfig();
  const dev = cfg.nodeEnv !== "production";
  const { clientDir, hasClientApp } = resolveClientDirectory();
  const nextFactory = loadOptionalNextFactory(hasClientApp);
  const serveFrontend = Boolean(nextFactory);

  if (dev && serveFrontend) {
    await clearStaleNextDevLock(clientDir);
  }

  // Begin MongoDB connection early in parallel with Next.js preparation
  connectToDatabase()
    .then(async () => {
      await Promise.all([
        ensurePricingCardsSeeded(),
        getProductConfigRepo(),
        ensureDesktopReleasesSeeded()
      ]);
    })
    .catch((err) =>
      logger.warn("DB init warning", { error: err instanceof Error ? err.message : String(err) })
    );

  let nextApp: NextAppLike | null = null;
  let nextHandler: ((req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) | null =
    null;

  if (nextFactory) {
    nextApp = nextFactory({ dev, dir: clientDir });
    nextHandler = nextApp.getRequestHandler();

    try {
      await nextApp.prepare();
    } catch (err) {
      if (dev) {
        logger.warn("Next.js dev prepare failed; clearing .next/dev cache and retrying once", {
          error: err instanceof Error ? err.message : String(err)
        });
        try {
          fs.rmSync(path.join(clientDir, ".next", "dev"), { recursive: true, force: true });
        } catch {
          // Best-effort cache reset
        }
        nextApp = nextFactory({ dev, dir: clientDir });
        nextHandler = nextApp.getRequestHandler();
        await nextApp.prepare();
      } else {
        logger.error("Next.js prepare failed", {
          error: err instanceof Error ? err.stack || err.message : String(err)
        });
        throw err;
      }
    }
  }

  const app = createApiApp();

  if (serveFrontend && nextHandler) {
    app.use("/public", express.static(path.join(clientDir, "public")));
    // Delegate all non-API routes to Next.js App Router
    app.all("*", (req, res) => {
      return nextHandler!(req, res);
    });
  } else {
    // Standalone Render backend API mode
    app.get("/", (_req, res) => {
      res.status(200).json({
        ok: true,
        service: "quick-round-ai-api",
        mode: "standalone"
      });
    });
  }

  const httpServer = http.createServer(app);
  const listenWs = createListenWebSocketHandler();
  const allowedWsOrigins = parseAllowedCorsOrigins(cfg.corsOrigin, cfg.frontendUrl);
  let whisperWarmupTimer: NodeJS.Timeout | null = null;

  httpServer.on("upgrade", (req, socket, head) => {
    const pathname = req.url?.split("?")[0] || "";
    if (pathname === "/ws/listen" || pathname === "/ws/listen/") {
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      const rawHost = req.headers["x-forwarded-host"] || req.headers.host;
      const requestHost = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(",")[0]?.trim();
      if (!isAllowedCorsOrigin(origin, allowedWsOrigins, requestHost)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      listenWs.handleUpgrade(req, socket, head);
      return;
    }
    // Preserve Next.js dev HMR socket upgrades when active
    if (dev && nextApp) {
      const nextUpgrade = nextApp.getUpgradeHandler?.();
      if (nextUpgrade) {
        nextUpgrade(req, socket, head);
        return;
      }
    }
    socket.destroy();
  });

  let activePort = cfg.port;
  let bindRetries = 0;
  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE" && bindRetries < 8) {
      bindRetries += 1;
      logger.warn(`Port ${activePort} busy during restart; retrying (${bindRetries}/8)...`);
      setTimeout(() => {
        httpServer.listen(activePort, "0.0.0.0");
      }, 350);
      return;
    }
    if (err.code === "EADDRINUSE" && activePort !== 3000) {
      logger.warn(`Port ${activePort} is in use; falling back to port 3000.`);
      activePort = 3000;
      httpServer.listen(3000, "0.0.0.0");
      return;
    }
    logger.error("HTTP server failed to bind", {
      port: activePort,
      code: err.code,
      error: err.message
    });
    process.exit(1);
  });

  httpServer.listen(activePort, "0.0.0.0", () => {
    logger.info(`AI Bridge SaaS server running at http://0.0.0.0:${activePort}`, {
      env: cfg.nodeEnv,
      mode: serveFrontend ? "combined-ssr" : "standalone-api"
    });

    if (dev && serveFrontend) {
      // Pre-compile homepage immediately so browser / preview probes hit warm SSR
      const warmReq = http.get(`http://127.0.0.1:${activePort}/`, (res) => {
        res.resume();
      });
      warmReq.on("error", () => {});
    }

    if (
      shouldWarmUpLocalSpeechOnBoot({
        nodeEnv: cfg.nodeEnv,
        env: process.env
      })
    ) {
      whisperWarmupTimer = setTimeout(() => {
        warmUpLocalWhisper();
      }, 1500);
      whisperWarmupTimer.unref();
    } else {
      logger.info("Server speech model pre-warmup paused (browser ASR active; set AI_BRIDGE_WARMUP_WHISPER=true to resume).");
    }

    // Pre-launch Chromium + warm one standby DeepAI tab in background so the first question has zero cold-start delay.
    scheduleBootBrowserPrewarm(400);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down gracefully...", { signal });

    if (whisperWarmupTimer) {
      clearTimeout(whisperWarmupTimer);
      whisperWarmupTimer = null;
    }

    // Release port 3000 and remove Next.js dev lock immediately before closing workers
    listenWs.closeAll();
    httpServer.closeIdleConnections?.();
    httpServer.closeAllConnections?.();
    httpServer.close();
    if (dev && serveFrontend) {
      removeOwnDevLock(clientDir);
    }

    const forceExit = setTimeout(() => process.exit(0), 1200);
    forceExit.unref();

    await Promise.race([
      Promise.allSettled([
        nextApp?.close?.() ?? Promise.resolve(),
        closeBrowserBridge(),
        terminateOcrWorker(),
        closeDatabase()
      ]),
      new Promise((r) => setTimeout(r, 900))
    ]);

    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
