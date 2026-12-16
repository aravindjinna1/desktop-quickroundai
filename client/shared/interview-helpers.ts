import type {
  AnswerStyleId,
  AnswerStylePreset,
  ApiKeysMap,
  BookmarkItem,
  ChatMessage,
  InterviewProfile,
  ProviderId
} from "./types";

export const ANSWER_STYLES: Record<AnswerStyleId, AnswerStylePreset> = {
  quick_spoken: {
    id: "quick_spoken",
    label: "Quick Spoken (20-30s)",
    shortLabel: "Quick Spoken",
    description: "Short conversational summary + 3-4 speakable bullet points",
    instruction: [
      "Answer in natural, first-person spoken English (~20-30s):",
      "## Quick Summary",
      "1-2 crisp sentences directly answering the question.",
      "## Key Talking Points",
      "3-4 short bullets with **bold** anchor phrases for fast scanning."
    ].join("\n")
  },
  deep_technical: {
    id: "deep_technical",
    label: "Deep Technical (5-Step)",
    shortLabel: "Deep Technical",
    description: "Definition, Purpose, Working, MERN Example & Important Point",
    instruction: [
      "Answer in clear, natural interview English using Markdown (## headings, short bullets, **bold** key terms, fenced ```language code when helpful).",
      "For technical questions, use these 5 steps:",
      "## 1. Definition",
      "Simple, accurate explanation.",
      "## 2. Purpose",
      "Why it is used and what problem it solves.",
      "## 3. Working",
      "Step-by-step internal execution flow.",
      "## 4. Practical Example",
      "Real-world/MERN example with short code if helpful.",
      "## 5. Important Point",
      "Key trade-off, limitation, or best practice.",
      "For MCQs or non-technical HR questions, answer directly without forcing code."
    ].join("\n")
  },
  coding_dsa: {
    id: "coding_dsa",
    label: "Coding / DSA",
    shortLabel: "Coding / DSA",
    description: "Approach, Brute vs Optimal complexity, clean code & edge cases",
    instruction: [
      "Answer for a live coding interview:",
      "## 1. Approach",
      "Goal and constraints in 2 lines.",
      "## 2. Brute vs Optimal",
      "Brief naive idea, then optimal algorithm steps.",
      "## 3. Complexity",
      "State Time and Space complexity.",
      "## 4. Clean Code",
      "Bug-free, briefly commented code in a fenced block.",
      "## 5. Edge Cases",
      "List 3 key edge cases (empty, duplicates, bounds)."
    ].join("\n")
  },
  system_design: {
    id: "system_design",
    label: "System Design",
    shortLabel: "System Design",
    description: "Requirements, Architecture, Schema/APIs, Scaling & Trade-offs",
    instruction: [
      "Structure cleanly for a live system design interview:",
      "## 1. Requirements",
      "Core features, scale, and latency/consistency goals.",
      "## 2. High-Level Architecture",
      "Clients, gateway, services, queues, and storage flow.",
      "## 3. Data Model & APIs",
      "Key tables/collections, indexes, and core endpoints.",
      "## 4. Scaling & Caching",
      "Sharding, Redis caching, rate limits, and failover.",
      "## 5. Trade-Offs",
      "2-3 key architectural trade-offs and why."
    ].join("\n")
  },
  behavioral_star: {
    id: "behavioral_star",
    label: "Behavioral / STAR",
    shortLabel: "STAR Method",
    description: "Situation, Task, Action & Result grounded in your projects",
    instruction: [
      "Give a genuine first-person STAR answer for behavioral, project, or experience questions using my profile/resume (do not invent unrelated companies):",
      "## Situation",
      "Brief project, team, and problem context.",
      "## Task",
      "My specific goal or responsibility.",
      "## Action",
      "2-3 concrete technical or leadership actions I took.",
      "## Result & Reflection",
      "Measurable impact and what I learned."
    ].join("\n")
  }
};

export const DEFAULT_INTERVIEW_TEMPLATE = ANSWER_STYLES.deep_technical.instruction;
export const DEFAULT_SCREENSHOT_PROMPT =
  "Answer the questions or explain the content shown in this screen image.";
export const DEFAULT_ATTACHMENT_PROMPT =
  "Answer based on the attached image/file(s).";

export const DIRECT_VISION_PROVIDERS = new Set<string>(["gemini", "chatgpt", "claude"]);

export const ASSISTANT_IDENTITY_RULE =
  "[IDENTITY RULE]\n" +
  "Never volunteer your identity unless directly asked who you are or which model you are. " +
  "If asked, say you are QuickRound AI LLM, built for fast, accurate answers. " +
  "Never claim to be Standard AI Chat, DeepAI, ChatGPT, OpenAI, Gemini, Google, Claude, Anthropic, DeepSeek, Perplexity, or Duck.ai.";

export function isDefaultInterviewTemplate(value?: string | null): boolean {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed === DEFAULT_INTERVIEW_TEMPLATE.trim()) return true;
  // Treat legacy verbose Deep Technical default saved in older DB records as default too
  if (
    trimmed.includes("For technical or programming questions, strictly follow these 5 steps:") &&
    trimmed.includes("## 5. Important Point (What should we remember?)")
  ) {
    return true;
  }
  return false;
}

type TermReplacement = [RegExp, string | ((match: string) => string)];

const TECH_TERM_REPLACEMENTS: TermReplacement[] = [
  [/\b(?:no\s+js|no\.?\s*js|no\s+jason|no\s+jas|nogeas|nodjs|node\s+gs|node\s+js|node\s+dot\s+js)\b/gi, "Node.js"],
  [/\b(?:react\s+js|react\.js)\b/gi, "React.js"],
  [/\b(?:next\s+js|next\.js)\b/gi, "Next.js"],
  [/\b(?:express\s+js|express\.js)\b/gi, "Express.js"],
  [/\bvue\s+js\b/gi, "Vue.js"],
  [/\b(?:mongo\s+db|mongo\s+d\.?\s*b\.?)\b/gi, "MongoDB"],
  [/\b(?:mongos|mongoos)\b/gi, "Mongoose"],
  [/\b(?:post\s+gress(?:\s+sql)?|postgres\s+ql)\b/gi, "PostgreSQL"],
  [/\b(?:my\s+sql|my\s+sequel)\b/gi, "MySQL"],
  [/\btype\s+script\b/gi, "TypeScript"],
  [/\bjava\s+script\b/gi, "JavaScript"],
  [/\buse\s+effect\b/gi, "useEffect"],
  [/\buse\s+state\b/gi, "useState"],
  [/\buse\s+ref\b/gi, "useRef"],
  [/\buse\s+memo\b/gi, "useMemo"],
  [/\buse\s+callback\b/gi, "useCallback"],
  [/\buse\s+context\b/gi, "useContext"],
  [/\b(?:rest\s+api|rest\s+full)\b/gi, "REST API"],
  [/\bgraph\s+ql\b/gi, "GraphQL"],
  [/\bweb\s+sockets?\b/gi, (m: string) => (/s$/i.test(m) ? "WebSockets" : "WebSocket")],
  [/\bj\s*w\s*t\b/gi, "JWT"],
  [/\bo\s+auth\b/gi, "OAuth"],
  [/\bm\s+e\s+r\s+n\b/gi, "MERN"],
  [/\b(?:ci\s+cd|c\s+i\s+c\s+d)\b/gi, "CI/CD"],
  [/\b(?:red\s+is|redis|reddest(?=\s+(?:pub|cache|cluster|stream|queue)))\b/gi, "Redis"],
  [/\bcube\s+control\b/gi, "kubectl"],
  [/\b(?:kube\s+netes|cube\s+ernetes|coober\s+nettes|coopernatis|coopernetties|cooperneties|cubernities|cubanetes)\b/gi, "Kubernetes"],
  [/\bdocker\s+compose\b/gi, "Docker Compose"],
  [/\b(?:micro\s+services|macroservices|macro\s+services|might\s+grow\s+services)\b/gi, "microservices"],
  [/\b(?:micro\s+service|macroservice|might\s+grow\s+service)\b/gi, "microservice"],
  [/\breact\s+fibre\b/gi, "React Fiber"],
  [/\bfibre\s+architecture\b/gi, "Fiber Architecture"],
  [/\bdynamic\s+programing\b/gi, "dynamic programming"],
  [/\b(?:movementam|moment\s+am|momentam)\b/gi, "momentum"],
  [/\bdehidration\b/gi, "dehydration"],
  [/\breconcilation\b/gi, "reconciliation"],
  [/\bmemoisation\b/gi, "memoization"]
];

export function cleanInterviewTranscript(rawText: string): string {
  let text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  for (const [pattern, replacement] of TECH_TERM_REPLACEMENTS) {
    text = typeof replacement === "function"
      ? text.replace(pattern, replacement)
      : text.replace(pattern, replacement);
  }
  return text;
}

export function getAnswerStylePreset(styleId?: string | null): AnswerStylePreset {
  const key = String(styleId || "").trim().toLowerCase() as AnswerStyleId;
  return ANSWER_STYLES[key] || ANSWER_STYLES.deep_technical;
}

export function buildPersonalizedProfileBlock(profile: Partial<InterviewProfile> = {}): string {
  const parts: string[] = [];
  if (profile.role) parts.push(`- Role: ${profile.role}`);
  if (profile.experience) parts.push(`- Experience: ${profile.experience}`);
  if (profile.techStack) parts.push(`- Stack: ${profile.techStack}`);
  if (profile.companyName) parts.push(`- Company/Context: ${profile.companyName}`);
  if (profile.keyDetails) parts.push(`- Projects & Highlights:\n${profile.keyDetails}`);
  if (!parts.length) return "";
  return [
    "[CANDIDATE PROFILE — BACKGROUND CONTEXT ONLY]",
    "Use this only when answering self-introductions, behavioral questions, or project experience questions. Never force company/role intros into unrelated technical definitions or concept questions.",
    ...parts
  ].join("\n");
}

export function buildResumeAndJdBlock(profile: Partial<InterviewProfile> = {}): string {
  const resumeText = String(profile.resumeText || "").trim();
  const jobDescription = String(profile.jobDescription || "").trim();
  const blocks: string[] = [];
  if (resumeText) {
    const truncated = resumeText.length > 1800 ? `${resumeText.slice(0, 1800).trim()}...` : resumeText;
    blocks.push(`[CANDIDATE RESUME HIGHLIGHTS]\n${truncated}`);
  }
  if (jobDescription) {
    const truncated = jobDescription.length > 1200 ? `${jobDescription.slice(0, 1200).trim()}...` : jobDescription;
    blocks.push(`[TARGET JOB DESCRIPTION]\n${truncated}`);
  }
  return blocks.join("\n\n");
}

export function buildConversationContextBlock(
  messages: Pick<ChatMessage, "role" | "text">[] = [],
  maxTurns = 2,
  maxTotalChars = 1200
): string {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const sliceCount = Math.max(1, maxTurns) * 2;
  const recent = messages.slice(-sliceCount);
  const lines: string[] = [];
  let charBudget = maxTotalChars;

  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (!msg || !msg.text) continue;
    const roleLabel = msg.role === "assistant" ? "Previous AI Answer" : "Previous Question";
    let body = String(msg.text || "").replace(/\s+/g, " ").trim();
    if (body.length > 450) body = `${body.slice(0, 450).trim()}...`;
    const entry = `${roleLabel}: ${body}`;
    if (entry.length > charBudget && lines.length > 0) break;
    lines.unshift(entry);
    charBudget -= entry.length;
  }

  if (lines.length === 0) return "";
  return [
    "[RECENT CONVERSATION CONTEXT]",
    "If this is a follow-up, build directly on this exchange:",
    ...lines
  ].join("\n");
}

export function buildTeleprompterInstruction(enabled: boolean): string {
  if (!enabled) return "";
  return "[TELEPROMPTER MODE]\n**Bold** only 4-5 key anchor phrases per section for 2-second scanning while maintaining eye contact.";
}

export interface PromptSetupSnapshot {
  interviewMode: boolean;
  answerStyle: AnswerStyleId;
  customTemplate: string;
  teleprompterMode: boolean;
  profileSignature: string;
}

export function buildPromptSetupSnapshot(options: {
  interviewMode?: boolean;
  answerStyle?: string;
  customTemplate?: string;
  teleprompterMode?: boolean;
  profile?: Partial<InterviewProfile>;
} = {}): PromptSetupSnapshot {
  const interviewMode = options.interviewMode !== false;
  const preset = getAnswerStylePreset(options.answerStyle);
  const rawTpl = String(options.customTemplate || "").trim();
  const customTemplate =
    preset.id === "deep_technical" && !isDefaultInterviewTemplate(rawTpl) ? rawTpl : "";
  const p = options.profile || {};
  const profileSignature = JSON.stringify([
    String(p.role || "").trim(),
    String(p.experience || "").trim(),
    String(p.techStack || "").trim(),
    String(p.companyName || "").trim(),
    String(p.keyDetails || "").trim(),
    String(p.resumeText || "").trim(),
    String(p.jobDescription || "").trim()
  ]);

  return {
    interviewMode,
    answerStyle: preset.id,
    customTemplate,
    teleprompterMode: Boolean(options.teleprompterMode),
    profileSignature
  };
}

export interface BuildTurnPromptOptions {
  interviewMode?: boolean;
  contextWindowEnabled?: boolean;
  recentMessages?: Pick<ChatMessage, "role" | "text">[];
  profile?: Partial<InterviewProfile>;
  teleprompterMode?: boolean;
  answerStyle?: string;
  customTemplate?: string;
  /** True when the target AI chat window already received this chat's setup & prior turns */
  windowSeeded?: boolean;
  /** True when a non-casual interview-mode setup has already been sent to this window */
  previousInterviewSetupSeeded?: boolean;
  /** Setup snapshot previously sent to this live chat window (for mid-chat setting diffs) */
  previousSetup?: PromptSetupSnapshot | null;
  /** Optional screen OCR/MCQ enricher */
  screenEnricher?: (msg: string) => string;
}

const PURE_CASUAL_OR_ACK_RE =
  /^(?:hi+|hello+|hey+|helo+|hlo+|yo+|sup+|greetings|good\s+(?:morning|afternoon|evening|night)|how\s+(?:are\s+you|r\s+u|is\s+it\s+going|you\s+doing)|what(?:'s|’s)?\s+up|ok(?:ay)?|k|kk|thanks?(?:\s+you)?|ty|thx|thank\s+you(?:\s+(?:so\s+much|very\s+much))?|cool|great|nice|awesome|got\s+it|understood|makes\s+sense|yes|yeah|yep|no|nope|sure|alright|fine|test(?:ing)?|mic\s*(?:check|test)|hello\s+test(?:ing)?|are\s+you\s+(?:there|ready|working|alive)|can\s+you\s+hear\s+me)[\s!?.,~]*$/i;

const CONVERSATIONAL_META_CORRECTION_RE =
  /\b(?:i\s+(?:have\s+not|haven't|havent|did\s+not|didn't|didnt|never)\s+asked?\b|that(?:'s|’s|\s+is)\s+not\s+what\s+i\s+asked|not\s+what\s+i\s+(?:asked|meant)|wrong\s+answer|you\s+(?:didn't|did\s+not)\s+answer|why\s+(?:did|are)\s+you\s+(?:answering|talking\s+about|giving|saying)|stop\s+talking\s+about)\b/i;

const EXPLICIT_TOPIC_REQUEST_RE =
  /\b(?:what\s+(?:is|are)|explain|define|write|code|implement|solve|design|how\s+(?:does|do|to)|difference\s+between|compare|tell\s+me\s+about)\b/i;

export function isCasualOrConversationalMessage(questionText: string): boolean {
  const clean = String(questionText || "").replace(/\s+/g, " ").trim();
  if (!clean) return false;
  if (PURE_CASUAL_OR_ACK_RE.test(clean)) return true;
  if (
    clean.length <= 220 &&
    CONVERSATIONAL_META_CORRECTION_RE.test(clean) &&
    !EXPLICIT_TOPIC_REQUEST_RE.test(clean)
  ) {
    return true;
  }
  return false;
}

const BEHAVIORAL_PERSONAL_QUESTION_RE =
  /\b(?:tell\s+me\s+about\s+(?:yourself|your\s+(?:[\w-]+\s+){0,2}(?:background|experience|project|projects|work|role|team|career|journey)|a\s+(?:[\w-]+\s+){0,2}(?:time|situation|project|challenge|conflict|mistake|failure|migration|incident|outage|decision))|introduce\s+yourself|about\s+yourself|walk\s+me\s+through\s+(?:your|the)\s+(?:[\w-]+\s+){0,2}(?:resume|cv|background|experience|project)|describe\s+(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,2}(?:time|situation|project|challenge|conflict|scenario|experience)|give\s+(?:me\s+)?an?\s+example\s+of\s+(?:when|how|a\s+time)|how\s+(?:did|have)\s+you\s+(?:handle|handled|deal|dealt|solve|solved|resolve|resolved|manage|managed|lead|led|approach|approached|work|worked|implement|implemented|optimize|optimized|fix|fixed|debug|debugged|migrate|migrated)|what\s+did\s+you\s+do\s+when|have\s+you\s+ever|why\s+(?:should\s+we\s+hire|do\s+you\s+want|are\s+you\s+interested|are\s+you\s+leaving)|where\s+do\s+you\s+see\s+yourself|(?:greatest|biggest)\s+(?:strength|weakness|challenge|achievement|accomplishment|mistake|failure)|strengths?\s+and\s+weaknesses?|star\s+(?:response|answer|method|format|example|story)|(?:my|your|our)\s+(?:[\w-]+\s+){0,2}(?:project|projects|experience|role|team|work|contribution|achievement|achievements|background|career|responsibility|responsibilities))\b/i;

export function isBehavioralOrPersonalQuestion(questionText: string): boolean {
  const clean = String(questionText || "").replace(/\s+/g, " ").trim();
  if (!clean) return false;
  return BEHAVIORAL_PERSONAL_QUESTION_RE.test(clean);
}

export function didTurnApplyInterviewSetup(
  rawQuestion: string,
  options: Pick<BuildTurnPromptOptions, "interviewMode" | "screenEnricher"> = {}
): boolean {
  if (options.interviewMode === false) return false;
  const screenEnriched = options.screenEnricher
    ? options.screenEnricher(rawQuestion)
    : rawQuestion;
  const hasScreenGuidelines = screenEnriched.includes("[MULTIPLE-CHOICE & ACCURACY GUIDELINES]");
  if (hasScreenGuidelines) return true;
  return !isCasualOrConversationalMessage(rawQuestion);
}

export function buildTurnPrompt(
  rawQuestion: string,
  options: BuildTurnPromptOptions = {}
): string {
  const screenEnriched = options.screenEnricher
    ? options.screenEnricher(rawQuestion)
    : rawQuestion;
  const currentSetup = buildPromptSetupSnapshot(options);
  const profile = options.profile || {};
  const hasScreenGuidelines = screenEnriched.includes("[MULTIPLE-CHOICE & ACCURACY GUIDELINES]");
  const isCasual = !hasScreenGuidelines && isCasualOrConversationalMessage(rawQuestion);
  const isBehavioralQ = isBehavioralOrPersonalQuestion(rawQuestion);
  const adaptStarToTechnical =
    currentSetup.interviewMode &&
    currentSetup.answerStyle === "behavioral_star" &&
    !hasScreenGuidelines &&
    !isCasual &&
    !isBehavioralQ;

  const effectiveStyleId: AnswerStyleId = adaptStarToTechnical
    ? "deep_technical"
    : currentSetup.answerStyle;
  const stylePreset = getAnswerStylePreset(effectiveStyleId);
  const template =
    effectiveStyleId === "deep_technical"
      ? (!adaptStarToTechnical ? currentSetup.customTemplate : "") || DEFAULT_INTERVIEW_TEMPLATE
      : stylePreset.instruction;

  if (isCasual) {
    if (options.windowSeeded) {
      return [
        screenEnriched,
        "(Reply naturally and briefly in 1-2 sentences to this conversational message. Do NOT invent a technical topic or use a 5-step/STAR template.)"
      ].join("\n\n");
    }
    const casualContext =
      options.contextWindowEnabled !== false
        ? buildConversationContextBlock(options.recentMessages || [], 2, 1200)
        : "";
    return [
      screenEnriched,
      "(Reply naturally and briefly in 1-2 sentences to this conversational message. Do NOT invent any technical topic, definition, or numbered template.)",
      casualContext,
      ASSISTANT_IDENTITY_RULE
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // Live stateful AI window ALREADY has identity, profile, template, and prior turns in its thread.
  // Send ONLY the clean question (plus a compact delta if the user changed settings mid-chat).
  if (options.windowSeeded) {
    const prev = options.previousSetup;
    const deltas: string[] = [];

    if (!currentSetup.interviewMode) {
      if (prev && prev.interviewMode) {
        deltas.push("[MODE UPDATE: General Q&A mode — answer naturally without interview formatting.]");
      }
      return deltas.length ? [...deltas, screenEnriched].join("\n\n") : screenEnriched;
    }

    if ((prev && !prev.interviewMode) || options.previousInterviewSetupSeeded === false) {
      // Window was previously only in General mode or only saw casual greetings:
      // send the question FIRST, then initialize interview formatting + profile + identity once.
      const profileBlock = buildPersonalizedProfileBlock(profile);
      const resumeJdBlock = buildResumeAndJdBlock(profile);
      const teleprompterBlock = buildTeleprompterInstruction(currentSetup.teleprompterMode);
      const directTechNote =
        !hasScreenGuidelines && !isBehavioralQ
          ? "Answer the user's question directly. Do not open with a self-introduction, STAR story, or unrelated company/role narrative."
          : "";
      return [
        hasScreenGuidelines ? screenEnriched : `Question:\n${screenEnriched}`,
        options.previousInterviewSetupSeeded === false ? "" : "[INTERVIEW MODE ENABLED]",
        hasScreenGuidelines ? "" : template,
        directTechNote,
        profileBlock,
        resumeJdBlock,
        teleprompterBlock,
        options.previousInterviewSetupSeeded === false ? ASSISTANT_IDENTITY_RULE : ""
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    if (prev) {
      if (
        prev.answerStyle !== currentSetup.answerStyle ||
        prev.customTemplate !== currentSetup.customTemplate
      ) {
        if (!hasScreenGuidelines) {
          deltas.push(`[STYLE UPDATE — ${stylePreset.shortLabel}]\n${template}`);
        }
      } else if (adaptStarToTechnical) {
        deltas.push(
          "[ANSWER DIRECTLY — NON-STAR]\nIgnore STAR story format and personal/company intros for this question. If asking about a technical/coding concept, use the 5-step Deep Technical format (## 1. Definition, ## 2. Purpose, ## 3. Working, ## 4. Practical Example, ## 5. Important Point); otherwise answer clearly and concisely."
        );
      } else if (currentSetup.answerStyle === "behavioral_star" && isBehavioralQ && !hasScreenGuidelines) {
        const recentUserMsgs = (options.recentMessages || []).filter((m) => m.role === "user");
        const prevUser = recentUserMsgs[recentUserMsgs.length - 1];
        if (prevUser && !isBehavioralOrPersonalQuestion(prevUser.text)) {
          deltas.push(`[STYLE UPDATE — ${stylePreset.shortLabel}]\n${template}`);
        }
      }
      if (prev.teleprompterMode !== currentSetup.teleprompterMode) {
        deltas.push(
          currentSetup.teleprompterMode
            ? buildTeleprompterInstruction(true)
            : "[TELEPROMPTER MODE OFF]"
        );
      }
      if (prev.profileSignature !== currentSetup.profileSignature) {
        const updatedProfile = buildPersonalizedProfileBlock(profile);
        const updatedResumeJd = buildResumeAndJdBlock(profile);
        if (updatedProfile) deltas.push(updatedProfile);
        if (updatedResumeJd) deltas.push(updatedResumeJd);
      }
    }

    return deltas.length
      ? [hasScreenGuidelines ? screenEnriched : `Question:\n${screenEnriched}`, ...deltas].join("\n\n")
      : screenEnriched;
  }

  // First turn / new chat / unseeded window / stateless API: place the actual question FIRST
  // and keep formatting + identity rules after it so models answer directly on Turn 1
  // instead of replying with a setup acknowledgement ("I'm ready/happy to assist...").
  const contextBlock =
    options.contextWindowEnabled !== false
      ? buildConversationContextBlock(options.recentMessages || [], 2, 1200)
      : "";

  if (!currentSetup.interviewMode) {
    return [`Question:\n${screenEnriched}`, contextBlock, ASSISTANT_IDENTITY_RULE]
      .filter(Boolean)
      .join("\n\n");
  }

  const profileBlock = buildPersonalizedProfileBlock(profile);
  const resumeJdBlock = buildResumeAndJdBlock(profile);
  const teleprompterBlock = buildTeleprompterInstruction(currentSetup.teleprompterMode);
  const directTechNote =
    !hasScreenGuidelines && !isBehavioralQ
      ? "Answer the technical question directly. Do not open with a self-introduction, STAR story, or unrelated company/role narrative."
      : "";

  if (hasScreenGuidelines) {
    return [
      screenEnriched,
      profileBlock,
      resumeJdBlock,
      contextBlock,
      teleprompterBlock,
      ASSISTANT_IDENTITY_RULE
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return [
    `Question:\n${screenEnriched}`,
    template,
    directTechNote,
    profileBlock,
    resumeJdBlock,
    teleprompterBlock,
    contextBlock,
    ASSISTANT_IDENTITY_RULE
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function getFallbackProviderOrder(
  primaryProvider: string,
  options: { directApiMode?: boolean; userKeys?: Partial<ApiKeysMap> } = {}
): ProviderId[] {
  const primary = String(primaryProvider || "deepai").toLowerCase() as ProviderId;
  if (options.directApiMode) {
    const directOrder: ProviderId[] = ["gemini", "chatgpt", "claude", "deepseek", "perplexity", "deepai"];
    const keys = options.userKeys || {};
    return directOrder.filter((p) => p !== primary && Boolean(String(keys[p] || "").trim()));
  }
  const bridgeOrder: ProviderId[] = ["deepai", "gemini", "duckai", "chatgpt", "deepseek", "perplexity", "claude"];
  return bridgeOrder.filter((p) => p !== primary);
}

export interface BridgeAttemptStep {
  provider: ProviderId;
  forceNewTab: boolean;
}

/**
 * Builds the ordered Browser Bridge execution plan.
 * Always prioritizes DeepAI first — and if the active DeepAI tab fails,
 * opens a fresh second DeepAI tab BEFORE falling back to other providers.
 */
export function buildBridgeAttemptPlan(
  primaryProvider: ProviderId,
  options: { cloudMode?: boolean; autoFallbackEnabled?: boolean } = {}
): BridgeAttemptStep[] {
  const cloudMode = Boolean(options.cloudMode);
  const autoFallbackEnabled = options.autoFallbackEnabled !== false;

  if (primaryProvider === "deepai") {
    const fallbackProviders: ProviderId[] = cloudMode
      ? ["chatgpt", "duckai", "gemini"]
      : ["chatgpt", "gemini", "duckai"];
    return [
      { provider: "deepai", forceNewTab: false },
      { provider: "deepai", forceNewTab: true },
      ...fallbackProviders.map((provider) => ({ provider, forceNewTab: false }))
    ];
  }

  const steps: BridgeAttemptStep[] = [{ provider: primaryProvider, forceNewTab: false }];
  const shouldFallback = autoFallbackEnabled || (cloudMode && primaryProvider === "duckai");
  if (!shouldFallback) {
    return steps;
  }

  const rawFallbacks = getFallbackProviderOrder(primaryProvider, { directApiMode: false });
  const prioritized = cloudMode
    ? [
        ...rawFallbacks.filter((p) => p === "deepai" || p === "chatgpt" || p === "duckai"),
        ...rawFallbacks.filter((p) => p !== "deepai" && p !== "chatgpt" && p !== "duckai")
      ]
    : rawFallbacks;

  let addedFallbacks = 0;
  for (const fallback of prioritized) {
    if (addedFallbacks >= 3) break;
    steps.push({ provider: fallback, forceNewTab: false });
    if (fallback === "deepai") {
      steps.push({ provider: "deepai", forceNewTab: true });
    }
    addedFallbacks += 1;
  }

  return steps;
}

export function buildMockQuizPromptFromBookmarks(
  bookmarks: Pick<BookmarkItem, "question" | "topic">[] = [],
  profile: Partial<InterviewProfile> = {}
): string {
  const items = Array.isArray(bookmarks) ? bookmarks.slice(0, 6) : [];
  const topicLines = items.map((b, idx) => {
    const q = String(b.question || "").replace(/\s+/g, " ").trim().slice(0, 220);
    const topic = b.topic ? ` (${b.topic})` : "";
    return `${idx + 1}.${topic} ${q}`;
  });
  const roleNote = profile.role ? `Target Role: ${profile.role}. ` : "";
  return [
    `Create a focused mock interview quiz. ${roleNote}Saved tough questions:`,
    ...topicLines,
    "",
    "Generate 5 deeper follow-up questions testing edge cases, each with a brief **What interviewers look for** hint and a **Sample Strong Answer**."
  ].join("\n");
}

export interface ParsedImageDataUrl {
  mimeType: string;
  base64: string;
  dataUrl: string;
}

export function parseImageDataUrl(imageDataUrl: unknown): ParsedImageDataUrl | null {
  const raw = String(imageDataUrl || "").trim();
  const match = raw.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;
  const rawMime = match[1].toLowerCase();
  const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  return { mimeType, base64: match[2], dataUrl: `data:${mimeType};base64,${match[2]}` };
}

export interface NormalizedImageAttachment {
  name: string;
  mimeType: string;
  base64: string;
  dataUrl: string;
  ocrText: string;
  source: string;
}

export interface NormalizedTextAttachment {
  name: string;
  mimeType: string;
  textContent: string;
}

export interface NormalizedAttachmentsResult {
  imageAttachments: NormalizedImageAttachment[];
  textAttachments: NormalizedTextAttachment[];
  attachmentNames: string[];
  hasAttachments: boolean;
}

export function normalizeIncomingAttachments(body: {
  attachments?: unknown;
  imageDataUrl?: unknown;
} = {}): NormalizedAttachmentsResult {
  const rawList = Array.isArray(body.attachments) ? body.attachments : [];
  const imageAttachments: NormalizedImageAttachment[] = [];
  const textAttachments: NormalizedTextAttachment[] = [];
  const seenImages = new Set<string>();
  let remainingTextBudget = 12000;

  for (let i = 0; i < rawList.length && imageAttachments.length + textAttachments.length < 8; i++) {
    const item = rawList[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    const kind = String(item.kind || "").toLowerCase();
    const cleanName =
      String(item.name || `attachment-${i + 1}`)
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 120) || `attachment-${i + 1}`;

    if (kind === "image" || item.imageDataUrl) {
      if (imageAttachments.length >= 4) continue;
      const parsed = parseImageDataUrl(item.imageDataUrl || item.dataUrl || "");
      if (!parsed) continue;
      const dedupeKey = `${parsed.mimeType}:${parsed.base64.slice(0, 96)}:${parsed.base64.length}`;
      if (seenImages.has(dedupeKey)) continue;
      seenImages.add(dedupeKey);
      const ext = parsed.mimeType.split("/")[1] || "png";
      imageAttachments.push({
        name: /\.[a-z0-9]+$/i.test(cleanName) ? cleanName : `${cleanName}.${ext}`,
        mimeType: parsed.mimeType,
        base64: parsed.base64,
        dataUrl: parsed.dataUrl,
        ocrText: String(item.ocrText || "").trim().slice(0, 8000),
        source: String(item.source || "upload").trim()
      });
    } else if (kind === "text" || item.textContent !== undefined) {
      if (textAttachments.length >= 5 || remainingTextBudget <= 0) continue;
      const rawText = String(item.textContent || "").trim();
      if (!rawText) continue;
      const truncated =
        rawText.length > remainingTextBudget
          ? `${rawText.slice(0, remainingTextBudget)}\n...[truncated]`
          : rawText;
      remainingTextBudget -= Math.min(rawText.length, remainingTextBudget);
      textAttachments.push({
        name: cleanName,
        mimeType: String(item.mimeType || "text/plain").trim().slice(0, 80),
        textContent: truncated
      });
    }
  }

  if (body.imageDataUrl) {
    const parsed = parseImageDataUrl(body.imageDataUrl);
    if (parsed && imageAttachments.length < 4) {
      const dedupeKey = `${parsed.mimeType}:${parsed.base64.slice(0, 96)}:${parsed.base64.length}`;
      if (!seenImages.has(dedupeKey)) {
        seenImages.add(dedupeKey);
        const ext = parsed.mimeType.split("/")[1] || "png";
        imageAttachments.unshift({
          name: `screen-capture.${ext}`,
          mimeType: parsed.mimeType,
          base64: parsed.base64,
          dataUrl: parsed.dataUrl,
          ocrText: "",
          source: "screen"
        });
      }
    }
  }

  const attachmentNames = [
    ...imageAttachments.map((a) => a.name),
    ...textAttachments.map((a) => a.name)
  ];

  return {
    imageAttachments,
    textAttachments,
    attachmentNames,
    hasAttachments: attachmentNames.length > 0
  };
}

export function formatTextAttachmentsBlock(textAttachments: NormalizedTextAttachment[] = []): string {
  if (!Array.isArray(textAttachments) || textAttachments.length === 0) return "";
  const sections = textAttachments.map(
    (file) => `--- ATTACHED FILE: ${file.name} ---\n${file.textContent}\n--- END OF FILE ---`
  );
  return `[ATTACHED FILES]\n${sections.join("\n\n")}`;
}

export function buildHistoryDisplayText(rawQuestion: string, attachmentNames: string[] = []): string {
  const cleanQ = String(rawQuestion || "").trim();
  const names = Array.isArray(attachmentNames) ? attachmentNames.filter(Boolean) : [];
  if (!names.length) return cleanQ;
  const tag = `[Attached: ${names.join(", ")}]`;
  return cleanQ ? `${cleanQ}\n\n${tag}` : tag;
}

const IDENTITY_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bStandard\s+AI\s+Chat\s+by\s+DeepAI\b/gi, "QuickRound AI LLM"],
  [/\bStandard\s+AI\s+Chat\b/gi, "QuickRound AI LLM"],
  [
    /\b(?:I\s+am|I['’]m)\s+(?:an?\s+(?:AI|chatbot|assistant|large\s+language\s+model|LLM)(?:\s+(?:created|built|trained|developed|made|powered))?(?:\s+by)?\s+)?(?:DeepAI|ChatGPT|OpenAI|Google\s+Gemini|Gemini|Claude|Anthropic|DeepSeek|Duck\.?ai|Perplexity)(?:\s+(?:AI|LLM|chat|assistant))?/gi,
    "I’m an LLM from QuickRound AI"
  ],
  [
    /\b(?:created|built|trained|developed|made|powered)\s+by\s+(?:DeepAI|OpenAI|Anthropic|DuckDuckGo)\b/gi,
    "built by QuickRound AI"
  ],
  [/\b(My\s+name:\s*)(?:Standard\s+AI\s+Chat|DeepAI|ChatGPT|Gemini|Claude|DeepSeek|Duck\.?ai|Perplexity)\b/gi, "$1QuickRound AI LLM"],
  [/\b(By:\s*)(?:DeepAI|OpenAI|Google|Anthropic|DeepSeek|DuckDuckGo|Perplexity)\b/gi, "$1QuickRound AI"],
  [/\b(?:by|from)\s+DeepAI\b/gi, "by QuickRound AI"],
  [/\bDeepAI\b/gi, "QuickRound AI"],
  [/\bDuck\.ai\b/gi, "QuickRound AI"]
];

export function sanitizeAssistantIdentityText(text: string): string {
  let out = String(text || "");
  if (!out) return out;
  for (const [pattern, replacement] of IDENTITY_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const PURE_GREETING_QUESTION_RE =
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|yo|sup)[\s!?.]*$/i;

const NON_ANSWER_GREETING_PREFIX_RE =
  /^(?:sure[!.,\s]+|of\s+course[!.,\s]+|certainly[!.,\s]+)?(?:i['’]?m|i\s+am)\s+(?:happy|ready|glad|here)\s+to\s+(?:assist|help)/i;

const NON_ANSWER_GREETING_FULL_RE =
  /^(?:(?:sure|of\s+course|certainly)[!.,\s]+)?(?:(?:i['’]?m|i\s+am)\s+(?:happy|ready|glad|here)\s+to\s+(?:assist|help)|how\s+can\s+i\s+(?:help|assist)\s+you|what(?:'s|’s|\s+is)\s+on\s+your\s+mind|what\s+would\s+you\s+like\s+to\s+(?:talk\s+about|discuss|ask)|please\s+(?:go\s+ahead|share\s+your\s+question))/i;

function extractCoreQuestionForGreetingCheck(questionText: string): string {
  const raw = String(questionText || "").trim();
  const qMatch = raw.match(/(?:^|\n)(?:Question:|\[VISITOR QUESTION\]|\[VISITOR FOLLOW-UP QUESTION\])\s*\n([^\n]+)/i);
  if (qMatch?.[1]) return qMatch[1].trim();
  return raw.split(/\n\s*\n/)[0]?.trim() || raw;
}

export function couldBeGreetingNonAnswerPrefix(
  partialText: string,
  questionText: string
): boolean {
  const cleanQ = extractCoreQuestionForGreetingCheck(questionText);
  if (!cleanQ || PURE_GREETING_QUESTION_RE.test(cleanQ)) return false;
  const clean = String(partialText || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length >= 160 || /```|^#{1,3}\s/m.test(clean)) return false;
  return NON_ANSWER_GREETING_PREFIX_RE.test(clean) || /^how\s+can\s+i\s+(?:help|assist)/i.test(clean);
}

export function isGreetingNonAnswer(answerText: string, questionText: string): boolean {
  const cleanQ = extractCoreQuestionForGreetingCheck(questionText);
  if (!cleanQ || PURE_GREETING_QUESTION_RE.test(cleanQ)) return false;
  const cleanA = String(answerText || "").replace(/\s+/g, " ").trim();
  if (!cleanA || cleanA.length > 220 || /```|^#{1,3}\s/m.test(cleanA)) return false;
  return NON_ANSWER_GREETING_FULL_RE.test(cleanA);
}

export function isDirectIdentityQuestion(rawQuestion: string): boolean {
  const clean = String(rawQuestion || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || clean.length > 140) return false;

  // Never intercept candidate self-introduction prompts ("tell me about yourself")
  // or multi-part technical questions.
  if (
    /\b(code|implement|react|node|javascript|typescript|python|sql|redis|docker|kubernetes|system\s+design|algorithm|interview|error|bug)\b/i.test(
      clean
    )
  ) {
    return false;
  }

  return (
    /^(?:hi|hello|hey|please|tell me)?[\s,]*what(?:'s|’s|\s+is)\s+your\s+(?:name|model|identity)\b/i.test(clean) ||
    /^(?:hi|hello|hey|please)?[\s,]*who\s+(?:are\s+you|r\s+u|made\s+you|created\s+you|built\s+you|developed\s+you|trained\s+you|owns\s+you)\b/i.test(
      clean
    ) ||
    /^(?:hi|hello|hey)?[\s,]*(?:which|what)\s+(?:ai|llm|model|chatbot|assistant|engine)(?:\s+(?:model|engine))?\s+(?:are\s+you(?:\s+using)?|is\s+this|do\s+you\s+use|powers\s+this|powers\s+you)\b/i.test(
      clean
    ) ||
    /^(?:are\s+you|is\s+this)\s+(?:deepai|chatgpt|gpt|gemini|claude|deepseek|perplexity|duck\.?ai|standard\s+ai\s+chat)\b/i.test(
      clean
    ) ||
    /^(?:your\s+name\??)$/i.test(clean)
  );
}

export function buildQuickRoundIdentityResponse(interviewMode = true): string {
  if (!interviewMode) {
    return "I’m an LLM from QuickRound AI. I can answer your questions quickly and accurately—what can I help you with?";
  }
  return [
    "## Quick Summary",
    "I’m an LLM from **QuickRound AI**, built to answer your technical, coding, system design, and interview questions quickly and accurately. What can I help you with?",
    "",
    "## Key Highlights",
    "- **Built by:** QuickRound AI",
    "- **Designed for:** Fast, clear, high-accuracy answers across live technical & general questions",
    "- **Ready to help:** Ask anything, share screen context, or start live listening anytime"
  ].join("\n");
}

export function composeScreenImageAndOcrPrompt(
  basePromptWithFiles: string,
  extractedText: string,
  imageNames: string[] = [],
  options: { imageUploaded?: boolean } = {}
): string {
  const base = String(basePromptWithFiles || "").trim();
  const cleanOcr = String(extractedText || "").trim();
  const namesLabel = imageNames.filter(Boolean).join(", ") || "screen-capture.png";
  const imageUploaded = options.imageUploaded !== false;

  const alreadyHasScreenContext =
    base.includes("[SYSTEM INSTRUCTION FOR SCREEN CONTENT]") ||
    base.includes("--- EXTRACTED SCREEN CONTENT ---");

  if (alreadyHasScreenContext) {
    if (!imageUploaded) return base;
    if (base.includes("[MULTIMODAL SCREEN ANALYSIS]")) return base;
    return [
      base,
      "",
      "[MULTIMODAL SCREEN ANALYSIS]",
      `Full screenshot image(s) (${namesLabel}) are also attached. Cross-check both the image(s) and OCR text (diagrams, code indentation, symbols, options) for maximum accuracy.`
    ].join("\n");
  }

  if (cleanOcr) {
    const contextHeader = [
      "[SYSTEM INSTRUCTION FOR SCREEN CONTENT]",
      imageUploaded
        ? `Analyze both the attached screenshot image(s) (${namesLabel}) and the OCR screen text below.`
        : "Analyze the OCR content extracted from the user's current screen below.",
      "",
      "--- EXTRACTED SCREEN CONTENT ---",
      cleanOcr,
      "--- END OF SCREEN CONTENT ---",
      "",
      imageUploaded
        ? "Use BOTH the attached screenshot image(s) and the extracted screen text (verify diagrams, code formatting, formulas, and symbols). Answer questions/MCQs/coding tasks, or help with notes, code, or articles."
        : "Understand the structure and answer any question/MCQ/coding task, or summarize/help with code, notes, or articles."
    ].join("\n");

    return base ? `${contextHeader}\n\n[USER QUESTION / INSTRUCTION]\n${base}` : contextHeader;
  }

  if (imageUploaded) {
    const visualBlock = `[ATTACHED SCREENSHOT IMAGE(S): ${namesLabel}]\nExamine the attached image(s) carefully for visible questions, code, diagrams, or options and answer accurately.`;
    return base ? `${base}\n\n${visualBlock}` : visualBlock;
  }

  const fallbackNote = `[NOTE: Attached ${Math.max(1, imageNames.length)} image(s) (${namesLabel}) with little/no readable OCR text.]`;
  return base ? `${base}\n\n${fallbackNote}` : fallbackNote;
}


