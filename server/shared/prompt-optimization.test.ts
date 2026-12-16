import test from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_STYLES,
  ASSISTANT_IDENTITY_RULE,
  buildPromptSetupSnapshot,
  buildTurnPrompt,
  didTurnApplyInterviewSetup,
  isBehavioralOrPersonalQuestion,
  isCasualOrConversationalMessage,
  isDefaultInterviewTemplate
} from "./interview-helpers";
import { buildHomeAssistantPrompt } from "./assistant-knowledge";

const SAMPLE_PROFILE = {
  role: "SAP",
  experience: "3",
  companyName: "Deloitte",
  techStack: "SAP ABAP, SAP Fiori",
  keyDetails: "Led S/4HANA migration module"
};

test("first turn (unseeded chat) sends full simplified identity, template, and profile once for behavioral questions", () => {
  const prompt = buildTurnPrompt("Tell me about a challenging migration you led", {
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    teleprompterMode: true,
    windowSeeded: false
  });

  assert.ok(prompt.includes("[IDENTITY RULE]"));
  assert.ok(prompt.includes("## Situation"));
  assert.ok(prompt.includes("[CANDIDATE PROFILE"));
  assert.ok(prompt.includes("- Role: SAP"));
  assert.ok(prompt.includes("- Company/Context: Deloitte"));
  assert.ok(prompt.includes("[TELEPROMPTER MODE]"));
  assert.ok(prompt.includes("Question:\nTell me about a challenging migration you led"));
  assert.ok(!prompt.includes("[RECENT CONVERSATION CONTEXT]"));
});

test("technical definition questions adapt out of STAR storytelling even when behavioral_star and company profile are set", () => {
  assert.equal(isBehavioralOrPersonalQuestion("What is reactMemo"), false);
  assert.equal(isBehavioralOrPersonalQuestion("What is react js"), false);
  assert.equal(isBehavioralOrPersonalQuestion("What is data base"), false);
  assert.equal(isBehavioralOrPersonalQuestion("What is useEffect"), false);
  assert.equal(isBehavioralOrPersonalQuestion("Tell me about useEffect"), false);
  assert.equal(isBehavioralOrPersonalQuestion("Tell me about yourself"), true);
  assert.equal(isBehavioralOrPersonalQuestion("Describe a challenging project you worked on"), true);

  const unseededTech = buildTurnPrompt("What is reactMemo", {
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    windowSeeded: false
  });
  assert.ok(unseededTech.includes("## 1. Definition"));
  assert.ok(!unseededTech.includes("## Situation"));
  assert.ok(unseededTech.includes("Do not open with a self-introduction, STAR story"));

  const setup = buildPromptSetupSnapshot({
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    teleprompterMode: false
  });
  const seededTech = buildTurnPrompt("What is react js", {
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    windowSeeded: true,
    previousSetup: setup
  });
  assert.ok(seededTech.includes("[ANSWER DIRECTLY — NON-STAR]"));
  assert.ok(seededTech.includes("## 1. Definition"));
  assert.ok(!seededTech.includes("## Situation"));
});

test("casual greetings and conversational remarks skip 5-step templates and defer interview setup to the first real question", () => {
  assert.equal(isCasualOrConversationalMessage("hi"), true);
  assert.equal(isCasualOrConversationalMessage("hello"), true);
  assert.equal(isCasualOrConversationalMessage("thanks"), true);
  assert.equal(isCasualOrConversationalMessage("i have not asked you about the neural networ before na"), true);
  assert.equal(isCasualOrConversationalMessage("hi what is react"), false);
  assert.equal(isCasualOrConversationalMessage("What is useEffect"), false);
  assert.equal(
    isCasualOrConversationalMessage("Show only clean, production-ready code for your last answer with minimal comments."),
    false
  );

  // Turn 1: "hi" should NOT inject ## 1. Definition, STAR, or candidate profile
  const turn1 = buildTurnPrompt("hi", {
    interviewMode: true,
    answerStyle: "deep_technical",
    profile: SAMPLE_PROFILE,
    windowSeeded: false
  });
  assert.equal(didTurnApplyInterviewSetup("hi", { interviewMode: true }), false);
  assert.ok(turn1.startsWith("hi\n"));
  assert.ok(!turn1.includes("## 1. Definition"));
  assert.ok(!turn1.includes("Answer the technical question directly"));
  assert.ok(!turn1.includes("[CANDIDATE PROFILE"));

  // Turn 2: meta-correction after a bad reply should NOT inject [TECHNICAL QUESTION — ANSWER DIRECTLY]
  const setup = buildPromptSetupSnapshot({
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE
  });
  const turn2 = buildTurnPrompt("i have not asked you about the neural networ before na", {
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    windowSeeded: true,
    previousInterviewSetupSeeded: false,
    previousSetup: setup
  });
  assert.ok(!turn2.includes("## 1. Definition"));
  assert.ok(!turn2.includes("[TECHNICAL QUESTION"));
  assert.ok(!turn2.includes("[ANSWER DIRECTLY"));

  // Turn 3: first real technical question after casual turns STILL initializes the 5-step interview setup
  assert.equal(didTurnApplyInterviewSetup("What is useEffect", { interviewMode: true }), true);
  const turn3 = buildTurnPrompt("What is useEffect", {
    interviewMode: true,
    answerStyle: "deep_technical",
    profile: SAMPLE_PROFILE,
    windowSeeded: true,
    previousInterviewSetupSeeded: false,
    previousSetup: buildPromptSetupSnapshot({
      interviewMode: true,
      answerStyle: "deep_technical",
      profile: SAMPLE_PROFILE
    })
  });
  assert.ok(turn3.startsWith("Question:\nWhat is useEffect"));
  assert.ok(turn3.includes("## 1. Definition"));

  // Turn 4: once interviewSetupSeeded is true, follow-up sends ONLY the clean question
  const turn4 = buildTurnPrompt("What is reactMemo", {
    interviewMode: true,
    answerStyle: "deep_technical",
    profile: SAMPLE_PROFILE,
    windowSeeded: true,
    previousInterviewSetupSeeded: true,
    previousSetup: buildPromptSetupSnapshot({
      interviewMode: true,
      answerStyle: "deep_technical",
      profile: SAMPLE_PROFILE
    })
  });
  assert.equal(turn4, "What is reactMemo");
});

test("follow-up turn in seeded chat window sends ONLY the clean question without repeating setup or history", () => {
  const setup = buildPromptSetupSnapshot({
    interviewMode: true,
    answerStyle: "deep_technical",
    profile: SAMPLE_PROFILE,
    teleprompterMode: true
  });

  const prompt = buildTurnPrompt("What is dynamic tree?", {
    interviewMode: true,
    answerStyle: "deep_technical",
    profile: SAMPLE_PROFILE,
    teleprompterMode: true,
    recentMessages: [
      { role: "user", text: "What is React Fiber?" },
      { role: "assistant", text: "Fiber breaks rendering into incremental work units." }
    ],
    windowSeeded: true,
    previousSetup: setup
  });

  assert.equal(prompt, "What is dynamic tree?");
  assert.ok(!prompt.includes("[IDENTITY RULE]"));
  assert.ok(!prompt.includes("[CANDIDATE PROFILE"));
  assert.ok(!prompt.includes("[RECENT CONVERSATION CONTEXT]"));
  assert.ok(!prompt.includes("## Situation"));
});

test("seeded chat window sends only the compact delta when style, teleprompter, or profile changes mid-chat", () => {
  const prevSetup = buildPromptSetupSnapshot({
    interviewMode: true,
    answerStyle: "behavioral_star",
    profile: SAMPLE_PROFILE,
    teleprompterMode: false
  });

  const prompt = buildTurnPrompt("Implement LRU cache in TypeScript", {
    interviewMode: true,
    answerStyle: "coding_dsa",
    profile: SAMPLE_PROFILE,
    teleprompterMode: true,
    windowSeeded: true,
    previousSetup: prevSetup
  });

  assert.ok(prompt.includes("[STYLE UPDATE — Coding / DSA]"));
  assert.ok(prompt.includes("## 4. Clean Code"));
  assert.ok(prompt.includes("[TELEPROMPTER MODE]"));
  assert.ok(prompt.includes("Implement LRU cache in TypeScript"));
  assert.ok(!prompt.includes("[IDENTITY RULE]"));
  assert.ok(!prompt.includes("[CANDIDATE PROFILE"));
});

test("unseeded mid-chat fallback window includes setup and recent conversation context so new AI tab catches up", () => {
  const prompt = buildTurnPrompt("How do I optimize it further?", {
    interviewMode: true,
    answerStyle: "system_design",
    profile: SAMPLE_PROFILE,
    recentMessages: [
      { role: "user", text: "Design an API rate limiter" },
      { role: "assistant", text: "Use a Redis token bucket keyed by client ID." }
    ],
    windowSeeded: false,
    previousSetup: null
  });

  assert.ok(prompt.includes("[IDENTITY RULE]"));
  assert.ok(prompt.includes("## 1. Requirements"));
  assert.ok(prompt.includes("[RECENT CONVERSATION CONTEXT]"));
  assert.ok(prompt.includes("Design an API rate limiter"));
});

test("isDefaultInterviewTemplate recognizes both current and legacy verbose Deep Technical templates", () => {
  assert.equal(isDefaultInterviewTemplate(""), true);
  assert.equal(isDefaultInterviewTemplate(ANSWER_STYLES.deep_technical.instruction), true);
  const legacyDefault =
    "Answer clearly in natural, conversational, interview-ready English without heavy jargon.\nFor technical or programming questions, strictly follow these 5 steps:\n## 5. Important Point (What should we remember?)";
  assert.equal(isDefaultInterviewTemplate(legacyDefault), true);
  assert.equal(isDefaultInterviewTemplate("Always reply with exactly 2 bullet points."), false);
  assert.ok(ASSISTANT_IDENTITY_RULE.includes("QuickRound AI LLM"));
});

test("first turn places the actual question before template and identity rules", () => {
  const prompt = buildTurnPrompt("What is react", {
    interviewMode: true,
    answerStyle: "deep_technical",
    windowSeeded: false
  });
  const qIdx = prompt.indexOf("Question:\nWhat is react");
  const tplIdx = prompt.indexOf("## 1. Definition");
  const idIdx = prompt.indexOf("[IDENTITY RULE]");
  assert.ok(qIdx >= 0 && tplIdx > qIdx && idIdx > tplIdx);

  const generalPrompt = buildTurnPrompt("What is react", {
    interviewMode: false,
    windowSeeded: false
  });
  assert.ok(
    generalPrompt.indexOf("Question:\nWhat is react") < generalPrompt.indexOf("[IDENTITY RULE]")
  );
});

test("buildHomeAssistantPrompt omits repeated guide and history when browser window is already seeded", () => {
  const msgs = [
    { role: "user" as const, text: "How does Alt+L work?" },
    { role: "assistant" as const, text: "Alt+L captures 16kHz system loopback audio." },
    { role: "user" as const, text: "Does it work with earbuds?" }
  ];

  const unseeded = buildHomeAssistantPrompt(msgs, { windowSeeded: false });
  assert.ok(unseeded.prompt.includes("[RECENT CONVERSATION CONTEXT]"));
  assert.ok(
    unseeded.prompt.indexOf("[VISITOR FOLLOW-UP QUESTION]") <
      unseeded.prompt.indexOf("[IDENTITY & VOICE]")
  );

  const seeded = buildHomeAssistantPrompt(msgs, { windowSeeded: true });
  assert.equal(seeded.prompt, "Does it work with earbuds?");
  assert.equal(seeded.includesFullContext, false);
});
