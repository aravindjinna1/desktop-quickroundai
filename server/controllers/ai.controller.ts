import type { Request, Response } from "express";
import { PROVIDER_CATALOG, isValidProviderId, normalizeBrowserId } from "../shared/providers";
import {
  DEFAULT_ATTACHMENT_PROMPT,
  DIRECT_VISION_PROVIDERS,
  buildBridgeAttemptPlan,
  buildHistoryDisplayText,
  buildPromptSetupSnapshot,
  buildQuickRoundIdentityResponse,
  composeScreenImageAndOcrPrompt,
  didTurnApplyInterviewSetup,
  formatTextAttachmentsBlock,
  getFallbackProviderOrder,
  isDirectIdentityQuestion,
  normalizeIncomingAttachments,
  sanitizeAssistantIdentityText,
  type NormalizedImageAttachment,
  type PromptSetupSnapshot
} from "../shared/interview-helpers";
import { resolveBridgeSessionKey } from "../shared/bridge-warmup";
import type { BrowserId, ProviderId } from "../shared/types";
import { appendChatMessageRepo, getUserChatByIdRepo } from "../db/chats.repo";
import { getUserTemplateSettingsRepo } from "../db/templates.repo";
import { getUserApiKeysRepo } from "../db/users.repo";
import { incrementUserUsageRepo } from "../db/profile.repo";
import { assertUsageTimerAllowsAi } from "../db/usage-timer.repo";
import {
  BridgeGateError,
  acquireBridgeTurnSlot,
  buildFinalPrompt,
  captureScreenshotForOcr,
  executeBrowserBridgeTurn,
  extractCombinedImageOcrText,
  formatApiError,
  getBridgeRuntimeStatus,
  getBrowserBridgeFailureMessage,
  getBrowserConnectionMeta,
  getProviderPage,
  getProviderWindowSeedState,
  getServerFallbackGeminiKey,
  isHeadlessCloudEnv,
  isOcrBusy,
  markProviderWindowSeeded,
  prewarmBrowserBridge,
  releaseBridgeSession,
  runDirectApiProvider,
  setBridgeBusy,
  setOcrBusy,
  type BuildFinalPromptOptions
} from "../services/ai-providers.service";
import { extractTextFromImageBuffer, prewarmOcrWorker } from "../services/ocr.service";
import { getSpeechEngineInfo, transcribePcm16 } from "../services/speech.service";
import { BadRequestError, TooManyRequestsError } from "../utils/errors";
import { logger } from "../utils/logger";

const PROVIDER_ERROR_MSG =
  "Choose Gemini, ChatGPT, DeepSeek, Claude, Duck.ai, DeepAI, or Perplexity.";

let ocrQueue: Promise<unknown> = Promise.resolve();

function createProviderPromptBuilders(
  basePromptWithFiles: string,
  imageAttachments: NormalizedImageAttachment[],
  eagerOcrPromise: Promise<string>,
  promptOptions: BuildFinalPromptOptions,
  activeChatId: string,
  sessionKey: string
) {
  const cachedOcrPrompts = new Map<string, string>();

  const getStrategyForProvider = (
    candKey: ProviderId,
    directApiMode: boolean,
    forceUnseeded = false
  ) => {
    if (directApiMode || forceUnseeded) {
      return {
        windowSeeded: false,
        previousInterviewSetupSeeded: false,
        previousSetup: null as PromptSetupSnapshot | null,
        startFreshChat: false
      };
    }
    const seed = getProviderWindowSeedState(sessionKey, candKey);
    const windowSeeded = Boolean(seed && seed.chatId === activeChatId);
    const startFreshChat = Boolean(seed && seed.chatId !== activeChatId);
    return {
      windowSeeded,
      previousInterviewSetupSeeded: windowSeeded ? Boolean(seed?.interviewSetupSeeded) : false,
      previousSetup: windowSeeded ? seed!.setup : null,
      startFreshChat
    };
  };

  const buildVisionPrompt = (
    candKey: ProviderId,
    directApiMode: boolean,
    forceUnseeded = false
  ) => {
    const strategy = getStrategyForProvider(candKey, directApiMode, forceUnseeded);
    return {
      ...strategy,
      appliedInterviewSetup: didTurnApplyInterviewSetup(basePromptWithFiles, promptOptions),
      prompt: buildFinalPrompt(basePromptWithFiles, {
        ...promptOptions,
        windowSeeded: strategy.windowSeeded,
        previousInterviewSetupSeeded: strategy.previousInterviewSetupSeeded,
        previousSetup: strategy.previousSetup
      })
    };
  };

  const getQuestionWithOcrForProvider = async (
    candKey: ProviderId,
    directApiMode: boolean,
    imageUploaded = false,
    forceUnseeded = false
  ): Promise<string> => {
    const strategy = getStrategyForProvider(candKey, directApiMode, forceUnseeded);
    const cacheKey = `${candKey}:${directApiMode ? "api" : "bridge"}:${strategy.windowSeeded ? "seeded" : "full"}:${strategy.previousInterviewSetupSeeded ? "iv" : "raw"}:${imageUploaded ? "img" : "ocr"}`;
    const cached = cachedOcrPrompts.get(cacheKey);
    if (cached !== undefined) return cached;
    const extractedText = await eagerOcrPromise;
    const combinedRaw =
      imageAttachments.length > 0
        ? composeScreenImageAndOcrPrompt(
            basePromptWithFiles,
            extractedText,
            imageAttachments.map((a) => a.name),
            { imageUploaded }
          )
        : basePromptWithFiles;
    const built = buildFinalPrompt(combinedRaw, {
      ...promptOptions,
      windowSeeded: strategy.windowSeeded,
      previousInterviewSetupSeeded: strategy.previousInterviewSetupSeeded,
      previousSetup: strategy.previousSetup
    });
    cachedOcrPrompts.set(cacheKey, built);
    return built;
  };

  return { buildVisionPrompt, getQuestionWithOcrForProvider };
}

export async function bridgeStatusController(req: Request, res: Response): Promise<void> {
  const sessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });
  res.json({ ok: true, status: getBridgeRuntimeStatus(sessionKey) });
}

export async function prewarmBridgeController(req: Request, res: Response): Promise<void> {
  const sessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });
  const rawProvider = String(req.body?.provider || "deepai").toLowerCase();
  if (!isValidProviderId(rawProvider)) {
    throw new BadRequestError(PROVIDER_ERROR_MSG);
  }
  const providerKey: ProviderId = rawProvider;
  const directApiMode = req.body?.directApiMode === true;

  if (directApiMode) {
    res.json({ ok: true, skipped: true, status: getBridgeRuntimeStatus(sessionKey) });
    return;
  }

  let requestedBrowser: BrowserId | undefined = req.body?.browser
    ? normalizeBrowserId(req.body.browser)
    : undefined;
  if (!requestedBrowser && req.user?.userId) {
    const savedTpl = await getUserTemplateSettingsRepo(req.user.userId).catch(() => null);
    if (savedTpl?.preferredBrowser) requestedBrowser = savedTpl.preferredBrowser;
  }

  void prewarmOcrWorker().catch(() => {});
  const status = await prewarmBrowserBridge(providerKey, requestedBrowser, sessionKey);
  res.json({ ok: true, status });
}

export async function releaseBridgeController(req: Request, res: Response): Promise<void> {
  const sessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });
  await releaseBridgeSession(sessionKey);
  res.json({ ok: true });
}

export async function openProviderController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  const rawProvider = String(req.body?.provider || "").toLowerCase();
  if (!isValidProviderId(rawProvider)) {
    throw new BadRequestError(PROVIDER_ERROR_MSG);
  }
  const providerKey: ProviderId = rawProvider;
  const provider = PROVIDER_CATALOG[providerKey];

  const sessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });

  const directApiMode = req.body?.directApiMode === true;
  if (directApiMode) {
    if (providerKey === "duckai") {
      throw new BadRequestError(
        "Duck.ai only supports Browser Bridge mode (no public REST API). Switch off Direct API Mode to use Duck.ai, or select a model with your saved API key."
      );
    }
    const userKeys = await getUserApiKeysRepo(req.user!.userId).catch(() => ({}) as Record<string, string>);
    const customKey = String(req.body?.apiKey || "").trim() || userKeys[providerKey] || "";
    if (!customKey) {
      throw new BadRequestError(
        `No API key saved for ${provider.name}. Enter your own ${provider.name} API key in Direct API settings (this app does not use central API keys), or switch off Direct API Mode to use Browser Bridge.`
      );
    }
    res.json({ provider: provider.name, url: provider.url, mode: "api" });
    return;
  }

  let requestedBrowser: BrowserId | undefined = req.body?.browser
    ? normalizeBrowserId(req.body.browser)
    : undefined;
  if (!requestedBrowser && req.user?.userId) {
    const savedTpl = await getUserTemplateSettingsRepo(req.user.userId).catch(() => null);
    if (savedTpl?.preferredBrowser) requestedBrowser = savedTpl.preferredBrowser;
  }

  const acquired = await acquireBridgeTurnSlot(sessionKey, undefined, { waitMs: 5000 });
  if (!acquired) {
    throw new TooManyRequestsError("Wait for the current response before switching services.");
  }

  try {
    const assistant = await getProviderPage(providerKey, requestedBrowser, sessionKey);
    const meta = getBrowserConnectionMeta(sessionKey);
    res.json({
      provider: provider.name,
      url: assistant.url(),
      mode: "browser",
      browserId: meta.browserId,
      browserMode: meta.browserConnectionMode,
      browserName: meta.activeBrowserName,
      status: getBridgeRuntimeStatus(sessionKey)
    });
  } finally {
    setBridgeBusy(false, sessionKey);
  }
}

export async function ocrImageController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  const dataUrl = String(req.body?.imageDataUrl || "");
  const silent = req.body?.silent === true;
  const match = dataUrl.match(
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i
  );
  if (!match) {
    res.status(400).json({ ok: false, error: "Invalid or empty screenshot image payload." });
    return;
  }

  const runOcr = async () => {
    setOcrBusy(true);
    try {
      const imageBuffer = Buffer.from(match[1], "base64");
      const result = await extractTextFromImageBuffer(imageBuffer);
      if (!result.ok) {
        res.status(silent ? 200 : 422).json(result);
        return;
      }
      if (req.user?.userId) {
        void incrementUserUsageRepo(req.user.userId, { ocrReads: 1 }).catch(() => {});
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : "Local OCR processing failed."
      });
    } finally {
      setOcrBusy(false);
    }
  };

  ocrQueue = ocrQueue.then(runOcr, runOcr);
  await ocrQueue;
}

export async function ocrCaptureController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  if (isOcrBusy()) {
    throw new TooManyRequestsError(
      "OCR is already running. Please wait.",
      "CAPTURE_IN_PROGRESS"
    );
  }
  const mode = String(req.body?.mode || "active-tab") === "url" ? "url" : "active-tab";
  const url = String(req.body?.url || "").trim();

  const sessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });

  setOcrBusy(true);
  try {
    const pngBuffer = await captureScreenshotForOcr({ mode, url, sessionKey });
    const result = await extractTextFromImageBuffer(pngBuffer);
    if (!result.ok) {
      res.status(422).json(result);
      return;
    }
    if (req.user?.userId) {
      void incrementUserUsageRepo(req.user.userId, { ocrReads: 1 }).catch(() => {});
    }
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not capture page for local OCR.";
    const status = /valid http|No active Browser Bridge/i.test(message) ? 400 : 500;
    res.status(status).json({ ok: false, error: message });
  } finally {
    setOcrBusy(false);
  }
}

export async function speechStatusController(_req: Request, res: Response): Promise<void> {
  res.json({ ok: true, ...getSpeechEngineInfo() });
}

export async function transcribePcmController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  let pcmBuffer: Buffer | null = null;
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    pcmBuffer = req.body;
  } else if (req.body && typeof req.body === "object" && (req.body as { pcm16Base64?: string }).pcm16Base64) {
    pcmBuffer = Buffer.from(String((req.body as { pcm16Base64: string }).pcm16Base64), "base64");
  }

  if (!pcmBuffer || pcmBuffer.length === 0) {
    throw new BadRequestError("Empty audio buffer.");
  }

  const userId = req.user?.userId;
  const durationSec = Math.round((pcmBuffer.length / 32000) * 100) / 100;
  const result = await transcribePcm16(pcmBuffer, {
    resolveFallbackGeminiApiKey: userId
      ? () =>
          getUserApiKeysRepo(userId)
            .then((keys) => keys?.gemini || null)
            .catch(() => null)
      : undefined
  });
  pcmBuffer = null;
  if (req.user?.userId && (durationSec > 0 || result?.text)) {
    void incrementUserUsageRepo(req.user.userId, {
      listenSeconds: durationSec,
      audioTranscriptions: result?.text ? 1 : 0
    }).catch(() => {});
  }
  res.json(result);
}

export async function chatStreamController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const { imageAttachments, textAttachments, attachmentNames, hasAttachments } =
    normalizeIncomingAttachments({
      attachments: body.attachments,
      imageDataUrl: body.imageDataUrl
    });
  const typedQuestion = String(body.message || "").trim();
  const rawQuestion = typedQuestion || (hasAttachments ? DEFAULT_ATTACHMENT_PROMPT : "");
  const requestedChatId = body.chatId ? String(body.chatId) : null;
  const rawProvider = String(body.provider || "deepai").toLowerCase();
  const directApiMode = body.directApiMode === true;

  if (!rawQuestion) {
    res.status(400).json({ error: "Enter a question or attach an image/file." });
    return;
  }
  if (!isValidProviderId(rawProvider)) {
    res.status(400).json({ error: PROVIDER_ERROR_MSG });
    return;
  }
  const providerKey: ProviderId = rawProvider;
  const provider = PROVIDER_CATALOG[providerKey];

  const textFilesBlock = formatTextAttachmentsBlock(textAttachments);
  const basePromptWithFiles = textFilesBlock ? `${rawQuestion}\n\n${textFilesBlock}` : rawQuestion;
  const alreadyHasScreenContext =
    basePromptWithFiles.includes("[SYSTEM INSTRUCTION FOR SCREEN CONTENT]") ||
    basePromptWithFiles.includes("--- EXTRACTED SCREEN CONTENT ---");

  // Start OCR extraction immediately in parallel with DB lookups and browser preparation
  const eagerOcrPromise =
    imageAttachments.length > 0 && !alreadyHasScreenContext
      ? extractCombinedImageOcrText(imageAttachments, { timeoutMs: 10000 }).catch(() => "")
      : Promise.resolve("");

  const [savedTpl, existingChat] = await Promise.all([
    getUserTemplateSettingsRepo(req.user!.userId).catch(() => ({}) as Record<string, unknown>),
    requestedChatId
      ? getUserChatByIdRepo(req.user!.userId, requestedChatId).catch(() => null)
      : Promise.resolve(null)
  ]);

  const reqProfile =
    body.interviewProfile && typeof body.interviewProfile === "object"
      ? (body.interviewProfile as Record<string, string>)
      : {};

  const mergedProfile = {
    role: reqProfile.role ?? (savedTpl.role as string) ?? "",
    experience: reqProfile.experience ?? (savedTpl.experience as string) ?? "",
    techStack: reqProfile.techStack ?? (savedTpl.techStack as string) ?? "",
    companyName: reqProfile.companyName ?? (savedTpl.companyName as string) ?? "",
    keyDetails: reqProfile.keyDetails ?? (savedTpl.keyDetails as string) ?? "",
    resumeText: reqProfile.resumeText ?? (savedTpl.resumeText as string) ?? "",
    jobDescription: reqProfile.jobDescription ?? (savedTpl.jobDescription as string) ?? ""
  };

  const useInterviewMode =
    body.interviewMode !== undefined ? body.interviewMode !== false : savedTpl.interviewMode !== false;
  const answerStyle =
    body.answerStyle !== undefined ? String(body.answerStyle) : String(savedTpl.answerStyle || "");
  const contextWindowEnabled =
    body.contextWindowEnabled !== undefined
      ? body.contextWindowEnabled !== false
      : savedTpl.contextWindowEnabled !== false;
  const teleprompterMode =
    body.teleprompterMode !== undefined
      ? Boolean(body.teleprompterMode)
      : Boolean(savedTpl.teleprompterMode);
  const autoFallbackEnabled =
    body.autoFallbackEnabled !== undefined
      ? body.autoFallbackEnabled === true
      : savedTpl.autoFallbackEnabled === true;
  const requestedBrowser: BrowserId = normalizeBrowserId(
    body.browser !== undefined ? body.browser : savedTpl.preferredBrowser
  );

  const promptOptions = {
    interviewMode: useInterviewMode,
    customTemplate:
      body.customTemplate !== undefined
        ? String(body.customTemplate)
        : String(savedTpl.customTemplate || ""),
    answerStyle,
    profile: mergedProfile,
    recentMessages: existingChat?.messages || [],
    contextWindowEnabled,
    teleprompterMode
  };

  const currentSetup = buildPromptSetupSnapshot(promptOptions);
  const historyText = buildHistoryDisplayText(rawQuestion, attachmentNames);
  const savedUser = await appendChatMessageRepo({
    userId: req.user!.userId,
    chatId: requestedChatId,
    role: "user",
    text: historyText,
    provider: providerKey
  });
  const activeChatId = savedUser.chatId;
  const streamSessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });
  const { buildVisionPrompt, getQuestionWithOcrForProvider } = createProviderPromptBuilders(
    basePromptWithFiles,
    imageAttachments,
    eagerOcrPromise,
    promptOptions,
    activeChatId,
    streamSessionKey
  );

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

  res.write(`data: ${JSON.stringify({ type: "chat", chatId: activeChatId })}\n\n`);

  if (!hasAttachments && isDirectIdentityQuestion(rawQuestion)) {
    const identityReply = buildQuickRoundIdentityResponse(useInterviewMode);
    if (!abortController.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({ type: "chunk", text: identityReply, delta: identityReply })}\n\n`
      );
      await appendChatMessageRepo({
        userId: req.user!.userId,
        chatId: activeChatId,
        role: "assistant",
        text: identityReply,
        provider: "Quick Round AI"
      }).catch(() => {});
      res.write(
        `data: ${JSON.stringify({
          type: "done",
          text: identityReply,
          provider: "Quick Round AI",
          chatId: activeChatId
        })}\n\n`
      );
      res.end();
    }
    return;
  }

  if (directApiMode) {
    if (!provider.supportsDirectApi) {
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: `${provider.name} uses Browser Bridge mode only and does not offer a public REST API key endpoint. Switch off Direct API Mode to use ${provider.name}, or pick Gemini, ChatGPT, Claude, DeepSeek, Perplexity, or DeepAI.`
        })}\n\n`
      );
      res.end();
      return;
    }
    const userKeys = await getUserApiKeysRepo(req.user!.userId);
    const customKey = String(body.apiKey || "").trim() || userKeys[providerKey] || "";
    if (!customKey) {
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: `No API key saved for ${provider.name}. Please add your own ${provider.name} API key in Direct API settings to get a response (this app does not provide central API keys), or turn OFF Direct API Mode to use Browser Bridge.`
        })}\n\n`
      );
      res.end();
      return;
    }

    const effectiveKeys = { ...userKeys, [providerKey]: customKey };
    const candidates: ProviderId[] = autoFallbackEnabled
      ? [providerKey, ...getFallbackProviderOrder(providerKey, { directApiMode: true, userKeys: effectiveKeys })]
      : [providerKey];

    let lastErr: unknown = null;
    for (let i = 0; i < candidates.length; i++) {
      if (abortController.signal.aborted) break;
      const candKey = candidates[i];
      const candProvider = PROVIDER_CATALOG[candKey];
      const candApiKey = effectiveKeys[candKey];
      if (!candProvider || !candApiKey) continue;
      if (i > 0) {
        res.write(
          `data: ${JSON.stringify({
            type: "info",
            provider: candProvider.name,
            text: `${PROVIDER_CATALOG[candidates[i - 1]].name} failed — auto-falling back to ${candProvider.name}...`
          })}\n\n`
        );
      }
      try {
        const supportsNativeVision = DIRECT_VISION_PROVIDERS.has(candKey);
        const promptToSend =
          imageAttachments.length > 0
            ? await getQuestionWithOcrForProvider(candKey, true, supportsNativeVision)
            : buildVisionPrompt(candKey, true).prompt;
        const imagesToSend = supportsNativeVision ? imageAttachments : [];
        const fullText = await runDirectApiProvider(
          candKey,
          candApiKey,
          promptToSend,
          res,
          imagesToSend,
          abortController.signal
        );
        const cleanFullText = sanitizeAssistantIdentityText(fullText);
        if (cleanFullText) {
          await appendChatMessageRepo({
            userId: req.user!.userId,
            chatId: activeChatId,
            role: "assistant",
            text: cleanFullText,
            provider: "Quick Round AI"
          }).catch(() => {});
        }
        if (!abortController.signal.aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              text: cleanFullText,
              provider: "Quick Round AI",
              chatId: activeChatId
            })}\n\n`
          );
          res.end();
        }
        return;
      } catch (apiErr) {
        lastErr = apiErr;
        logger.warn("Direct API provider failed", {
          provider: candProvider.name,
          error: apiErr instanceof Error ? apiErr.message : String(apiErr)
        });
      }
    }

    if (!abortController.signal.aborted && !res.writableEnded) {
      const friendlyError = formatApiError(
        provider.name,
        lastErr || new Error("All configured Direct API providers failed.")
      );
      res.write(`data: ${JSON.stringify({ type: "error", error: friendlyError })}\n\n`);
      res.end();
    }
    return;
  }

  const sessionKey = streamSessionKey;
  const acquired = await acquireBridgeTurnSlot(sessionKey, abortController.signal, {
    waitMs: 10_000,
    staleMs: 75_000,
    turnAbortController: abortController
  });

  if (!acquired) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: "The AI service is currently busy. Please wait a moment."
        })}\n\n`
      );
      res.end();
    }
    return;
  }

  let lastBridgeError: unknown = null;
  try {
    const cloudMode = isHeadlessCloudEnv();
    const effectiveAutoFallback =
      autoFallbackEnabled || providerKey === "deepai" || (cloudMode && providerKey === "duckai");
    const attemptPlan = buildBridgeAttemptPlan(providerKey, {
      cloudMode,
      autoFallbackEnabled: effectiveAutoFallback
    });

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
            text: "Generating response..."
          })}\n\n`
        );
      }
      try {
        const {
          prompt: promptForCand,
          startFreshChat,
          windowSeeded: candWindowSeeded,
          appliedInterviewSetup
        } = buildVisionPrompt(candKey, false, step.forceNewTab);
        const isLastAttempt = i === attemptPlan.length - 1;
        const firstTokenTimeoutMs = isLastAttempt
          ? cloudMode
            ? 15000
            : 20000
          : cloudMode
            ? 9000
            : 11000;
        const lastText = await executeBrowserBridgeTurn(
          candKey,
          promptForCand,
          res,
          imageAttachments,
          (imageUploaded) =>
            getQuestionWithOcrForProvider(candKey, false, imageUploaded, step.forceNewTab),
          abortController.signal,
          requestedBrowser,
          sessionKey,
          {
            startFreshChat: step.forceNewTab ? false : startFreshChat,
            forceNewTab: step.forceNewTab,
            requireCleanThread: !candWindowSeeded,
            firstTokenTimeoutMs,
            onSeedInvalidated: (imageUploaded) =>
              imageAttachments.length > 0
                ? getQuestionWithOcrForProvider(candKey, false, imageUploaded, true)
                : buildVisionPrompt(candKey, false, true).prompt
          }
        );
        markProviderWindowSeeded(
          sessionKey,
          candKey,
          activeChatId,
          currentSetup,
          imageAttachments.length > 0 || appliedInterviewSetup
        );
        const cleanLastText = sanitizeAssistantIdentityText(lastText);
        await appendChatMessageRepo({
          userId: req.user!.userId,
          chatId: activeChatId,
          role: "assistant",
          text: cleanLastText,
          provider: "Quick Round AI"
        }).catch(() => {});
        if (!abortController.signal.aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              text: cleanLastText,
              provider: "Quick Round AI",
              chatId: activeChatId
            })}\n\n`
          );
          res.end();
        }
        return;
      } catch (err) {
        lastBridgeError = err;
        const isGate =
          err instanceof BridgeGateError ||
          Boolean((err as { isBridgeGate?: boolean } | null)?.isBridgeGate);
        if (isGate) {
          logger.info("AI provider attempt fallback triggered", {
            provider: candProvider.name,
            forceNewTab: step.forceNewTab,
            reason: err instanceof Error ? err.message : String(err)
          });
        } else {
          logger.warn("AI provider request failed", {
            provider: candProvider.name,
            forceNewTab: step.forceNewTab,
            reason: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    const fallbackGeminiKey = getServerFallbackGeminiKey();
    if (fallbackGeminiKey && !abortController.signal.aborted) {
      try {
        const promptForFallback =
          imageAttachments.length > 0
            ? await getQuestionWithOcrForProvider("gemini", true, true)
            : buildVisionPrompt("gemini", true).prompt;
        const fullText = await runDirectApiProvider(
          "gemini",
          fallbackGeminiKey,
          promptForFallback,
          res,
          imageAttachments,
          abortController.signal
        );
        const cleanLastText = sanitizeAssistantIdentityText(fullText);
        if (cleanLastText) {
          await appendChatMessageRepo({
            userId: req.user!.userId,
            chatId: activeChatId,
            role: "assistant",
            text: cleanLastText,
            provider: "Quick Round AI"
          }).catch(() => {});
        }
        if (!abortController.signal.aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              text: cleanLastText,
              provider: "Quick Round AI",
              chatId: activeChatId
            })}\n\n`
          );
          res.end();
        }
        return;
      } catch (fallbackErr) {
        logger.warn("Server Gemini cloud fallback failed", {
          reason: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
        });
      }
    }

    throw lastBridgeError || new Error("Failed to generate response.");
  } catch (err) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      const failureMessage = getBrowserBridgeFailureMessage(lastBridgeError || err);
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: sanitizeAssistantIdentityText(failureMessage)
        })}\n\n`
      );
      res.end();
    }
  } finally {
    setBridgeBusy(false, sessionKey);
  }
}

export async function chatNonStreamController(req: Request, res: Response): Promise<void> {
  if (req.user?.userId) {
    await assertUsageTimerAllowsAi(req.user.userId);
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const { imageAttachments, textAttachments, attachmentNames, hasAttachments } =
    normalizeIncomingAttachments({
      attachments: body.attachments,
      imageDataUrl: body.imageDataUrl
    });
  const typedQuestion = String(body.message || "").trim();
  const rawQuestion = typedQuestion || (hasAttachments ? DEFAULT_ATTACHMENT_PROMPT : "");
  const requestedChatId = body.chatId ? String(body.chatId) : null;
  const rawProvider = String(body.provider || "deepai").toLowerCase();

  if (!rawQuestion) {
    throw new BadRequestError("Enter a question or attach an image/file.");
  }
  if (!isValidProviderId(rawProvider)) {
    throw new BadRequestError(PROVIDER_ERROR_MSG);
  }
  const providerKey: ProviderId = rawProvider;
  const provider = PROVIDER_CATALOG[providerKey];

  const textFilesBlock = formatTextAttachmentsBlock(textAttachments);
  const basePromptWithFiles = textFilesBlock ? `${rawQuestion}\n\n${textFilesBlock}` : rawQuestion;
  const alreadyHasScreenContext =
    basePromptWithFiles.includes("[SYSTEM INSTRUCTION FOR SCREEN CONTENT]") ||
    basePromptWithFiles.includes("--- EXTRACTED SCREEN CONTENT ---");

  const eagerOcrPromise =
    imageAttachments.length > 0 && !alreadyHasScreenContext
      ? extractCombinedImageOcrText(imageAttachments, { timeoutMs: 10000 }).catch(() => "")
      : Promise.resolve("");

  const [savedTpl, existingChat] = await Promise.all([
    getUserTemplateSettingsRepo(req.user!.userId).catch(() => ({}) as Record<string, unknown>),
    requestedChatId
      ? getUserChatByIdRepo(req.user!.userId, requestedChatId).catch(() => null)
      : Promise.resolve(null)
  ]);

  const reqProfile =
    body.interviewProfile && typeof body.interviewProfile === "object"
      ? (body.interviewProfile as Record<string, string>)
      : {};
  const mergedProfile = {
    role: reqProfile.role ?? (savedTpl.role as string) ?? "",
    experience: reqProfile.experience ?? (savedTpl.experience as string) ?? "",
    techStack: reqProfile.techStack ?? (savedTpl.techStack as string) ?? "",
    companyName: reqProfile.companyName ?? (savedTpl.companyName as string) ?? "",
    keyDetails: reqProfile.keyDetails ?? (savedTpl.keyDetails as string) ?? "",
    resumeText: reqProfile.resumeText ?? (savedTpl.resumeText as string) ?? "",
    jobDescription: reqProfile.jobDescription ?? (savedTpl.jobDescription as string) ?? ""
  };

  const promptOptions = {
    interviewMode:
      body.interviewMode !== undefined ? body.interviewMode !== false : savedTpl.interviewMode !== false,
    customTemplate:
      body.customTemplate !== undefined
        ? String(body.customTemplate)
        : String(savedTpl.customTemplate || ""),
    answerStyle:
      body.answerStyle !== undefined ? String(body.answerStyle) : String(savedTpl.answerStyle || ""),
    profile: mergedProfile,
    recentMessages: existingChat?.messages || [],
    contextWindowEnabled:
      body.contextWindowEnabled !== undefined
        ? body.contextWindowEnabled !== false
        : savedTpl.contextWindowEnabled !== false,
    teleprompterMode:
      body.teleprompterMode !== undefined
        ? Boolean(body.teleprompterMode)
        : Boolean(savedTpl.teleprompterMode)
  };

  const directApiMode = body.directApiMode === true;
  const supportsNativeVision = directApiMode && DIRECT_VISION_PROVIDERS.has(providerKey);
  const currentSetup = buildPromptSetupSnapshot(promptOptions);

  const savedUser = await appendChatMessageRepo({
    userId: req.user!.userId,
    chatId: requestedChatId,
    role: "user",
    text: buildHistoryDisplayText(rawQuestion, attachmentNames),
    provider: providerKey
  });
  const activeChatId = savedUser.chatId;
  const nonStreamSessionKey = resolveBridgeSessionKey({ userId: req.user?.userId });
  const { buildVisionPrompt, getQuestionWithOcrForProvider } = createProviderPromptBuilders(
    basePromptWithFiles,
    imageAttachments,
    eagerOcrPromise,
    promptOptions,
    activeChatId,
    nonStreamSessionKey
  );

  if (!hasAttachments && isDirectIdentityQuestion(rawQuestion)) {
    const identityReply = buildQuickRoundIdentityResponse(promptOptions.interviewMode);
    await appendChatMessageRepo({
      userId: req.user!.userId,
      chatId: activeChatId,
      role: "assistant",
      text: identityReply,
      provider: "Quick Round AI"
    }).catch(() => {});
    res.json({ answer: identityReply, provider: "Quick Round AI", chatId: activeChatId });
    return;
  }

  let fullAnswer = "";
  const mockRes = {
    writableEnded: false,
    write: (data: string) => {
      const clean = data.replace(/^data:\s*/, "").trim();
      try {
        const parsed = JSON.parse(clean) as { type?: string; text?: string };
        if ((parsed.type === "chunk" || parsed.type === "done") && parsed.text) {
          fullAnswer = parsed.text;
        }
      } catch {}
      return true;
    }
  } as unknown as Response;

  if (directApiMode) {
    if (!provider.supportsDirectApi) {
      throw new BadRequestError(
        `${provider.name} only supports Browser Bridge mode (no public REST API). Switch off Direct API Mode to use ${provider.name}, or pick Gemini, ChatGPT, Claude, DeepSeek, Perplexity, or DeepAI.`
      );
    }
    const userKeys = await getUserApiKeysRepo(req.user!.userId);
    const customKey = String(body.apiKey || "").trim() || userKeys[providerKey] || "";
    if (!customKey) {
      throw new BadRequestError(
        `No API key saved for ${provider.name}. Add your own ${provider.name} API key in Direct API settings, or turn OFF Direct API Mode for Browser Bridge.`
      );
    }
    const promptToSend =
      imageAttachments.length > 0
        ? await getQuestionWithOcrForProvider(providerKey, true, supportsNativeVision)
        : buildVisionPrompt(providerKey, true).prompt;
    fullAnswer = await runDirectApiProvider(
      providerKey,
      customKey,
      promptToSend,
      mockRes,
      supportsNativeVision ? imageAttachments : []
    );
  } else {
    const sessionKey = nonStreamSessionKey;
    const acquired = await acquireBridgeTurnSlot(sessionKey, undefined, {
      waitMs: 10_000,
      staleMs: 75_000
    });
    if (!acquired) {
      throw new TooManyRequestsError("The AI service is currently busy. Please wait a moment.");
    }
    const requestedBrowser: BrowserId = normalizeBrowserId(
      body.browser !== undefined ? body.browser : savedTpl.preferredBrowser
    );
    const cloudMode = isHeadlessCloudEnv();
    const attemptPlan = buildBridgeAttemptPlan(providerKey, {
      cloudMode,
      autoFallbackEnabled: providerKey === "deepai" || (cloudMode && providerKey === "duckai")
    });

    let lastErr: unknown = null;
    try {
      for (let i = 0; i < attemptPlan.length; i++) {
        const step = attemptPlan[i];
        const candKey = step.provider;
        const isLastAttempt = i === attemptPlan.length - 1;
        const firstTokenTimeoutMs = isLastAttempt
          ? cloudMode
            ? 15000
            : 20000
          : cloudMode
            ? 9000
            : 11000;
        try {
          const {
            prompt: promptForCand,
            startFreshChat,
            windowSeeded: candWindowSeeded,
            appliedInterviewSetup
          } = buildVisionPrompt(candKey, false, step.forceNewTab);
          fullAnswer = await executeBrowserBridgeTurn(
            candKey,
            promptForCand,
            mockRes,
            imageAttachments,
            (imageUploaded) =>
              getQuestionWithOcrForProvider(candKey, false, imageUploaded, step.forceNewTab),
            undefined,
            requestedBrowser,
            sessionKey,
            {
              startFreshChat: step.forceNewTab ? false : startFreshChat,
              forceNewTab: step.forceNewTab,
              requireCleanThread: !candWindowSeeded,
              firstTokenTimeoutMs,
              onSeedInvalidated: (imageUploaded) =>
                imageAttachments.length > 0
                  ? getQuestionWithOcrForProvider(candKey, false, imageUploaded, true)
                  : buildVisionPrompt(candKey, false, true).prompt
            }
          );
          markProviderWindowSeeded(
            sessionKey,
            candKey,
            activeChatId,
            currentSetup,
            imageAttachments.length > 0 || appliedInterviewSetup
          );
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
    } finally {
      setBridgeBusy(false, sessionKey);
    }
    if (lastErr) {
      const fallbackGeminiKey = getServerFallbackGeminiKey();
      if (fallbackGeminiKey) {
        try {
          const promptForFallback =
            imageAttachments.length > 0
              ? await getQuestionWithOcrForProvider("gemini", true, true)
              : buildVisionPrompt("gemini", true).prompt;
          fullAnswer = await runDirectApiProvider(
            "gemini",
            fallbackGeminiKey,
            promptForFallback,
            mockRes,
            imageAttachments
          );
          lastErr = null;
        } catch (fallbackErr) {
          logger.warn("Server Gemini non-stream fallback failed", {
            reason: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
          });
        }
      }
    }

    if (lastErr) {
      throw new BadRequestError(getBrowserBridgeFailureMessage(lastErr));
    }
  }

  if (!fullAnswer) {
    res.status(500).json({ error: "No response received." });
    return;
  }

  const cleanFinalAnswer = sanitizeAssistantIdentityText(fullAnswer);

  await appendChatMessageRepo({
    userId: req.user!.userId,
    chatId: activeChatId,
    role: "assistant",
    text: cleanFinalAnswer,
    provider: "Quick Round AI"
  }).catch(() => {});

  res.json({ answer: cleanFinalAnswer, provider: "Quick Round AI", chatId: activeChatId });
}
