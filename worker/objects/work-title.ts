// Work titles and dictation heuristics — pure functions, no I/O.
//
// A Work session's original submission is the record and is never rewritten.
// The title is a separate, derived field. These helpers only produce a short
// label from the original text, and a conservative estimate of whether the
// text looks dictated so the prompt and the UI can treat it accordingly.

const FILLER_PREFIXES: RegExp[] = [
  /^(?:okay|ok|so|well|um+|uh+|like|basically|actually|hey|right)\b[,\s]*/i,
  /^you know\b[,\s]*/i,
  /^i think\b[,\s]*/i,
  /^i guess\b[,\s]*/i,
  /^let'?s\s+(?:see|start|just)\b[,\s]*/i,
  /^we\s+(?:should|need to|want to)\b[,\s]*/i,
];

const WRITE_ON = /^(?:i'?m|i am)\s+writing\s+(?:a|an)\s+(.+?)\s+(?:on|about)\s+(.+)$/i;
const WANT_WRITE = /^(?:i\s+want\s+to|i'?d\s+like\s+to)\s+write\s+(?:a|an)\s+(.+?)\s+(?:on|about)\s+(.+)$/i;
const WRITE_TOPIC = /^(?:i'?m|i am)\s+(?:writing|drafting)\s+(?:something\s+)?(?:on|about)\s+(.+)$/i;
const WORKING_ON = /^(?:i'?m|i am)\s+working\s+on\s+(.+)$/i;

/** First sentence of a message, bounded to what a reader can scan in a list. */
function firstSentence(text: string): string {
  const trimmed = text.trim();
  const nl = trimmed.indexOf('\n');
  const line = nl >= 0 ? trimmed.slice(0, nl) : trimmed;
  const m = line.match(/^([\s\S]*?[.?!])(?=\s|$)/);
  return (m ? m[1] : line).trim();
}

function stripFiller(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 8; i += 1) {
    const before = out;
    out = out.replace(/^[\s,;:–—-]+/, '');
    for (const prefix of FILLER_PREFIXES) out = out.replace(prefix, '');
    if (out === before) break;
  }
  return out.trim();
}

function rewriteOpener(text: string): string {
  const on = text.match(WRITE_ON) || text.match(WANT_WRITE);
  if (on) return `Writing about ${on[2]}`;
  const topic = text.match(WRITE_TOPIC);
  if (topic) return `Writing about ${topic[1]}`;
  const working = text.match(WORKING_ON);
  if (working) return `Working on ${working[1]}`;
  return text;
}

function truncateWords(text: string, max = 60): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  if (space > 0) return cut.slice(0, space).trim();
  // A single word longer than the cap: keep it readable instead of cutting mid-word.
  return `${cut.trim()}…`;
}

/**
 * Short, meaningful Work title derived from the original submission.
 * Purely deterministic: strips filler openers, takes the first sentence,
 * rewrites a leading "I'm writing a <x> on …", collapses whitespace, clamps
 * to 60 chars at a word boundary. Never changes substantive meaning.
 */
export function deriveWorkTitle(message: string | null | undefined): string {
  const raw = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Work session';
  let text = stripFiller(firstSentence(raw));
  if (!text) text = stripFiller(raw);
  text = rewriteOpener(text).replace(/\s+/g, ' ').trim();
  // Drop a trailing hedging clause ("… , or maybe just …") that adds no meaning.
  text = text.replace(/[,;]?\s+(?:or|but)\s+(?:maybe|just|i guess|kind of|sort of)\b[\s\S]*$/i, '').trim();
  text = text.replace(/[\s,;:–—\-.?!]+$/, '').trim();
  if (!text) return 'Work session';
  text = text.charAt(0).toUpperCase() + text.slice(1);
  text = truncateWords(text, 60).replace(/[\s,;:.\-?!]+$/, '').trim();
  return text || 'Work session';
}

export type DictationVerdict = {
  likely: boolean;
  score: number;
  signals: string[];
};

/**
 * Conservative heuristic for likely dictated / long conversational input.
 * Browsers do not expose reliable dictation metadata, so this infers it from
 * the text itself. It deliberately demands length AND at least two signals:
 * a long typed message must not be treated as dictation.
 */
export function detectDictation(message: string | null | undefined): DictationVerdict {
  const text = String(message ?? '');
  const trimmed = text.trim();
  const signals: string[] = [];
  if (trimmed.length <= 400) return { likely: false, score: 0, signals };

  // Run-on, comma-spliced sentences: many commas relative to sentence stops.
  const sentences = trimmed.split(/[.!?]+(?:\s|$)/).map((s) => s.trim()).filter(Boolean);
  const commas = (trimmed.match(/,/g) || []).length;
  if (commas >= 4 && commas >= Math.max(2, sentences.length)) signals.push('comma-spliced');

  // Spoken corrections and fillers.
  if (/\b(i mean|wait|no wait|actually|sorry|scratch that|let me rephrase)\b/i.test(trimmed)) {
    signals.push('self-correction');
  }
  // Repeated words or short phrases ("the the", "I think I think", "long horizon ... long horizon").
  if (/\b(\w{3,})\s+\1\b/i.test(trimmed)) signals.push('repeated-word');
  const words = trimmed.toLowerCase().match(/[a-z0-9']+/g) || [];
  const bigrams = new Map<string, number>();
  for (let i = 0; i + 1 < words.length; i += 1) {
    const key = `${words[i]} ${words[i + 1]}`;
    bigrams.set(key, (bigrams.get(key) || 0) + 1);
  }
  if ([...bigrams.values()].some((n) => n >= 3)) signals.push('repeated-phrase');
  // Conversational filler openers.
  if (/^(?:okay|ok|so|well|um|uh|hey|yeah|alright)\b/i.test(trimmed)) signals.push('filler-opener');
  // A request that emerges later in the text rather than up front.
  const late = trimmed.slice(Math.floor(trimmed.length / 2));
  if (/\b(?:can you|could you|i want you to|i'?d like you to|please|let'?s|help me)\b/i.test(late)) {
    signals.push('late-request');
  }
  // Unfinished sentences / trailing correction.
  if (/\.\.\.|\b(?:and|but|so|or)\s*$/i.test(trimmed)) signals.push('unfinished');

  const score = signals.length;
  return { likely: score >= 2, score, signals };
}
