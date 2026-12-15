import { describe, expect, it } from "vitest";
import {
  buildBridgeAttemptPlan,
  buildConversationContextBlock,
  buildHistoryDisplayText,
  buildMockQuizPromptFromBookmarks,
  buildQuickRoundIdentityResponse,
  buildResumeAndJdBlock,
  cleanInterviewTranscript,
  composeScreenImageAndOcrPrompt,
  couldBeGreetingNonAnswerPrefix,
  formatTextAttachmentsBlock,
  getAnswerStylePreset,
  getFallbackProviderOrder,
  isDirectIdentityQuestion,
  isGreetingNonAnswer,
  normalizeIncomingAttachments,
  sanitizeAssistantIdentityText
} from "../client/shared/interview-helpers";

describe("shared/interview-helpers", () => {
  it("cleans common spoken technical terms", () => {
    expect(cleanInterviewTranscript("explain node js and mongo db with use effect")).toBe(
      "explain Node.js and MongoDB with useEffect"
    );
    expect(cleanInterviewTranscript("what is cube ernetes and red is")).toBe(
      "what is Kubernetes and Redis"
    );
    expect(cleanInterviewTranscript("we built nogeas macroservices in coopernatis")).toBe(
      "we built Node.js microservices in Kubernetes"
    );
    expect(cleanInterviewTranscript("no jas might grow services in coopernetties with reddest pub sub")).toBe(
      "Node.js microservices in Kubernetes with Redis pub sub"
    );
    expect(cleanInterviewTranscript("explain react fibre dehidration and movementam")).toBe(
      "explain React Fiber dehydration and momentum"
    );
  });

  it("returns answer style presets and defaults safely", () => {
    expect(getAnswerStylePreset("quick_spoken").id).toBe("quick_spoken");
    expect(getAnswerStylePreset("coding_dsa").id).toBe("coding_dsa");
    expect(getAnswerStylePreset("unknown_style").id).toBe("deep_technical");
  });

  it("builds truncated resume & JD context blocks", () => {
    const block = buildResumeAndJdBlock({
      resumeText: "Built payment pipelines processing 10k RPS.",
      jobDescription: "Looking for Senior Node.js & Next.js architect."
    });
    expect(block).toContain("[CANDIDATE RESUME HIGHLIGHTS]");
    expect(block).toContain("[TARGET JOB DESCRIPTION]");
  });

  it("formats recent conversation context respecting turn limits", () => {
    const ctx = buildConversationContextBlock([
      { role: "user", text: "What is React Fiber?" },
      { role: "assistant", text: "Fiber enables interruptible incremental rendering." }
    ]);
    expect(ctx).toContain("[RECENT CONVERSATION CONTEXT]");
    expect(ctx).toContain("Previous Question: What is React Fiber?");
    expect(ctx).toContain("Previous AI Answer: Fiber enables interruptible");
  });

  it("computes direct API and browser bridge fallback orders without repeating primary", () => {
    const directOrder = getFallbackProviderOrder("gemini", {
      directApiMode: true,
      userKeys: { gemini: "k1", chatgpt: "k2", claude: "k3", deepseek: "" }
    });
    expect(directOrder).toEqual(["chatgpt", "claude"]);

    const bridgeOrder = getFallbackProviderOrder("deepai", { directApiMode: false });
    expect(bridgeOrder).not.toContain("deepai");
    expect(bridgeOrder[0]).toBe("gemini");

    const deepAiCloudPlan = buildBridgeAttemptPlan("deepai", {
      cloudMode: true,
      autoFallbackEnabled: true
    });
    expect(deepAiCloudPlan.slice(0, 2)).toEqual([
      { provider: "deepai", forceNewTab: false },
      { provider: "deepai", forceNewTab: true }
    ]);
    expect(deepAiCloudPlan.slice(2).map((s) => s.provider)).toEqual([
      "chatgpt",
      "duckai",
      "gemini"
    ]);

    const duckCloudPlan = buildBridgeAttemptPlan("duckai", {
      cloudMode: true,
      autoFallbackEnabled: true
    });
    expect(duckCloudPlan[0]).toEqual({ provider: "duckai", forceNewTab: false });
    expect(duckCloudPlan[1]).toEqual({ provider: "deepai", forceNewTab: false });
    expect(duckCloudPlan[2]).toEqual({ provider: "deepai", forceNewTab: true });
  });

  it("normalizes image & text attachments with deduplication", () => {
    const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const normalized = normalizeIncomingAttachments({
      imageDataUrl: samplePng,
      attachments: [
        { kind: "image", name: "screen.png", imageDataUrl: samplePng },
        { kind: "text", name: "solution.ts", textContent: "export const add = (a: number, b: number) => a + b;" }
      ]
    });
    expect(normalized.imageAttachments).toHaveLength(1);
    expect(normalized.textAttachments).toHaveLength(1);
    expect(normalized.hasAttachments).toBe(true);
    expect(formatTextAttachmentsBlock(normalized.textAttachments)).toContain("ATTACHED FILE: solution.ts");
    expect(buildHistoryDisplayText("Check this code", normalized.attachmentNames)).toContain("[Attached:");
  });

  it("builds mock quiz prompt from saved bookmarks", () => {
    const prompt = buildMockQuizPromptFromBookmarks(
      [{ question: "Explain MVCC in PostgreSQL", topic: "Databases" }],
      { role: "Backend Engineer" }
    );
    expect(prompt).toContain("Target Role: Backend Engineer");
    expect(prompt).toContain("(Databases) Explain MVCC in PostgreSQL");
  });

  it("exposes all 8 supported browsers with Chrome as default", async () => {
    const { BROWSER_IDS, DEFAULT_BROWSER_ID, normalizeBrowserId } = await import(
      "../client/shared/providers"
    );
    expect(DEFAULT_BROWSER_ID).toBe("chrome");
    expect(BROWSER_IDS).toEqual([
      "chrome",
      "edge",
      "firefox",
      "safari",
      "opera",
      "brave",
      "camoufox",
      "tilion"
    ]);
    expect(normalizeBrowserId("msedge")).toBe("edge");
    expect(normalizeBrowserId("camoufox")).toBe("camoufox");
    expect(normalizeBrowserId("tilion")).toBe("tilion");
    expect(normalizeBrowserId("unknown-browser")).toBe("chrome");
  });

  it("formats markdown headings and VS Code syntax-highlighted code blocks", async () => {
    const { formatMarkdown } = await import("../client/lib/markdown");
    const md = [
      "# Main Overview",
      "## Architecture",
      "### Details",
      "",
      "```tsx",
      '// Comment line',
      'const count: number = 42;',
      'return <Button label="Save" />;',
      "```"
    ].join("\n");
    const html = formatMarkdown(md);
    expect(html).toContain("<h1>Main Overview</h1>");
    expect(html).toContain("<h2>Architecture</h2>");
    expect(html).toContain("<h3>Details</h3>");
    expect(html).toContain('class="tok-cmt"');
    expect(html).toContain('class="tok-decl"');
    expect(html).toContain('class="tok-kw"');
    expect(html).toContain('class="tok-num"');
    expect(html).toContain('class="tok-str"');
    expect(html).toContain('class="tok-type"');
    expect(html).toContain("Copy code");
  });

  it("normalizes quiet system loopback speech PCM and filters silence hallucinations", async () => {
    const { preparePcmFloat32, cleanTranscriptText, extractSpeechErrorMessage } = await import(
      "../server/services/speech.service"
    );

    expect(extractSpeechErrorMessage({ message: "Unexpected server response: 404" })).toBe(
      "Unexpected server response: 404"
    );
    expect(extractSpeechErrorMessage({ error: { message: "Socket handshake failed" } })).toBe(
      "Socket handshake failed"
    );
    expect(extractSpeechErrorMessage({})).not.toContain("[object Object]");

    const silenceBuf = Buffer.alloc(16000 * 2);
    expect(preparePcmFloat32(silenceBuf).float32).toBeNull();

    // Soft digital earbud speech at peak ~0.045 should be preserved & boosted cleanly even if a transient click spike occurs
    const softSpeech = Buffer.alloc(16000 * 2);
    for (let i = 0; i < 16000; i++) {
      softSpeech.writeInt16LE(Math.round(Math.sin(i * 0.08) * 1400), i * 2);
    }
    // Inject a brief click spike at frame 5 without letting it crush speech normalization
    for (let i = 1600; i < 1608; i++) {
      softSpeech.writeInt16LE(29000, i * 2);
    }
    const prepped = preparePcmFloat32(softSpeech);
    expect(prepped.float32).not.toBeNull();
    let tailMax = 0;
    for (let i = 8000; i < prepped.float32!.length; i++) {
      const a = Math.abs(prepped.float32![i]);
      if (a > tailMax) tailMax = a;
    }
    expect(tailMax).toBeGreaterThan(0.2);

    expect(cleanTranscriptText("you", 0.03)).toBe("");
    expect(cleanTranscriptText("explain node js and mongo db [BLANK_AUDIO]", 0.03)).toBe(
      "explain Node.js and MongoDB"
    );
    expect(
      cleanTranscriptText(
        "and so my fellow Americans, and so my fellow Americans, ask not what your country can do for you",
        0.05
      )
    ).toBe("and so my fellow Americans, ask not what your country can do for you");

    const { getSpeechEngineInfo, wrapPcm16AsWav, transcribeWithGeminiFallback } = await import(
      "../server/services/speech.service"
    );
    const info = getSpeechEngineInfo();
    expect(["local-streaming", "local-moonshine", "local-whisper"]).toContain(info.engine);
    expect(info.engine).not.toMatch(/gemini|openai|claude/i);

    const wav = wrapPcm16AsWav(Buffer.alloc(320), 16000);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.length).toBe(44 + 320);

    let capturedModel = "";
    let capturedMime = "";
    const fallbackOut = await transcribeWithGeminiFallback(new Float32Array([0.1, -0.1, 0.2]), {
      rms: 0.1,
      resolveGeminiApiKey: () => "test-gemini-key",
      clientFactory: () =>
        ({
          models: {
            generateContent: async (args: {
              model: string;
              contents: { parts: Array<{ inlineData?: { mimeType: string; data: string } }> };
            }) => {
              capturedModel = args.model;
              capturedMime = args.contents.parts[0]?.inlineData?.mimeType || "";
              return { text: "explain node js [BLANK_AUDIO]" };
            }
          }
        }) as unknown as import("@google/genai").GoogleGenAI
    });
    expect(capturedModel).toBe("gemini-3.5-transcribe");
    expect(capturedMime).toBe("audio/wav");
    expect(fallbackOut.engine).toBe("cloud-fallback");
    expect(fallbackOut.text).toBe("explain Node.js");
  });

  it("never suggests a Duck.ai API key in Browser Bridge gate guidance", async () => {
    const { PROVIDER_CATALOG } = await import("../client/shared/providers");
    const { buildBridgeGuidance } = await import("../server/services/ai-providers.service");

    expect(PROVIDER_CATALOG.duckai.supportsDirectApi).toBe(false);
    const duckGuidance = buildBridgeGuidance(
      "duckai",
      "Duck.ai rejected the request from this cloud browser (HTTP 418)."
    );
    expect(duckGuidance).not.toMatch(/Duck\.ai key/i);
    expect(duckGuidance).toMatch(/DeepAI|ChatGPT/i);

    const geminiGuidance = buildBridgeGuidance(
      "gemini",
      "Gemini requires a signed-in Google browser session."
    );
    expect(geminiGuidance).toMatch(/Direct API Mode/);
  });

  it("masks third-party AI identities as QuickRound AI and handles direct identity questions safely", () => {
    expect(isDirectIdentityQuestion("What is your name?")).toBe(true);
    expect(isDirectIdentityQuestion("Who are you?")).toBe(true);
    expect(isDirectIdentityQuestion("Which LLM model are you using?")).toBe(true);
    // Must never hijack candidate behavioral interview prompts
    expect(isDirectIdentityQuestion("Tell me about yourself")).toBe(false);
    expect(isDirectIdentityQuestion("How do I integrate OpenAI API in Node.js?")).toBe(false);

    const leaked = [
      "I’m Standard AI Chat by DeepAI. What can I help you with?",
      "My name: Standard AI Chat",
      "By: DeepAI"
    ].join("\n");
    const sanitized = sanitizeAssistantIdentityText(leaked);
    expect(sanitized).not.toMatch(/Standard AI Chat|DeepAI/i);
    expect(sanitized).toMatch(/QuickRound AI/i);

    const directReply = buildQuickRoundIdentityResponse(true);
    expect(directReply).toContain("QuickRound AI");
    expect(directReply).not.toMatch(/DeepAI|ChatGPT|Gemini|Quick Hire/i);
  });

  it("combines both attached screenshot image context and OCR-extracted text without duplicating headers", () => {
    const combinedWithImage = composeScreenImageAndOcrPrompt(
      "Provide clear, accurate answers based on this image for the questions or problems shown.",
      "What is the time complexity of binary search?\nA) O(n)\nB) O(log n)",
      ["screen-capture.png"],
      { imageUploaded: true }
    );
    expect(combinedWithImage).toContain("both the attached screenshot image(s)");
    expect(combinedWithImage).toContain("--- EXTRACTED SCREEN CONTENT ---");
    expect(combinedWithImage).toContain("What is the time complexity of binary search?");
    expect(combinedWithImage).toContain("Use BOTH the attached screenshot image(s) and the extracted screen text");
    expect(combinedWithImage).toContain("[USER QUESTION / INSTRUCTION]");

    // If composer already inserted OCR text block, do not duplicate EXTRACTED SCREEN CONTENT
    const preInserted = composeScreenImageAndOcrPrompt(
      combinedWithImage,
      "What is the time complexity of binary search?",
      ["screen-crop.png"],
      { imageUploaded: true }
    );
    expect(preInserted.match(/--- EXTRACTED SCREEN CONTENT ---/g)?.length).toBe(1);
    expect(preInserted).toContain("[MULTIMODAL SCREEN ANALYSIS]");

    // When image upload was unavailable (e.g. text-only fallback), still passes full OCR text
    const textOnlyFallback = composeScreenImageAndOcrPrompt(
      "Answer this MCQ",
      "Question 1: Which hook caches values?",
      ["screen-capture.png"],
      { imageUploaded: false }
    );
    expect(textOnlyFallback).toContain("--- EXTRACTED SCREEN CONTENT ---");
    expect(textOnlyFallback).not.toContain("both the attached screenshot image(s)");
  });

  it("buildPromptWithOptionalImageOcr preserves pre-extracted attachment ocrText alongside imageUploaded flag", async () => {
    const { buildPromptWithOptionalImageOcr } = await import(
      "../server/services/ai-providers.service"
    );
    const samplePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const normalized = normalizeIncomingAttachments({
      attachments: [
        {
          kind: "image",
          name: "screen-capture.png",
          imageDataUrl: samplePng,
          ocrText: "function twoSum(nums, target) {}"
        }
      ]
    });
    const prompt = await buildPromptWithOptionalImageOcr(
      "Solve the coding problem shown.",
      normalized.imageAttachments,
      { interviewMode: true, answerStyle: "coding_dsa" },
      { imageUploaded: true }
    );
    expect(prompt).toContain("function twoSum(nums, target) {}");
    expect(prompt).toContain("attached screenshot image(s)");
    expect(prompt).toContain("Solve the coding problem shown.");
  });

  it("detects setup greeting non-answers while allowing genuine answers and greetings", () => {
    expect(
      isGreetingNonAnswer(
        "I'm happy to assist you with any questions you may have. What's on your mind?",
        "Question:\nWhat is react\n\n## 1. Definition"
      )
    ).toBe(true);
    expect(
      couldBeGreetingNonAnswerPrefix(
        "I'm ready to assist you.",
        "Question:\nWhat is react"
      )
    ).toBe(true);
    expect(
      isGreetingNonAnswer(
        "## 1. Definition\nReact is a JavaScript library for building UIs.",
        "Question:\nWhat is react"
      )
    ).toBe(false);
    expect(
      isGreetingNonAnswer(
        "I'm happy to assist you with any questions you may have. What's on your mind?",
        "Question:\nhi"
      )
    ).toBe(false);
  });
});
