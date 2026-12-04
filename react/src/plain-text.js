// Inbox card copy: Markdown in, readable plain text out.
//
// The Inbox is a reading surface, not a document surface — a card shows a title line,
// a summary and (behind Details) a short body. Agent text arrives as Markdown, so the
// card has to flatten it. Flattening has two failure modes, both seen in the recordings
// and reported as "underscore rendering":
//
//   1. markers left visible — `_lead with the failure_` shows up as literal underscores,
//      because only `*` was stripped and `_` was not. The reader sees punctuation noise
//      instead of emphasis.
//   2. identifiers destroyed — a blanket `[*`#>]` strip also ate meaningful characters
//      (`C#`, issue `#123`, `2*3`), so the card said something the agent never said.
//
// The rule: remove emphasis *pairs* and line-level markers; never touch characters
// inside a word. `http_code`, `setup_report.md`, `ORBIT_BASE` are literal text and must
// survive unchanged — that is the whole reason underscore handling has to be careful.
// Words joined by underscores (`foo_bar`) are CommonMark non-emphasis, so they are safe
// by construction as long as the emphasis match requires a word boundary on both sides.

/** True when `at` is a position where emphasis may open/close (start, space, quote, bracket). */
const OPEN = '(^|[\\s"“(*])';
const CLOSE = '(?=$|[\\s.,;:!?)"”*])';

const EMPHASIS_BOLD = new RegExp(`${OPEN}(?:\\*\\*\\*|___)([^\\n]+?)(?:\\*\\*\\*|___)${CLOSE}`, 'gm');
const EMPHASIS_STRONG = new RegExp(`${OPEN}(?:\\*\\*|__)([^\\n]+?)(?:\\*\\*|__)${CLOSE}`, 'gm');
const EMPHASIS_ITALIC_UNDERSCORE = new RegExp(`${OPEN}_([^_\\n]+?)_${CLOSE}`, 'gm');
const EMPHASIS_ITALIC_STAR = new RegExp(`${OPEN}\\*([^*\\n]+?)\\*${CLOSE}`, 'gm');

export function plainText(raw) {
  let s = String(raw ?? '');
  if (!s) return '';

  // Fenced code keeps its contents verbatim; the fence itself goes.
  s = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1');

  // Links and images become readable text, not markup.
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)');

  // Emphasis: longest markers first so `***x***` does not leave a stray `*`.
  s = s.replace(EMPHASIS_BOLD, '$1$2');
  s = s.replace(EMPHASIS_STRONG, '$1$2');
  s = s.replace(EMPHASIS_ITALIC_UNDERSCORE, '$1$2');
  s = s.replace(EMPHASIS_ITALIC_STAR, '$1$2');

  // Strikethrough, inline code.
  s = s.replace(/~~([^~\n]+)~~/g, '$1');
  s = s.replace(/`([^`\n]+)`/g, '$1');

  // Line-level markers only. Never a blanket strip of the character itself.
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');      // ATX headings
  s = s.replace(/^\s{0,3}>+\s?/gm, '');           // block quotes
  s = s.replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, ''); // horizontal rules
  s = s.replace(/^\s*[-*+]\s+/gm, '• ');          // bullet items
  s = s.replace(/^\s*\d+[.)]\s+/gm, '');          // ordered-list numbers

  return s.replace(/\n{3,}/g, '\n\n').trim();
}

export default plainText;
