import fs from "fs";
import path from "path";
import { Router } from "express";
import { publicLatestDesktopReleaseController } from "../controllers/admin.controller";
import { scheduleBootBrowserPrewarm } from "../services/ai-providers.service";
import { getHealthStatus } from "../services/health.service";
import { asyncHandler } from "../utils/errors";

export const healthRouter = Router();

let cachedPackageVersion = "1.0.0";
for (const pkgCandidate of [
  path.join(process.cwd(), "package.json"),
  path.join(process.cwd(), "..", "package.json")
]) {
  try {
    if (fs.existsSync(pkgCandidate)) {
      const pkg = JSON.parse(fs.readFileSync(pkgCandidate, "utf8")) as { version?: string };
      if (pkg.version) {
        cachedPackageVersion = pkg.version;
        break;
      }
    }
  } catch {
    // Keep checking candidates
  }
}

function getBuildFingerprint(): { buildId: string; version: string; fingerprint: string } {
  let buildId =
    process.env.VERCEL_DEPLOYMENT_ID ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.NEXT_BUILD_ID ||
    "";
  if (!buildId) {
    for (const buildIdPath of [
      path.join(process.cwd(), "client", ".next", "BUILD_ID"),
      path.join(process.cwd(), ".next", "BUILD_ID"),
      path.join(process.cwd(), "..", "client", ".next", "BUILD_ID")
    ]) {
      try {
        if (fs.existsSync(buildIdPath)) {
          buildId = fs.readFileSync(buildIdPath, "utf8").trim();
          if (buildId) break;
        }
      } catch {
        // Ignore in dev mode
      }
    }
  }
  const resolvedBuild = buildId || `v-${cachedPackageVersion}`;
  return {
    buildId: resolvedBuild,
    version: cachedPackageVersion,
    fingerprint: `${cachedPackageVersion}:${resolvedBuild}`
  };
}

healthRouter.get(
  "/health",
  asyncHandler(async (req, res) => {
    if (req.query.warm === "1") {
      scheduleBootBrowserPrewarm(0);
    }
    const report = await getHealthStatus();
    res.status(200).json({ ...report, ok: true });
  })
);

healthRouter.get(
  "/ready",
  asyncHandler(async (_req, res) => {
    const report = await getHealthStatus();
    res.status(report.ok ? 200 : 503).json({ ready: report.ok, db: report.db });
  })
);

healthRouter.get("/frontend-version", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.json({ ok: true, ...getBuildFingerprint() });
});

healthRouter.get("/desktop/latest", asyncHandler(publicLatestDesktopReleaseController));
