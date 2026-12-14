import assert from "node:assert/strict";
import test from "node:test";
import {
  StreamingBoxDownsampler,
  advanceWordReveal,
  assembleLiveTranscriptSegments,
  composeLiveComposerText,
  deduplicateRepeatedPhrases,
  formatLiveStreamingDraft,
  mergeTranscriptOverlap,
  resolveStreamInterimText
} from "./listen-transcript";

test("deduplicateRepeatedPhrases collapses accidental decoder loops without breaking normal words", () => {
  assert.equal(
    deduplicateRepeatedPhrases(
      "And so my fellow Americans, and so my fellow Americans, and so my fellow Americans,"
    ),
    "And so my fellow Americans,"
  );
  assert.equal(
    deduplicateRepeatedPhrases("Explain React fiber and React fiber scheduling"),
    "Explain React fiber and React fiber scheduling"
  );
  assert.equal(
    deduplicateRepeatedPhrases("What is event loop event loop in Node.js"),
    "What is event loop in Node.js"
  );
  assert.equal(
    deduplicateRepeatedPhrases("And so my fell fell my fellow fellow Americans"),
    "And so my fell my fellow Americans"
  );
  assert.equal(
    deduplicateRepeatedPhrases("If they had had more time"),
    "If they had had more time"
  );
});

test("assembleLiveTranscriptSegments upgrades earlier seq slots in place cleanly without duplication", () => {
  const withRolling = assembleLiveTranscriptSegments("Question:", [
    { seq: 0, text: "And saw my fellow americans", finalized: false },
    { seq: 1, text: "fellow americans ask not what your", finalized: false }
  ]);
  assert.equal(withRolling, "Question: And saw my fellow americans ask not what your");

  const afterFinalZero = assembleLiveTranscriptSegments("Question:", [
    { seq: 0, text: "And so my fellow Americans, ask not", finalized: true },
    { seq: 1, text: "ask not what your country can do", finalized: false }
  ]);
  assert.equal(afterFinalZero, "Question: And so my fellow Americans, ask not what your country can do");
});

test("formatLiveStreamingDraft turns ALL-CAPS streaming output into natural sentence-case + tech terms", () => {
  assert.equal(
    formatLiveStreamingDraft("EXPLAIN NODE JS AND MONGO DB WITH USE EFFECT"),
    "Explain Node.js and MongoDB with useEffect"
  );
  assert.equal(
    formatLiveStreamingDraft("AND I THINK WE USE REACT JS"),
    "And I think we use React.js"
  );
  assert.equal(
    formatLiveStreamingDraft("AND WE ALSO USE REDIS", { capitalizeStart: false }),
    "and we also use Redis"
  );
});

test("mergeTranscriptOverlap deduplicates overlapping boundary words cleanly", () => {
  assert.equal(
    mergeTranscriptOverlap("Explain how the Node.js event", "event loop handles microtasks"),
    "Explain how the Node.js event loop handles microtasks"
  );

  assert.equal(
    mergeTranscriptOverlap("What is a closure,", "Closure in JavaScript lets functions"),
    "What is a Closure in JavaScript lets functions"
  );

  assert.equal(
    mergeTranscriptOverlap(
      "Tell me about Kubernetes pods and services.",
      "pods and services"
    ),
    "Tell me about Kubernetes pods and services."
  );

  assert.equal(
    mergeTranscriptOverlap("First sentence.", "Second sentence starts here."),
    "First sentence. Second sentence starts here."
  );

  assert.equal(
    mergeTranscriptOverlap("And so my fellow Americans,", "mericans ask not"),
    "And so my fellow Americans, ask not"
  );
  assert.equal(
    mergeTranscriptOverlap("And so my fellow Americ", "Americans, ask not"),
    "And so my fellow Americans, ask not"
  );
});

test("composeLiveComposerText joins committed prefix with live streaming words cleanly", () => {
  assert.equal(composeLiveComposerText("", "what is react fiber"), "what is react fiber");
  assert.equal(
    composeLiveComposerText("Question:", "explain node js"),
    "Question: explain Node.js"
  );
  assert.equal(
    composeLiveComposerText("Explain the event", "event loop phases"),
    "Explain the event loop phases"
  );
});

test("resolveStreamInterimText preserves longer draft during partial stream re-decodes and allows completed updates", () => {
  assert.equal(
    resolveStreamInterimText("And so my fellow Americans", "And", true),
    "And so my fellow Americans"
  );
  assert.equal(
    resolveStreamInterimText("And so my fellow Americans", "And so my fellow", true),
    "And so my fellow Americans"
  );
  assert.equal(
    resolveStreamInterimText("And so my fellow Americans", "And so my fellow Americans ask", true),
    "And so my fellow Americans ask"
  );
  assert.equal(
    resolveStreamInterimText("And so my fellow Americans", "And so", false),
    "And so"
  );
});

test("advanceWordReveal steps forward one word at a time and handles live word corrections", () => {
  let shown = "";
  const target = "Explain how closures work in JavaScript";
  const steps: string[] = [];
  while (shown !== target) {
    shown = advanceWordReveal(shown, target);
    steps.push(shown);
  }
  assert.deepEqual(steps, [
    "Explain",
    "Explain how",
    "Explain how closures",
    "Explain how closures work",
    "Explain how closures work in",
    "Explain how closures work in JavaScript"
  ]);

  assert.equal(
    advanceWordReveal("Explain how no js", "Explain how Node.js event"),
    "Explain how Node.js"
  );
});

test("StreamingBoxDownsampler preserves DC amplitude and averages 48kHz to 16kHz cleanly across blocks", () => {
  const ds = new StreamingBoxDownsampler(48000, 16000);
  const block1 = new Float32Array([0.3, 0.6, 0.9, 0.2]);
  const block2 = new Float32Array([0.4, 0.6, 0.1, 0.2, 0.3]);
  const out = [...ds.pushSamples(block1), ...ds.pushSamples(block2)];
  assert.equal(out.length, 3);
  assert.ok(Math.abs(out[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(out[1] - 0.4) < 1e-6);
  assert.ok(Math.abs(out[2] - 0.2) < 1e-6);
});
