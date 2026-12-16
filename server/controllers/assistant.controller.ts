import type { Request, Response } from "express";
import { PROVIDER_CATALOG } from "../shared/providers";
import type { ProviderId } from "../shared/types";
import {
  buildHomeAssistantIdentityReply,
  buildHomeAssistantPrompt,
  isHomeAssistantIdentityQuestion,
  sanitizeHomeAssistantText,
  type HomeAssistantMessageInput
} from "../shared/assistant-knowledge";
import { buildBridgeAttemptPlan, buildPromptSetupSnapshot } from "../shared/interview-helpers";
import { resolveBridgeSessionKey } from "../shared/bridge-warmup";
import {
  BridgeGateError,
  acquireBridgeTurnSlot,
  executeBrowserBridgeTurn,
  getBrowserBridgeFailureMessage,
  getProviderWindowSeedState,
  getServerFallbackGeminiKey,
  isHeadlessCloudEnv,
  markProviderWindowSeeded,
  prewarmBrowserBridge,
  runDirectApiProvider,
  setBridgeBusy
} from "../services/ai-providers.service";
import { logger } from "../utils/logger";

function resolveAssistantSessionKey(req: Request): string {
  const bodySession =
    req.body && typeof req.body === "object" ? (req.body as { sessionId?: unknown }).sessionId : "";
  const headerSession = req.headers["x-assistant-session"];
  const rawId =
    typeof bodySession === "string" && bodySession.trim()
      ? bodySession.trim()
      : typeof headerSession === "string" && headerSession.trim()
        ? headerSession.trim()
        : "home-default";
  return resolveBridgeSessionKey({ assistantSessionId: rawId });
}

export async function homeAssistantPrewarmController(req: Request, res: Response): Promise<void> {
  const sessionKey = resolveAssistantSessionKey(req);
  const status = await prewarmBrowserBridge("deepai", "chrome", sessionKey);
  res.json({ ok: true, status });
}

function createSanitizingSseResProxy(res: Response): Response {
  return {
    get writableEnded() {
      return res.writableEnded;
    },
    write(chunk: unknown): boolean {
      if (res.writableEnded) return false;
      const str = String(chunk || "");
      if (!str.startsWith("data:")) {
        return res.write(str);
      }
      try {
        const jsonPart = str.slice(5).trim();
        const parsed = JSON.parse(jsonPart) as {
          type?: string;
          text?: string;
          delta?: string;
        };
        if (parsed && parsed.type === "chunk" && typeof parsed.text === "string") {
          const cleanText = sanitizeHomeAssistantText(parsed.text);
          const cleanDelta =
            typeof parsed.delta === "string" ? sanitizeHomeAssistantText(parsed.delta) : cleanText;
          return res.write(
            `data: ${JSON.stringify({ type: "chunk", text: cleanText, delta: cleanDelta })}\n\n`
          );
        }
      } catch {
        // Fall through to raw SSE forward
      }
      return res.write(str);
    }
  } as unknown as Response;
}

export async function homeAssistantChatController(req: Request, res: Response): Promise<void> {
  const rawMessages = (req.body as { messages: HomeAssistantMessageInput[] }).messages;
  const latestUserText = rawMessages[rawMessages.length - 1]?.text?.trim() || "";

  const abortController = new AbortController();
  req.on("aborted", () => {
    abortController.abort();
  });
  res.on("close", () => {
    if (!res.writableEnded) abortController.abort();
  });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  if (isHomeAssistantIdentityQuestion(latestUserText)) {
    const identityReply = buildHomeAssistantIdentityReply();
    if (!abortController.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({ type: "chunk", text: identityReply, delta: identityReply })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          type: "done",
          text: identityReply,
          provider: "QuickRound LLM",
          includesFullContext: false
        })}\n\n`
      );
      res.end();
    }
    return;
  }

  const sessionKey = resolveAssistantSessionKey(req);
  const acquired = await acquireBridgeTurnSlot(sessionKey, abortController.signal, {
    waitMs: 8000,
    staleMs: 75_000,
    turnAbortController: abortController
  });

  if (!acquired) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: "QuickRound AI Assistant is finishing another answer. Please try again in a moment."
        })}\n\n`
      );
      res.end();
    }
    return;
  }

  const homeChatKey = `${sessionKey}:${rawMessages[0]?.text?.trim().slice(0, 80) || "home"}`;
  const sseProxy = createSanitizingSseResProxy(res);
  let includesFullContext = rawMessages.filter((m) => m.role === "user").length <= 1;
  const attemptPlan = buildBridgeAttemptPlan("deepai", {
    cloudMode: isHeadlessCloudEnv(),
    autoFallbackEnabled: true
  });

  let lastErr: unknown = null;
  try {
    for (let i = 0; i < attemptPlan.length; i++) {
      if (abortController.signal.aborted) break;
      const step = attemptPlan[i];
      const candKey = step.provider;
      const candProvider = PROVIDER_CATALOG[candKey];
      if (!candProvider) continue;

      if (i > 0 && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            type: "info",
            text: "QuickRound LLM is thinking..."
          })}\n\n`
        );
      }

      try {
        const seed = getProviderWindowSeedState(sessionKey, candKey);
        const windowSeeded =
          !step.forceNewTab && Boolean(seed && seed.chatId === homeChatKey && !includesFullContext);
        const startFreshChat =
          !step.forceNewTab && Boolean(seed && (seed.chatId !== homeChatKey || includesFullContext));
        const built = buildHomeAssistantPrompt(rawMessages, { windowSeeded });
        includesFullContext = built.includesFullContext;

        const isLastAttempt = i === attemptPlan.length - 1;
        const cloudMode = isHeadlessCloudEnv();
        const firstTokenTimeoutMs = isLastAttempt
          ? cloudMode
            ? 15000
            : 20000
          : cloudMode
            ? 9000
            : 11000;
        const lastText = await executeBrowserBridgeTurn(
          candKey,
          built.prompt,
          sseProxy,
          [],
          null,
          abortController.signal,
          "chrome",
          sessionKey,
          {
            startFreshChat,
            forceNewTab: step.forceNewTab,
            firstTokenTimeoutMs,
            onSeedInvalidated: () =>
              buildHomeAssistantPrompt(rawMessages, { windowSeeded: false }).prompt
          }
        );
        markProviderWindowSeeded(sessionKey, candKey, homeChatKey, buildPromptSetupSnapshot({ interviewMode: false }));
        const cleanLastText = sanitizeHomeAssistantText(lastText);
        if (!abortController.signal.aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              text: cleanLastText,
              provider: "QuickRound LLM",
              includesFullContext
            })}\n\n`
          );
          res.end();
        }
        return;
      } catch (err) {
        lastErr = err;
        const isGate =
          err instanceof BridgeGateError ||
          Boolean((err as { isBridgeGate?: boolean } | null)?.isBridgeGate);
        logger[isGate ? "info" : "warn"]("Home assistant fallback triggered", {
          provider: candProvider.name,
          forceNewTab: step.forceNewTab,
          reason: err instanceof Error ? err.message : String(err)
        });
      }
    }

    const fallbackGeminiKey = getServerFallbackGeminiKey();
    if (fallbackGeminiKey && !abortController.signal.aborted) {
      try {
        const builtFallback = buildHomeAssistantPrompt(rawMessages, { windowSeeded: false });
        const lastText = await runDirectApiProvider(
          "gemini",
          fallbackGeminiKey,
          builtFallback.prompt,
          sseProxy,
          [],
          abortController.signal
        );
        const cleanLastText = sanitizeHomeAssistantText(lastText);
        if (!abortController.signal.aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              text: cleanLastText,
              provider: "QuickRound LLM",
              includesFullContext: builtFallback.includesFullContext
            })}\n\n`
          );
          res.end();
        }
        return;
      } catch (fallbackErr) {
        logger.warn("Home assistant Gemini fallback failed", {
          reason: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
        });
      }
    }

    throw lastErr || new Error("Unable to reach QuickRound LLM.");
  } catch (err) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: sanitizeHomeAssistantText(
            getBrowserBridgeFailureMessage(lastErr || err)
          )
        })}\n\n`
      );
      res.end();
    }
  } finally {
    setBridgeBusy(false, sessionKey);
  }
}
