import helmet from "helmet";
import cors from "cors";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import { getConfig } from "../config/env";
import { logger } from "../utils/logger";

export const securityHeadersMiddleware = helmet({
  contentSecurityPolicy: false,
  frameguard: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
});

export function permissionsPolicyMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("Permissions-Policy", "display-capture=*, microphone=*");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
}

export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const existing = req.headers["x-request-id"];
  const requestId =
    typeof existing === "string" && existing.trim()
      ? existing.trim().slice(0, 64)
      : crypto.randomUUID();
  req.headers["x-request-id"] = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
}

export const DEFAULT_ALLOWED_CORS_ORIGINS: readonly string[] = [
  "https://asleai-3.vercel.app",
  "https://asleai-3-*.vercel.app",
  "https://ais-dev-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app",
  "https://ais-pre-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:3001",
  "http://127.0.0.1:3001"
];

export function normalizeOriginPattern(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
}

function splitOriginEntries(raw: string): string[] {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => normalizeOriginPattern(String(item || ""))).filter(Boolean);
      }
    } catch {
      // Fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(",")
    .map(normalizeOriginPattern)
    .filter(Boolean);
}

export function parseAllowedCorsOrigins(
  corsOrigin = "",
  frontendUrl = ""
): string[] | null {
  const configured = [
    ...splitOriginEntries(corsOrigin),
    ...splitOriginEntries(frontendUrl)
  ];
  if (configured.includes("*")) {
    return null;
  }
  return Array.from(
    new Set([
      ...DEFAULT_ALLOWED_CORS_ORIGINS.map(normalizeOriginPattern),
      ...configured
    ])
  );
}

function matchesWildcardOriginPattern(normalizedOrigin: string, pattern: string): boolean {
  if (!pattern.includes("*")) return false;
  try {
    const parsedOrigin = new URL(normalizedOrigin);
    const schemeIdx = pattern.indexOf("://");
    if (schemeIdx <= 0) return false;
    const schemePart = pattern.slice(0, schemeIdx);
    const restPattern = pattern.slice(schemeIdx + 3);
    if (parsedOrigin.protocol !== `${schemePart}:`) return false;

    const [hostPattern, portPattern] = restPattern.split(":", 2);
    if (!hostPattern || !hostPattern.includes("*")) return false;
    if (portPattern && parsedOrigin.port !== portPattern) return false;

    const host = parsedOrigin.hostname.toLowerCase();
    if (hostPattern.startsWith("*.")) {
      const suffix = hostPattern.slice(1); // ".vercel.app"
      return host.endsWith(suffix) && host.length > suffix.length;
    }

    const escaped = hostPattern
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[a-z0-9.-]+");
    return new RegExp(`^${escaped}$`).test(host);
  } catch {
    return false;
  }
}

export function isAllowedCorsOrigin(
  origin: string | undefined,
  allowedPatterns: string[] | null,
  requestHost?: string
): boolean {
  if (!origin || !allowedPatterns || allowedPatterns.length === 0) {
    return true;
  }
  const normalizedOrigin = normalizeOriginPattern(origin);
  if (!normalizedOrigin) return true;

  if (requestHost) {
    try {
      const parsedOrigin = new URL(normalizedOrigin);
      const cleanReqHost = requestHost.split(",")[0].trim().toLowerCase();
      if (cleanReqHost && parsedOrigin.host.toLowerCase() === cleanReqHost) {
        return true;
      }
    } catch {
      // Ignore malformed origin header
    }
  }

  for (const pattern of allowedPatterns) {
    if (pattern === "*") return true;
    if (pattern === normalizedOrigin) return true;
    if (matchesWildcardOriginPattern(normalizedOrigin, pattern)) {
      return true;
    }
  }
  return false;
}

const recentRejectedCorsLogs = new Map<string, number>();

export function createCorsMiddleware() {
  const cfg = getConfig();
  const configuredOrigins = parseAllowedCorsOrigins(cfg.corsOrigin, cfg.frontendUrl);

  return cors((req, callback) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const rawHost = req.headers["x-forwarded-host"] || req.headers.host;
    const requestHost = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(",")[0]?.trim();

    if (isAllowedCorsOrigin(origin, configuredOrigins, requestHost)) {
      callback(null, {
        origin: true,
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "X-Request-Id",
          "X-Assistant-Session"
        ],
        optionsSuccessStatus: 204,
        maxAge: 86400
      });
      return;
    }

    const now = Date.now();
    const key = origin || "unknown";
    const lastLogged = recentRejectedCorsLogs.get(key) || 0;
    if (now - lastLogged > 60_000) {
      if (recentRejectedCorsLogs.size > 100) {
        recentRejectedCorsLogs.clear();
      }
      recentRejectedCorsLogs.set(key, now);
      logger.warn("Blocked disallowed CORS origin", { origin, method: req.method });
    }
    // Reject cleanly without throwing an unhandled HTTP 500 error in Express
    callback(null, { origin: false });
  });
}
