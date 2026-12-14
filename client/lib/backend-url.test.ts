import test from "node:test";
import assert from "node:assert/strict";
import {
  AI_STUDIO_DEV_BACKEND_URL,
  AI_STUDIO_SHARED_BACKEND_URL,
  LOCAL_BACKEND_URL,
  PRODUCTION_BACKEND_URL,
  apiUrl,
  fetchWithBackendResilience,
  getBackendCandidateBaseUrls,
  isCombinedSelfHostedLocation,
  normalizeBackendBaseUrl,
  probeCrossOriginFallbackReachable,
  resetUnreachableFallbackCache,
  resolveBackendBaseUrl,
  resolveFallbackBackendBaseUrl,
  wsUrl
} from "./backend-url";

test("normalizeBackendBaseUrl trims trailing slashes and ignores empty values", () => {
  assert.equal(normalizeBackendBaseUrl(""), "");
  assert.equal(normalizeBackendBaseUrl("   "), "");
  assert.equal(
    normalizeBackendBaseUrl("https://quickroundai.onrender.com/"),
    "https://quickroundai.onrender.com"
  );
  assert.equal(
    normalizeBackendBaseUrl("http://localhost:3000///"),
    "http://localhost:3000"
  );
});

test("resolveFallbackBackendBaseUrl connects Vercel frontend to Render and local ports cleanly", () => {
  assert.equal(
    resolveFallbackBackendBaseUrl({
      protocol: "https:",
      host: "asleai-3.vercel.app",
      hostname: "asleai-3.vercel.app",
      port: ""
    }),
    PRODUCTION_BACKEND_URL
  );
  assert.equal(
    resolveFallbackBackendBaseUrl({
      protocol: "https:",
      host: "asleai-3-git-main.vercel.app"
    }),
    PRODUCTION_BACKEND_URL
  );
  assert.equal(
    resolveFallbackBackendBaseUrl({
      protocol: "http:",
      host: "localhost:3001",
      hostname: "localhost",
      port: "3001"
    }),
    LOCAL_BACKEND_URL
  );
  assert.equal(
    resolveFallbackBackendBaseUrl({
      protocol: "http:",
      host: "localhost:3000",
      hostname: "localhost",
      port: "3000"
    }),
    ""
  );
  assert.equal(
    resolveFallbackBackendBaseUrl({
      protocol: "https:",
      host: "ais-dev-example.asia-southeast1.run.app"
    }),
    ""
  );
});

test("isCombinedSelfHostedLocation keeps localhost:3000 and AI Studio run.app hosts same-origin even when NEXT_PUBLIC_BACKEND_URL is configured", () => {
  assert.equal(
    isCombinedSelfHostedLocation({ protocol: "http:", host: "localhost:3000" }),
    true
  );
  assert.equal(
    isCombinedSelfHostedLocation({
      protocol: "https:",
      host: "ais-dev-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app"
    }),
    true
  );
  assert.equal(
    isCombinedSelfHostedLocation({ protocol: "https:", host: "asleai-3.vercel.app" }),
    false
  );
  assert.equal(
    isCombinedSelfHostedLocation({ protocol: "http:", host: "localhost:3001" }),
    false
  );

  // Even when configuredEnvUrl points to Render, localhost:3000 & run.app stay same-origin in auto mode
  assert.equal(
    resolveBackendBaseUrl({
      configuredEnvUrl: PRODUCTION_BACKEND_URL,
      windowLocation: {
        protocol: "https:",
        host: "ais-dev-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app"
      }
    }),
    ""
  );
  assert.equal(
    resolveBackendBaseUrl({
      configuredEnvUrl: PRODUCTION_BACKEND_URL,
      windowLocation: { protocol: "http:", host: "localhost:3000" }
    }),
    ""
  );
  // Vercel honors configuredEnvUrl / Render primary
  assert.equal(
    resolveBackendBaseUrl({
      configuredEnvUrl: PRODUCTION_BACKEND_URL,
      windowLocation: { protocol: "https:", host: "asleai-3.vercel.app" }
    }),
    PRODUCTION_BACKEND_URL
  );
});

test("resolveBackendBaseUrl honors explicit overrides, preferences, and active failover", () => {
  assert.equal(
    resolveBackendBaseUrl({
      overrideBaseUrl: "https://custom-api.example.com/"
    }),
    "https://custom-api.example.com"
  );
  assert.equal(
    resolveBackendBaseUrl({
      overrideBaseUrl: ""
    }),
    ""
  );
  assert.equal(
    resolveBackendBaseUrl({
      windowLocation: { protocol: "https:", host: "asleai-3.vercel.app" }
    }),
    PRODUCTION_BACKEND_URL
  );
  assert.equal(
    resolveBackendBaseUrl({
      preference: "fallback",
      windowLocation: { protocol: "https:", host: "asleai-3.vercel.app" }
    }),
    AI_STUDIO_DEV_BACKEND_URL
  );
  assert.equal(
    resolveBackendBaseUrl({
      preference: "render",
      windowLocation: { protocol: "http:", host: "localhost:3000" }
    }),
    PRODUCTION_BACKEND_URL
  );
  // Already on the AI Studio fallback host -> collapses to same-origin ""
  assert.equal(
    resolveBackendBaseUrl({
      preference: "fallback",
      windowLocation: {
        protocol: "https:",
        host: "ais-dev-7psttg3hor7une7xkr3vte-621274611024.asia-southeast1.run.app"
      }
    }),
    ""
  );
});

test("getBackendCandidateBaseUrls orders Render primary before AI Studio fallback on Vercel", () => {
  const candidates = getBackendCandidateBaseUrls({
    configuredEnvUrl: PRODUCTION_BACKEND_URL,
    windowLocation: { protocol: "https:", host: "asleai-3.vercel.app" },
    preference: "auto",
    activeFailoverBase: null
  });
  assert.deepEqual(candidates, [
    PRODUCTION_BACKEND_URL,
    AI_STUDIO_DEV_BACKEND_URL,
    AI_STUDIO_SHARED_BACKEND_URL
  ]);

  const localCandidates = getBackendCandidateBaseUrls({
    configuredEnvUrl: PRODUCTION_BACKEND_URL,
    windowLocation: { protocol: "http:", host: "localhost:3000" },
    preference: "auto",
    activeFailoverBase: null
  });
  assert.deepEqual(localCandidates, ["", PRODUCTION_BACKEND_URL]);
});

test("apiUrl resolves relative paths cross-origin when backend URL is configured and same-origin otherwise", () => {
  assert.equal(apiUrl("/api/pricing", ""), "/api/pricing");
  assert.equal(
    apiUrl("/api/pricing", "https://quickroundai.onrender.com/"),
    "https://quickroundai.onrender.com/api/pricing"
  );
  assert.equal(
    apiUrl("api/auth/me", "https://quickroundai.onrender.com"),
    "https://quickroundai.onrender.com/api/auth/me"
  );
  assert.equal(
    apiUrl("https://other.example.com/health", "https://quickroundai.onrender.com"),
    "https://other.example.com/health"
  );
});

test("wsUrl maps http/https backend URLs to ws/wss and falls back to Render/Vercel or windowLocation", () => {
  assert.equal(
    wsUrl("/ws/listen?token=abc", {
      overrideBaseUrl: "https://quickroundai.onrender.com/"
    }),
    "wss://quickroundai.onrender.com/ws/listen?token=abc"
  );
  assert.equal(
    wsUrl("/ws/listen?token=abc", {
      overrideBaseUrl: "http://127.0.0.1:3000"
    }),
    "ws://127.0.0.1:3000/ws/listen?token=abc"
  );
  assert.equal(
    wsUrl("/ws/listen?token=abc", {
      windowLocation: { protocol: "https:", host: "asleai-3.vercel.app" }
    }),
    "wss://quickroundai.onrender.com/ws/listen?token=abc"
  );
  assert.equal(
    wsUrl("/ws/listen?token=abc", {
      overrideBaseUrl: "",
      windowLocation: { protocol: "http:", host: "localhost:3000" }
    }),
    "ws://localhost:3000/ws/listen?token=abc"
  );
});

test("fetchWithBackendResilience retries 502 wake-up responses and recovers without failing", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const statuses: string[] = [];

  globalThis.fetch = (async () => {
    calls += 1;
    if (calls <= 2) {
      return new Response("Bad Gateway", { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;

  try {
    const res = await fetchWithBackendResilience(
      "/api/auth/login",
      { method: "POST" },
      {
        primaryRetryDelaysMs: [10, 10],
        attemptTimeoutMs: 1000,
        onStatus: (msg) => statuses.push(msg)
      }
    );
    assert.equal(res.status, 200);
    assert.equal(calls >= 3, true);
    assert.equal(statuses.length >= 1, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("probeCrossOriginFallbackReachable skips redirecting AI Studio proxies from Vercel without CORS preflight failures", async () => {
  resetUnreachableFallbackCache();
  const originalFetch = globalThis.fetch;
  let healthCalls = 0;

  globalThis.fetch = (async () => {
    healthCalls += 1;
    // Simulate a 302 IAP redirect under redirect: "manual" (opaqueredirect)
    return {
      ok: false,
      status: 0,
      type: "opaqueredirect",
      json: async () => ({})
    } as unknown as Response;
  }) as typeof fetch;

  try {
    const vercelLoc = { protocol: "https:", host: "asleai-3.vercel.app" };
    // Render itself skips pre-probe (always valid primary/fallback)
    assert.equal(
      await probeCrossOriginFallbackReachable(PRODUCTION_BACKEND_URL, { windowLocation: vercelLoc }),
      true
    );
    assert.equal(healthCalls, 0);

    // Redirecting AI Studio dev proxy returns false and gets cached
    assert.equal(
      await probeCrossOriginFallbackReachable(AI_STUDIO_DEV_BACKEND_URL, {
        windowLocation: vercelLoc
      }),
      false
    );
    assert.equal(healthCalls, 1);

    // Second check hits cache without re-fetching
    assert.equal(
      await probeCrossOriginFallbackReachable(AI_STUDIO_DEV_BACKEND_URL, {
        windowLocation: vercelLoc
      }),
      false
    );
    assert.equal(healthCalls, 1);
  } finally {
    resetUnreachableFallbackCache();
    globalThis.fetch = originalFetch;
  }
});
