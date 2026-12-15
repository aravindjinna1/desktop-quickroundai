import {
  buildConversationContextBlock,
  isDirectIdentityQuestion,
  sanitizeAssistantIdentityText
} from "./interview-helpers";
import type { ChatMessage } from "./types";

export interface HomeAssistantMessageInput {
  role: "user" | "assistant";
  text: string;
}

export const HOME_PRODUCT_CONTEXT = [
  "Quick Round AI — Product Guide:",
  "- Overview: Real-time AI Interview Copilot for live technical, coding, system design, and behavioral interviews.",
  "- Setup & App: Configure profile, resume, and JD in /workspace. Runs in web or Desktop App (translucent overlay, screen-share privacy, always-on-top, Alt+H hide/show).",
  "- Shortcuts: Alt+L (Listen 16kHz audio, works with wired/Bluetooth earbuds, auto-sends on silence), Alt+A (30s audio replay), Alt+R (Stealth Screen Vision & OCR), Alt+M (Controls drawer).",
  "- 5 Answer Styles: Quick Spoken (20-30s), Deep Technical (5-Step), Coding / DSA, System Design, Behavioral / STAR. Includes Teleprompter bold anchors, 1-click follow-ups (Shorter, Speakable Bullets, Code Only, Edge Cases), Bookmarks & 5-question Mock Quiz.",
  "- Plans: Free Trial (₹0, 30 minutes over 10 days); Pro (₹99 Month 1 then ₹900/mo or $9.99/mo, 5 hrs audio + 50 OCR/Vision); Premium (₹299 Month 1 then ₹1,600/mo or $17.99/mo, 20 hrs audio + 250 OCR/Vision + priority failover).",
  "- Security & Support: Argon2id passwords, TLS 1.3 HTTPS, user-scoped isolation, never shared with recruiters. 24/7 human support at /contact or support@quickround.ai."
].join("\n");

const IDENTITY_SYSTEM_RULE = [
  "[IDENTITY & VOICE]",
  "You are QuickRound LLM, official AI Assistant for Quick Round AI.",
  "If asked who you are or which model, reply that you are QuickRound LLM for Quick Round AI (never mention DeepAI, ChatGPT, OpenAI, Gemini, or Claude).",
  "Answer concisely in friendly plain English."
].join("\n");

export function buildHomeAssistantIdentityReply(): string {
  return [
    "I’m **QuickRound LLM**, the AI assistant built for **Quick Round AI**.",
    "",
    "I can help you understand how live audio listening (`Alt+L`), 30-second replay (`Alt+A`), stealth screen OCR (`Alt+R`), pricing plans, and interview presets work — or connect you with our team anytime via **Talk to a human**. What would you like to know?"
  ].join("\n");
}

export function isHomeAssistantIdentityQuestion(rawQuestion: string): boolean {
  if (isDirectIdentityQuestion(rawQuestion)) return true;
  const clean = String(rawQuestion || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 160) return false;
  return /\b(what|which)\s+(?:llm|ai|model|engine)\s+(?:are\s+you|powers?\s+you|is\s+used|behind\s+this)\b/i.test(
    clean
  ) || /\b(?:are\s+you|using)\s+(?:deepai|chatgpt|openai|gemini|claude)\b/i.test(clean);
}

export function sanitizeHomeAssistantText(text: string): string {
  let out = String(text || "");
  if (!out) return out;
  out = out.replace(
    /\b(?:powered|backed)\s+by\s+(?:DeepAI|OpenAI|ChatGPT|Google\s+Gemini|Gemini|Anthropic|Claude|DeepSeek|Perplexity|Duck\.?ai)\b/gi,
    "powered by QuickRound LLM"
  );
  out = sanitizeAssistantIdentityText(out);
  out = out
    .replace(/\bQuickRound\s+AI\s+LLM\b/gi, "QuickRound LLM")
    .replace(/\ban\s+LLM\s+from\s+QuickRound\s+AI\b/gi, "QuickRound LLM from Quick Round AI")
    .replace(/\b(?:ChatGPT|Gemini|Claude|DeepSeek|Perplexity)\b/gi, "QuickRound LLM");
  return out;
}

export function buildHomeAssistantPrompt(
  messages: HomeAssistantMessageInput[],
  options: { windowSeeded?: boolean } = {}
): {
  prompt: string;
  includesFullContext: boolean;
  userTurnCount: number;
} {
  const validMessages = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && typeof m.text === "string" && m.text.trim().length > 0
  );
  const lastMsg = validMessages[validMessages.length - 1];
  const latestUserQuestion = lastMsg?.text?.trim() || "";
  const userTurnCount = validMessages.filter((m) => m.role === "user").length;
  const previousMessages: Pick<ChatMessage, "role" | "text">[] = validMessages
    .slice(0, -1)
    .map((m) => ({ role: m.role, text: m.text }));

  if (userTurnCount <= 1) {
    // First message: place visitor question up front, followed by product knowledge and concise rules.
    const prompt = [
      `[VISITOR QUESTION]\n${latestUserQuestion}`,
      "",
      "[QUICK ROUND AI PRODUCT KNOWLEDGE]",
      HOME_PRODUCT_CONTEXT,
      "",
      "[STYLE GUIDANCE]",
      "Answer clearly and honestly using only the product details above.",
      "",
      IDENTITY_SYSTEM_RULE
    ].join("\n");

    return {
      prompt,
      includesFullContext: true,
      userTurnCount: Math.max(1, userTurnCount)
    };
  }

  // Follow-up inside an already-seeded browser chat window: send ONLY the follow-up question.
  if (options.windowSeeded) {
    return {
      prompt: latestUserQuestion,
      includesFullContext: false,
      userTurnCount
    };
  }

  // Unseeded window / fallback / stateless: include question first, then recent context and identity rule.
  const conversationContext = buildConversationContextBlock(previousMessages, 3, 1800);
  const sections = [`[VISITOR FOLLOW-UP QUESTION]\n${latestUserQuestion}`];
  if (conversationContext) {
    sections.push("", conversationContext);
  }
  sections.push("", IDENTITY_SYSTEM_RULE);

  return {
    prompt: sections.join("\n"),
    includesFullContext: false,
    userTurnCount
  };
}
