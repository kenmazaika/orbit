/* markdown-edit — the pure document model behind the Orbit markdown editor (card 06).
 *
 * Plain markdown is the canonical storage format. This module owns:
 *   - parseBlocks / serializeBlocks: a block model the basic editor edits, and the
 *     exact markdown it serializes back to. The basic editor is only offered when
 *     serializeBlocks(parseBlocks(md)) reproduces the normalized source byte for
 *     byte — otherwise checkBasicEditable() fails and the UI keeps the original in
 *     the markdown source editor (safe fallback, no lossy conversion).
 *   - pure editing transforms used by the formatting toolbar and keyboard handling
 *     (setBlockType, wrapInline, splitBlock, mergeBlockBack, toggleCheck), so the
 *     same logic is exercised by the round-trip unit tests without a browser.
 *   - parseInline / parseTable / diffLines: the preview renderer's inputs and the
 *     conflict panel's line diff.
 *
 * No React, no DOM, no imports — importable from node --test via type stripping.
 */

export type BlockType =
  | 'h1' | 'h2' | 'h3' | 'h4'
  | 'paragraph'
  | 'bullet' | 'ordered' | 'todo'
  | 'quote' | 'code' | 'hr' | 'table';

export type Block = {
  /** Client-only stable id for React keys and focus tracking. Never serialized. */
  key?: string;
  type: BlockType;
  /** Inline markdown for text blocks; raw body for code; joined rows for table. */
  text: string;
  /** todo only */
  checked?: boolean;
  /** ordered only: the literal number token ("1", "2", …). */
  marker?: string;
  /** code only: the fence info string. */
  lang?: string;
  /** table only: the raw source lines, byte-for-byte. */
  rows?: string[];
};

let keySeq = 0;
export function newBlockKey(): string {
  keySeq += 1;
  return `blk${keySeq.toString(36)}`;
}

export function createBlock(type: BlockType, text = ''): Block {
  const b: Block = { key: newBlockKey(), type, text };
  if (type === 'todo') b.checked = false;
  if (type === 'ordered') b.marker = '1';
  if (type === 'code') b.lang = '';
  return b;
}

/* ───────────────────────────────────────────────────────────────── parsing ── */

const HEADING = /^(#{1,4}) (.*)$/;
const FENCE = /^```(.*)$/;
const HR = /^(?:---+|\*\*\*+|___+)\s*$/;
const TODO = /^([-*+]) \[([ xX])\] (.*)$/;
const BULLET = /^([-*+]) (.*)$/;
const ORDERED = /^(\d{1,9})\. (.*)$/;
const QUOTE = /^> ?(.*)$/;
const TABLE_ROW = /^\s*\|/;
const CONTINUATION = /^  (.*)$/;

function startsBlock(line: string): boolean {
  return HEADING.test(line) || FENCE.test(line) || HR.test(line) || TODO.test(line)
    || BULLET.test(line) || ORDERED.test(line) || QUOTE.test(line) || TABLE_ROW.test(line);
}

const HEADING_TYPE: Record<number, BlockType> = { 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4' };

/** Parse markdown into editable blocks. Never throws; unknown syntax becomes a
 *  paragraph whose text is preserved verbatim (so a byte-exact round trip still
 *  works and nothing is lost). */
export function parseBlocks(md: string): Block[] {
  const src = String(md ?? '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const blocks: Block[] = [];
  let i = 0;
  const push = (b: Omit<Block, 'key'>) => { blocks.push({ ...b, key: newBlockKey() }); };

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i += 1; continue; }

    const fence = line.match(FENCE);
    if (fence) {
      const lang = fence[1].trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && lines[i] !== '```') { body.push(lines[i]); i += 1; }
      if (i < lines.length) i += 1; // closing fence; unterminated fences still parse, and fail the byte check
      push({ type: 'code', lang, text: body.join('\n') });
      continue;
    }

    if (HR.test(line)) { push({ type: 'hr', text: '' }); i += 1; continue; }

    const heading = line.match(HEADING);
    if (heading) {
      push({ type: HEADING_TYPE[heading[1].length], text: heading[2] });
      i += 1;
      continue;
    }

    if (TABLE_ROW.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i])) { rows.push(lines[i]); i += 1; }
      push({ type: 'table', text: rows.join('\n'), rows });
      continue;
    }

    const quote = line.match(QUOTE);
    if (quote) {
      const parts: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(QUOTE);
        if (!m) break;
        parts.push(m[1]);
        i += 1;
      }
      push({ type: 'quote', text: parts.join('\n') });
      continue;
    }

    const todo = line.match(TODO);
    if (todo) {
      i += 1;
      const text = todo[3] + readContinuation(lines, () => i, (n) => { i = n; });
      push({ type: 'todo', checked: todo[2] !== ' ', text });
      continue;
    }

    const bullet = line.match(BULLET);
    if (bullet) {
      i += 1;
      const text = bullet[2] + readContinuation(lines, () => i, (n) => { i = n; });
      push({ type: 'bullet', text });
      continue;
    }

    const ord = line.match(ORDERED);
    if (ord) {
      i += 1;
      const text = ord[2] + readContinuation(lines, () => i, (n) => { i = n; });
      push({ type: 'ordered', marker: ord[1], text });
      continue;
    }

    const para: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i])) { para.push(lines[i]); i += 1; }
    push({ type: 'paragraph', text: para.join('\n') });
  }
  return blocks;
}

/** After a list item line: consume indented continuation lines ("  …"), keeping
 *  their text with the item so the item round-trips byte for byte. */
function readContinuation(lines: string[], get: () => number, set: (n: number) => void): string {
  const parts: string[] = [];
  let i = get();
  while (i < lines.length && lines[i].trim() !== '') {
    const m = lines[i].match(CONTINUATION);
    if (!m) break;
    parts.push(m[1]);
    i += 1;
  }
  set(i);
  return parts.length ? '\n' + parts.join('\n') : '';
}

/* ─────────────────────────────────────────────────────────────── serializing ── */

function indentContinuation(text: string): string {
  return text.split('\n').map((l, i) => (i === 0 ? l : '  ' + l)).join('\n');
}

const HASHES = (n: number) => '#'.repeat(n);

function serializeBlock(b: Block): string {
  switch (b.type) {
    case 'h1': return `${HASHES(1)} ${b.text}`;
    case 'h2': return `${HASHES(2)} ${b.text}`;
    case 'h3': return `${HASHES(3)} ${b.text}`;
    case 'h4': return `${HASHES(4)} ${b.text}`;
    case 'paragraph': return b.text;
    case 'bullet': return `- ${indentContinuation(b.text)}`;
    case 'ordered': return `${b.marker || '1'}. ${indentContinuation(b.text)}`;
    case 'todo': return `- [${b.checked ? 'x' : ' '}] ${indentContinuation(b.text)}`;
    case 'quote': return b.text.split('\n').map((l) => (l === '' ? '>' : `> ${l}`)).join('\n');
    case 'code': return `\`\`\`${b.lang || ''}\n${b.text !== '' ? `${b.text}\n` : ''}\`\`\``;
    case 'hr': return '---';
    case 'table': return (b.rows && b.rows.length ? b.rows : b.text.split('\n')).join('\n');
  }
}

function listFamily(b: Block): 'ul' | 'ol' | null {
  if (b.type === 'bullet' || b.type === 'todo') return 'ul';
  if (b.type === 'ordered') return 'ol';
  return null;
}

/** Serialize blocks to canonical markdown. Empty paragraph placeholders are
 *  dropped; consecutive list items stay tight (single newline), every other
 *  block is separated by a blank line. */
export function serializeBlocks(blocks: Block[]): string {
  const kept = blocks.filter((b) => !(b.type === 'paragraph' && b.text === ''));
  let out = '';
  for (let i = 0; i < kept.length; i++) {
    if (i > 0) {
      const prev = listFamily(kept[i - 1]);
      out += prev !== null && prev === listFamily(kept[i]) ? '\n' : '\n\n';
    }
    out += serializeBlock(kept[i]);
  }
  return out ? `${out}\n` : '';
}

/** Trailing-newline / CRLF normalization used for the basic-editor safety check. */
export function normalizeDoc(md: string): string {
  let s = String(md ?? '').replace(/\r\n?/g, '\n');
  s = s.replace(/\n+$/, '');
  return s === '' ? '' : `${s}\n`;
}

export type BasicCheck = { ok: boolean; reason?: 'table' | 'rule' | 'syntax' };

/** Can the basic editor open this document without changing a single byte?
 *  Tables and horizontal rules are not editable there (fallback to source);
 *  any construct whose serialization would differ from the source also falls
 *  back, preserving the original. */
export function checkBasicEditable(md: string): BasicCheck {
  const blocks = parseBlocks(md);
  if (blocks.some((b) => b.type === 'table')) return { ok: false, reason: 'table' };
  if (blocks.some((b) => b.type === 'hr')) return { ok: false, reason: 'rule' };
  // CRLF files keep their line endings only in Source; the basic editor writes LF.
  if (/\r/.test(md)) return { ok: false, reason: 'syntax' };
  // Setext headings (a line underlined with ====) parse as a paragraph; bytes
  // survive, but the basic editor would show raw "====" text — treat as syntax.
  if (blocks.some((b) => b.type === 'paragraph' && b.text.split('\n').some((l) => /^=+\s*$/.test(l)))) {
    return { ok: false, reason: 'syntax' };
  }
  // Nested list items survive as continuation text, but the basic editor has no
  // nesting — show them raw would be confusing, so keep the document in source.
  if (blocks.some((b) => listFamily(b) !== null && b.text.split('\n').slice(1).some((l) => /^\s*(?:[-*+]\s|\d{1,9}\.\s|>)/.test(l)))) {
    return { ok: false, reason: 'syntax' };
  }
  if (serializeBlocks(blocks) !== normalizeDoc(md)) return { ok: false, reason: 'syntax' };
  return { ok: true };
}

export const BASIC_FALLBACK_REASON: Record<string, string> = {
  table: 'This document contains a table. The basic editor can’t round-trip tables, so it’s kept in Markdown source to preserve the file exactly.',
  rule: 'This document contains a horizontal rule. The basic editor can’t round-trip it, so it’s kept in Markdown source to preserve the file exactly.',
  syntax: 'This document uses Markdown syntax the basic editor can’t reproduce exactly, so it’s kept in Markdown source to preserve the file exactly.',
};

/* ────────────────────────────────────────────────────── editing transforms ── */

export type InlineBlockType = 'h1' | 'h2' | 'h3' | 'h4' | 'paragraph' | 'bullet' | 'ordered' | 'todo' | 'quote';

export const INLINE_BLOCK_TYPES: BlockType[] = ['h1', 'h2', 'h3', 'h4', 'paragraph', 'bullet', 'ordered', 'todo', 'quote'];

/** Toolbar block action. Selecting the block's current type toggles it back to a
 *  paragraph (the way a formatting toolbar behaves). */
export function setBlockType(blocks: Block[], key: string, type: BlockType): Block[] {
  return blocks.map((b) => {
    if (b.key !== key) return b;
    const next: BlockType = b.type === type ? 'paragraph' : type;
    const out: Block = { ...b, type: next };
    if (next === 'todo') out.checked = Boolean(b.checked);
    if (next === 'ordered') out.marker = b.marker && /^\d+$/.test(b.marker) ? b.marker : '1';
    if (next === 'bullet' || next === 'todo') delete out.marker;
    return out;
  });
}

export function toggleCheck(blocks: Block[], key: string): Block[] {
  return blocks.map((b) => (b.key === key && b.type === 'todo' ? { ...b, checked: !b.checked } : b));
}

export type WrapResult = { text: string; start: number; end: number };

/** Inline toolbar action: wrap the selection in markdown markers, unwrap if it is
 *  already wrapped, or insert a placeholder and select it so typing replaces it. */
export function wrapInline(text: string, start: number, end: number, kind: 'bold' | 'italic' | 'code' | 'link'): WrapResult {
  const s = Math.max(0, Math.min(start ?? 0, text.length));
  const e = Math.max(s, Math.min(end ?? s, text.length));
  const sel = text.slice(s, e);

  if (kind === 'bold' || kind === 'italic' || kind === 'code') {
    const mark = kind === 'bold' ? '**' : kind === 'italic' ? '_' : '`';
    const before = text.slice(Math.max(0, s - mark.length), s);
    const after = text.slice(e, e + mark.length);
    if (sel !== '' && before === mark && after === mark) {
      return {
        text: text.slice(0, s - mark.length) + sel + text.slice(e + mark.length),
        start: s - mark.length,
        end: e - mark.length,
      };
    }
    if (sel === '') {
      const inner = kind === 'bold' ? 'bold text' : kind === 'italic' ? 'italic text' : 'code';
      return {
        text: text.slice(0, s) + mark + inner + mark + text.slice(e),
        start: s + mark.length,
        end: s + mark.length + inner.length,
      };
    }
    return {
      text: text.slice(0, s) + mark + sel + mark + text.slice(e),
      start: s + mark.length,
      end: e + mark.length,
    };
  }

  // link
  if (sel === '') {
    const inner = 'link text';
    return {
      text: `${text.slice(0, s)}[${inner}](url)${text.slice(e)}`,
      start: s + 1,
      end: s + 1 + inner.length,
    };
  }
  const urlAt = s + 1 + sel.length + 2; // after "[sel]("
  return {
    text: `${text.slice(0, s)}[${sel}](url)${text.slice(e)}`,
    start: urlAt,
    end: urlAt + 3,
  };
}

export type SplitResult = { blocks: Block[]; focusKey: string; caret: number };

/** Enter inside a block: split the text at `at` and open a new block below with
 *  the same list type (renumbering following ordered items) or a paragraph. */
export function splitBlock(blocks: Block[], key: string, at: number): SplitResult {
  const idx = blocks.findIndex((b) => b.key === key);
  if (idx < 0) return { blocks, focusKey: key || '', caret: at };
  const cur = blocks[idx];
  const pos = Math.max(0, Math.min(at ?? cur.text.length, cur.text.length));
  const left = cur.text.slice(0, pos);
  const right = cur.text.slice(pos);
  const isList = cur.type === 'bullet' || cur.type === 'ordered' || cur.type === 'todo';
  const next = createBlock(isList ? cur.type : 'paragraph', right);
  const out: Block[] = [...blocks.slice(0, idx), { ...cur, text: left }, next, ...blocks.slice(idx + 1)];
  if (cur.type === 'ordered') {
    let n = Number(cur.marker) || 1;
    for (let j = idx + 1; j < out.length; j++) {
      if (out[j].type !== 'ordered') break;
      n += 1;
      out[j] = { ...out[j], marker: String(n) };
    }
  }
  return { blocks: out, focusKey: next.key as string, caret: 0 };
}

export type MergeResult = { blocks: Block[]; focusKey: string | null; caret: number | null; changed: boolean };

/** Backspace at the start of a block: delete an empty block, or merge a text
 *  block into a compatible previous block (keeping the caret at the seam). */
export function mergeBlockBack(blocks: Block[], key: string): MergeResult {
  const idx = blocks.findIndex((b) => b.key === key);
  if (idx < 0) return { blocks, focusKey: null, caret: null, changed: false };
  const cur = blocks[idx];

  if (cur.text === '') {
    if (blocks.length === 1) return { blocks, focusKey: cur.key as string, caret: 0, changed: false };
    const prev = blocks[idx - 1] || null;
    const nextBlock = blocks[idx + 1] || null;
    const out = blocks.filter((b) => b.key !== key);
    if (prev && prev.type === 'code') return { blocks: out, focusKey: prev.key as string, caret: prev.text.length, changed: true };
    if (prev && prev.type !== 'hr' && prev.type !== 'table') {
      return { blocks: out, focusKey: prev.key as string, caret: prev.text.length, changed: true };
    }
    if (nextBlock) return { blocks: out, focusKey: nextBlock.key as string, caret: 0, changed: true };
    return { blocks: out, focusKey: prev ? (prev.key as string) : null, caret: prev ? prev.text.length : null, changed: true };
  }

  const prev = blocks[idx - 1];
  if (!prev) return { blocks, focusKey: cur.key as string, caret: 0, changed: false };
  if (!(prev.type === 'paragraph' || prev.type === 'bullet' || prev.type === 'ordered' || prev.type === 'todo' || prev.type === 'quote')) {
    return { blocks, focusKey: cur.key as string, caret: 0, changed: false };
  }
  const merged: Block = { ...prev, text: prev.text + cur.text };
  const out = [...blocks.slice(0, idx - 1), merged, ...blocks.slice(idx + 1)];
  return { blocks: out, focusKey: prev.key as string, caret: prev.text.length, changed: true };
}

/* ──────────────────────────────────────────────────────────────── preview ── */

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'break' }
  | { kind: 'bold'; children: InlineToken[] }
  | { kind: 'italic'; children: InlineToken[] }
  | { kind: 'strike'; children: InlineToken[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; children: InlineToken[]; href: string }
  | { kind: 'image'; alt: string; src: string };

/** Only these URL schemes render as live links/images; everything else
 *  (javascript:, data:, vbscript:, …) is dropped by the renderer. Relative
 *  references and app paths pass through untouched. */
export function safeHref(raw: string): string | null {
  const url = String(raw ?? '').trim();
  if (!url) return null;
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!scheme) return url;
  return /^(https?|mailto|tel)$/i.test(scheme[1]) ? url : null;
}

export function isExternalHref(url: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(url);
}

const ESCAPABLE = /[\\`*_{}[\]()#+\-.!~|>]/;
const WORD = /[A-Za-z0-9]/;

function matchLink(src: string, at: number): { text: string; href: string; end: number } | null {
  if (src[at] !== '[') return null;
  let close = -1;
  for (let j = at + 1; j < src.length; j++) {
    if (src[j] === '\\') { j += 1; continue; }
    if (src[j] === ']') { close = j; break; }
    if (src[j] === '[') return null;
  }
  if (close < 0 || src[close + 1] !== '(') return null;
  const end = src.indexOf(')', close + 2);
  if (end < 0) return null;
  const href = src.slice(close + 2, end).trim();
  return { text: src.slice(at + 1, close), href, end: end + 1 };
}

export function parseInline(src: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buf = '';
  const flush = () => { if (buf) { tokens.push({ kind: 'text', text: buf }); buf = ''; } };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    if (ch === '\\' && i + 1 < src.length && ESCAPABLE.test(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '\n') { flush(); tokens.push({ kind: 'break' }); i += 1; continue; }

    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        tokens.push({ kind: 'code', text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    if (ch === '!' && src[i + 1] === '[') {
      const m = matchLink(src, i + 1);
      if (m) {
        flush();
        tokens.push({ kind: 'image', alt: m.text, src: m.href });
        i = m.end;
        continue;
      }
    }
    if (ch === '[') {
      const m = matchLink(src, i);
      if (m) {
        flush();
        tokens.push({ kind: 'link', children: parseInline(m.text), href: m.href });
        i = m.end;
        continue;
      }
    }

    if (src.startsWith('**', i) || src.startsWith('__', i)) {
      const mark = src.slice(i, i + 2);
      const end = src.indexOf(mark, i + 2);
      if (end > i + 2) {
        flush();
        tokens.push({ kind: 'bold', children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    if (src.startsWith('~~', i)) {
      const end = src.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        tokens.push({ kind: 'strike', children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    if (ch === '*' || ch === '_') {
      const openOk = i === 0 || !WORD.test(src[i - 1]);
      if (openOk) {
        let end = -1;
        for (let j = i + 1; j < src.length; j++) {
          if (src[j] === '\\') { j += 1; continue; }
          if (src[j] !== ch) continue;
          if (src[j + 1] === ch) { j += 1; continue; } // part of a ** pair
          if (src[j - 1] === ch) continue;
          const closeOk = j === src.length - 1 || !WORD.test(src[j + 1]);
          if (closeOk && j > i + 1) { end = j; break; }
        }
        if (end > i + 1) {
          flush();
          tokens.push({ kind: 'italic', children: parseInline(src.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

export type Align = 'left' | 'center' | 'right' | null;
export type TableModel = { header: string[]; align: Align[]; rows: string[][]; hasHeader: boolean };

function splitRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

export function parseTable(rawRows: string[]): TableModel {
  const cells = rawRows.map(splitRow);
  const hasHeader = cells.length > 1 && isSeparatorRow(cells[1]);
  if (!hasHeader) {
    return { header: [], align: [], rows: cells, hasHeader: false };
  }
  const header = cells[0];
  const align: Align[] = cells[1].map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : null;
  });
  return { header, align, rows: cells.slice(2), hasHeader: true };
}

/* ─────────────────────────────────────────────────────────── conflict diff ── */

export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

/** Line-level LCS diff of "their version" (a, the server's current content)
 *  against "your version" (b, this editor's draft). `add` = only in yours,
 *  `del` = only in theirs. Falls back to a whole-block replacement on very
 *  large inputs rather than allocating a huge DP table. */
export function diffLines(a: string, b: string): DiffLine[] {
  const A = a.replace(/\r\n?/g, '\n').split('\n');
  const B = b.replace(/\r\n?/g, '\n').split('\n');
  if (A.length && A[A.length - 1] === '') A.pop();
  if (B.length && B[B.length - 1] === '') B.pop();
  if (A.length * B.length > 250_000) {
    return [...A.map((text) => ({ kind: 'del' as const, text })), ...B.map((text) => ({ kind: 'add' as const, text }))];
  }
  const n = A.length;
  const m = B.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ kind: 'same', text: A[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ kind: 'del', text: A[i] }); i += 1; }
    else { out.push({ kind: 'add', text: B[j] }); j += 1; }
  }
  while (i < n) { out.push({ kind: 'del', text: A[i] }); i += 1; }
  while (j < m) { out.push({ kind: 'add', text: B[j] }); j += 1; }
  return out;
}
