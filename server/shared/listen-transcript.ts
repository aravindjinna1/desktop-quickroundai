import { cleanInterviewTranscript } from "./interview-helpers";

function normalizeWordToken(word: string): string {
  return String(word || "")
    .toLowerCase()
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "")
    .replace(/\.js$/i, "js");
}

function splitWords(text: string): string[] {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

const ALLOWED_DOUBLE_WORDS = new Set(["had", "that", "is", "do", "can", "was", "were", "so", "too"]);

/**
 * Collapses accidental decoder repetition loops (e.g.
 * "and so my fellow Americans, and so my fellow Americans, and so my fellow Americans"
 * or single-word stutters like "fell fell") down to a single clean occurrence.
 */
export function deduplicateRepeatedPhrases(rawText: string): string {
  let text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return "";

  const words = splitWords(text);
  if (words.length < 2) return text;

  const norm = words.map(normalizeWordToken);

  // Scan from longer n-grams down to 1-word consecutive accidental stutters
  for (let n = Math.min(12, Math.floor(words.length / 2)); n >= 1; n--) {
    let i = 0;
    const out: string[] = [];
    const outNorm: string[] = [];
    let changed = false;

    while (i < words.length) {
      out.push(words[i]);
      outNorm.push(norm[i]);
      i++;

      if (outNorm.length >= n && i + n <= words.length) {
        while (i + n <= words.length) {
          let matches = true;
          for (let j = 0; j < n; j++) {
            const prevTok = outNorm[outNorm.length - n + j];
            const nextTok = norm[i + j];
            if (!prevTok || !nextTok || prevTok !== nextTok) {
              matches = false;
              break;
            }
          }
          if (matches && n === 1) {
            const tok = outNorm[outNorm.length - 1];
            if (tok.length <= 1 || ALLOWED_DOUBLE_WORDS.has(tok)) {
              matches = false;
            }
          }
          if (!matches) break;
          i += n;
          changed = true;
        }
      }
    }

    if (changed) {
      text = out.join(" ").replace(/\s+/g, " ").trim();
      return deduplicateRepeatedPhrases(text);
    }
  }

  return text;
}

/**
 * Formats ALL-CAPS transducer live output (e.g. Sherpa-ONNX Zipformer)
 * into clean natural sentence-case English with proper pronouns and tech terms.
 */
export function formatLiveStreamingDraft(
  rawText: string,
  options: { capitalizeStart?: boolean } = {}
): string {
  const cleanedRaw = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!cleanedRaw) return "";

  // Convert uppercase transducer tokens into natural lowercase before applying casing/tech rules
  const isMostlyUpper =
    /[A-Z]{2,}/.test(cleanedRaw) && cleanedRaw === cleanedRaw.toUpperCase();
  let working = isMostlyUpper ? cleanedRaw.toLowerCase() : cleanedRaw;

  working = working
    .replace(/\bi\b/g, "I")
    .replace(/\bi(['’](?:m|ve|ll|d))\b/gi, (_m, suf: string) => `I${suf.toLowerCase()}`);

  working = cleanInterviewTranscript(deduplicateRepeatedPhrases(working));
  if (!working) return "";

  if (options.capitalizeStart !== false) {
    working = working.charAt(0).toUpperCase() + working.slice(1);
  }
  return working;
}

/**
 * Merges a newly finalized (or rolling-window) transcript segment onto an existing
 * committed transcript while stripping overlapping boundary words produced by
 * overlapping audio windows (e.g., 500ms tail PCM overlap).
 */
export function mergeTranscriptOverlap(
  committedRaw: string,
  incomingRaw: string,
  maxOverlapWords = 8
): string {
  const committed = cleanInterviewTranscript(deduplicateRepeatedPhrases(committedRaw));
  const incoming = cleanInterviewTranscript(deduplicateRepeatedPhrases(incomingRaw));

  if (!committed) return incoming;
  if (!incoming) return committed;

  const committedWords = splitWords(committed);
  const incomingWords = splitWords(incoming);
  if (committedWords.length === 0) return incoming;
  if (incomingWords.length === 0) return committed;

  const committedNorm = committedWords.map(normalizeWordToken);
  const incomingNorm = incomingWords.map(normalizeWordToken);

  // Full duplicate containment check at tail (e.g., identical re-decode on final flush)
  const tailWindowStart = Math.max(0, committedNorm.length - Math.max(incomingNorm.length + 2, 12));
  const tailNorm = committedNorm.slice(tailWindowStart);
  if (incomingNorm.length <= tailNorm.length) {
    for (let start = 0; start <= tailNorm.length - incomingNorm.length; start++) {
      let allMatch = true;
      for (let j = 0; j < incomingNorm.length; j++) {
        if (!incomingNorm[j] || tailNorm[start + j] !== incomingNorm[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return committed;
      }
    }
  }

  const maxK = Math.min(maxOverlapWords, committedNorm.length, incomingNorm.length);
  let overlapLen = 0;

  for (let k = maxK; k >= 1; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      const a = committedNorm[committedNorm.length - k + i];
      const b = incomingNorm[i];
      if (!a || !b || a !== b) {
        matched = false;
        break;
      }
    }
    if (matched) {
      overlapLen = k;
      break;
    }
  }

  if (overlapLen > 0) {
    const remainingWords = incomingWords.slice(overlapLen);
    if (remainingWords.length === 0) {
      return committed;
    }
    // Prefer the incoming overlap words if they carry richer formatting/punctuation on the final word
    const prefixKeep = committedWords.slice(0, committedWords.length - overlapLen);
    return [...prefixKeep, ...incomingWords].join(" ").replace(/\s+/g, " ").trim();
  }

  // Handle mid-word split across rolling audio boundary (e.g. "Americans," + "mericans" or "Americ" + "Americans")
  const lastCommittedNorm = committedNorm[committedNorm.length - 1];
  const firstIncomingNorm = incomingNorm[0];
  if (lastCommittedNorm && firstIncomingNorm && firstIncomingNorm.length >= 3 && lastCommittedNorm.length >= 3) {
    if (lastCommittedNorm.endsWith(firstIncomingNorm)) {
      const rest = incomingWords.slice(1);
      return rest.length > 0 ? `${committed} ${rest.join(" ")}`.replace(/\s+/g, " ").trim() : committed;
    }
    if (firstIncomingNorm.startsWith(lastCommittedNorm)) {
      const prefixKeep = committedWords.slice(0, committedWords.length - 1);
      return [...prefixKeep, ...incomingWords].join(" ").replace(/\s+/g, " ").trim();
    }
  }

  return `${committed} ${incoming}`.replace(/\s+/g, " ").trim();
}

export interface TranscriptSegment {
  seq: number;
  text: string;
  finalized: boolean;
}

/**
 * Assembles an ordered sequence of live interim/finalized speech segments
 * onto an existing base prompt prefix, deduplicating rolling window overlaps
 * and letting earlier slots upgrade cleanly in place when Moonshine finishes.
 */
export function assembleLiveTranscriptSegments(
  basePrefixRaw: string,
  segments: TranscriptSegment[]
): string {
  let acc = String(basePrefixRaw || "").trim();
  const ordered = [...segments]
    .filter((s) => s && typeof s.text === "string" && s.text.trim())
    .sort((a, b) => a.seq - b.seq);

  for (const seg of ordered) {
    acc = acc ? mergeTranscriptOverlap(acc, seg.text) : cleanInterviewTranscript(deduplicateRepeatedPhrases(seg.text));
  }
  return acc;
}

/**
 * Composes committed composer text + active live spoken words cleanly
 * without double spaces or duplicated rolling-window boundary words.
 */
export function composeLiveComposerText(committedRaw: string, liveDraftRaw: string): string {
  const committed = String(committedRaw || "").trim();
  const liveDraft = cleanInterviewTranscript(deduplicateRepeatedPhrases(liveDraftRaw));

  if (!committed) return liveDraft;
  if (!liveDraft) return committed;

  return mergeTranscriptOverlap(committed, liveDraft);
}

/**
 * Prevents live TextStreamer passes from regressing a multi-word interim draft back
 * to a 1-2 word prefix while a subsequent interim pass re-decodes the growing utterance.
 */
export function resolveStreamInterimText(
  currentDisplayed: string,
  incoming: string,
  isPartialStream: boolean
): string {
  const cur = String(currentDisplayed || "").replace(/\s+/g, " ").trim();
  const next = String(incoming || "").replace(/\s+/g, " ").trim();

  if (!next) return "";
  if (!cur || !isPartialStream) return next;

  const curWords = splitWords(cur);
  const nextWords = splitWords(next);

  // Hold longer displayed draft steady until streaming reaches at least the current word count
  if (curWords.length > 1 && nextWords.length < curWords.length) {
    return cur;
  }

  return next;
}

/**
 * Advances `displayedRaw` toward `targetRaw` by at most one newly added word per tick,
 * updating any revised prefix words immediately so word-by-word dictation feels smooth
 * like real-time streaming even when ASR models revise or deliver multi-word bursts.
 */
export function advanceWordReveal(displayedRaw: string, targetRaw: string): string {
  const displayed = String(displayedRaw || "").replace(/\s+/g, " ").trim();
  const target = String(targetRaw || "").replace(/\s+/g, " ").trim();

  if (!target) return "";
  if (!displayed) {
    const targetWords = splitWords(target);
    return targetWords.slice(0, 1).join(" ");
  }

  const dispWords = splitWords(displayed);
  const targWords = splitWords(target);

  let commonPrefix = 0;
  const minLen = Math.min(dispWords.length, targWords.length);
  while (commonPrefix < minLen && dispWords[commonPrefix] === targWords[commonPrefix]) {
    commonPrefix++;
  }

  if (commonPrefix === targWords.length && dispWords.length === targWords.length) {
    return target;
  }

  // Replace from the first revised word cleanly, then reveal 1 additional word per tick
  const nextCount =
    commonPrefix < dispWords.length
      ? commonPrefix + 1
      : Math.min(targWords.length, dispWords.length + 1);
  return targWords.slice(0, nextCount).join(" ");
}

/**
 * Resamples mono PCM float/int buffer to target sample rate using anti-aliased
 * continuous box-filter averaging across [srcPos, srcPos + ratio].
 */
export class StreamingBoxDownsampler {
  private readonly ratio: number;
  private acc = 0;
  private accWeight = 0;

  constructor(sourceSampleRate: number, targetSampleRate = 16000) {
    if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
      throw new Error("Invalid sourceSampleRate");
    }
    if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
      throw new Error("Invalid targetSampleRate");
    }
    this.ratio = sourceSampleRate / targetSampleRate;
  }

  public pushSamples(samples: ArrayLike<number>): number[] {
    const out: number[] = [];
    if (this.ratio <= 1.001 && this.ratio >= 0.999) {
      for (let i = 0; i < samples.length; i++) {
        out.push(samples[i] || 0);
      }
      return out;
    }

    const targetWeight = this.ratio;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i] || 0;
      const need = targetWeight - this.accWeight;
      if (need > 1 + 1e-6) {
        this.acc += sample;
        this.accWeight += 1;
      } else if (Math.abs(need - 1) <= 1e-6) {
        this.acc += sample;
        out.push(this.acc / targetWeight);
        this.acc = 0;
        this.accWeight = 0;
      } else {
        this.acc += sample * need;
        out.push(this.acc / targetWeight);
        const rem = 1 - need;
        this.acc = sample * rem;
        this.accWeight = rem;
      }
    }
    return out;
  }
}
