// Markdown round-trip + editing-model unit tests (card 06).
//
// The basic editor edits a block model and serializes it back to markdown. These
// tests prove the contract the browser editor relies on:
//   - basic -> source -> basic preserves every supported construct byte for byte
//   - constructs the basic editor cannot round-trip (tables, rules, unusual
//     syntax) are detected and left untouched in source (safe fallback)
//   - the toolbar/keyboard transforms produce the markdown they claim to
//   - the preview tokenizer and conflict diff behave on hostile/edge input
//
// Pure TS module, no browser needed:
//   node --test tests/browser/markdown-editor-roundtrip.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBlocks, serializeBlocks, normalizeDoc, checkBasicEditable, createBlock,
  setBlockType, toggleCheck, wrapInline, splitBlock, mergeBlockBack,
  parseInline, parseTable, safeHref, diffLines,
} from '../../react/src/lib/markdown-edit.ts';

const strip = (blocks) => blocks.map(({ key, ...rest }) => rest);

const RICH = [
  '# Timely Rain',
  '',
  'The **goal** of this sprint is to _improve_ working with an `agent` in [Orbit](https://orbit.example) — see ![mock](mobile-work-mock.png).',
  '',
  '## Proposed changes',
  '',
  '- Simplify the proposed plan screen.',
  '- Allow workflow selection before drafting.',
  '- A third item',
  '  with a continuation line.',
  '',
  '1. Files — durable context.',
  '2. Explore — dictation.',
  '3. Inbox — direct execute.',
  '',
  '- [ ] Draft the plan',
  '- [x] Review the plan',
  '',
  '### Testing',
  '',
  '> Run an end-to-end test',
  '> before deploying.',
  '',
  '#### Commands',
  '',
  '```sh',
  'npm run build',
  'npm run test:browser',
  '```',
  '',
  'A trailing paragraph.',
  '',
  '',
].join('\n');

test('basic -> source -> basic preserves every supported construct byte for byte', () => {
  const md = RICH.replace(/\n+$/, '\n');
  const check = checkBasicEditable(md);
  assert.deepEqual(check, { ok: true }, `rich doc should be basic-editable: ${JSON.stringify(check)}`);
  // basic -> source
  const blocks = parseBlocks(md);
  const asSource = serializeBlocks(blocks);
  assert.equal(asSource, md, 'serializing the parsed blocks must reproduce the source');
  // source -> basic (reparse, re-serialize): idempotent, same model
  const again = parseBlocks(asSource);
  assert.equal(serializeBlocks(again), md);
  assert.deepEqual(strip(again), strip(blocks), 'blocks must survive the round trip unchanged');
});

test('every block type parses into the expected block', () => {
  const blocks = parseBlocks(RICH);
  const types = blocks.map((b) => b.type);
  assert.deepEqual(types, [
    'h1', 'paragraph', 'h2', 'bullet', 'bullet', 'bullet', 'ordered', 'ordered', 'ordered',
    'todo', 'todo', 'h3', 'quote', 'h4', 'code', 'paragraph',
  ]);
  assert.equal(blocks[0].text, 'Timely Rain');
  assert.equal(blocks[3].text, 'Simplify the proposed plan screen.');
  assert.equal(blocks[5].text, 'A third item\nwith a continuation line.');
  assert.equal(blocks[6].marker, '1');
  assert.equal(blocks[8].marker, '3');
  assert.equal(blocks[9].checked, false);
  assert.equal(blocks[10].checked, true);
  assert.equal(blocks[12].text, 'Run an end-to-end test\nbefore deploying.');
  assert.equal(blocks[14].lang, 'sh');
  assert.equal(blocks[14].text, 'npm run build\nnpm run test:browser');
});

test('constructs the basic editor cannot round-trip fall back to source without touching bytes', () => {
  const table = '# Notes\n\n| Name | Size |\n| --- | ---: |\n| a.png | 12 KB |\n\nAfter.\n';
  const t = checkBasicEditable(table);
  assert.equal(t.ok, false);
  assert.equal(t.reason, 'table');
  // The parse/serialize layer still preserves the table bytes exactly for preview.
  assert.equal(serializeBlocks(parseBlocks(table)), table);

  const starBullets = '* one\n* two\n';
  const s = checkBasicEditable(starBullets);
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'syntax', 'asterisk bullets serialize as "-", so basic editing must fork');

  const rule = 'Above\n\n---\n\nBelow\n';
  assert.deepEqual(checkBasicEditable(rule), { ok: false, reason: 'rule' });

  const setext = 'Title\n=====\n';
  assert.equal(checkBasicEditable(setext).ok, false, 'setext headings are not reproduced');

  const nested = '- parent\n    - deeply indented child\n';
  assert.deepEqual(checkBasicEditable(nested), { ok: false, reason: 'syntax' }, 'nested lists stay in source');

  const crlf = '# Title\r\n\r\nParagraph.\r\n';
  assert.deepEqual(checkBasicEditable(crlf), { ok: false, reason: 'syntax' }, 'CRLF line endings are preserved in source, not rewritten as LF');
});

test('empty and simple documents', () => {
  assert.equal(serializeBlocks(parseBlocks('')), '');
  assert.deepEqual(checkBasicEditable(''), { ok: true });
  assert.equal(normalizeDoc('a\r\nb\r\n\r\n'), 'a\nb\n');
  assert.equal(serializeBlocks(parseBlocks('Just a line.')), 'Just a line.\n');
  assert.equal(checkBasicEditable('Just a line.\n').ok, true);
  // A bare code block with no language round-trips.
  const code = '```\nplain code\n```\n';
  assert.equal(checkBasicEditable(code).ok, true);
  assert.equal(serializeBlocks(parseBlocks(code)), code);
  // A code block containing blank lines and markdown-looking text is untouched.
  const inner = '```\n# not a heading\n\n- not a list\n```\n';
  assert.equal(serializeBlocks(parseBlocks(inner)), inner);
  assert.equal(checkBasicEditable(inner).ok, true);
});

test('toolbar: block types map between markdown and the basic editor, toggling back to paragraph', () => {
  let blocks = [createBlock('paragraph', 'Hello world')];
  const key = blocks[0].key;
  blocks = setBlockType(blocks, key, 'h1');
  assert.equal(serializeBlocks(blocks), '# Hello world\n');
  blocks = setBlockType(blocks, key, 'h2');
  assert.equal(serializeBlocks(blocks), '## Hello world\n');
  blocks = setBlockType(blocks, key, 'bullet');
  assert.equal(serializeBlocks(blocks), '- Hello world\n');
  blocks = setBlockType(blocks, key, 'ordered');
  assert.equal(serializeBlocks(blocks), '1. Hello world\n');
  blocks = setBlockType(blocks, key, 'todo');
  assert.equal(serializeBlocks(blocks), '- [ ] Hello world\n');
  blocks = toggleCheck(blocks, key);
  assert.equal(serializeBlocks(blocks), '- [x] Hello world\n');
  blocks = setBlockType(blocks, key, 'todo');
  assert.equal(blocks[0].type, 'paragraph', 'pressing the active list button returns to paragraph');
  assert.equal(serializeBlocks(blocks), 'Hello world\n');
});

test('toolbar: inline formatting wraps, unwraps and inserts placeholders', () => {
  // wrap a selection
  let r = wrapInline('make this bold', 5, 9, 'bold');
  assert.equal(r.text, 'make **this** bold');
  assert.equal(r.text.slice(r.start, r.end), 'this');
  // unwrap when already wrapped
  const wrapped = r.text;
  r = wrapInline(wrapped, 5 + 2, 9 + 2, 'bold');
  assert.equal(r.text, 'make this bold');
  // empty selection inserts a selected placeholder
  r = wrapInline('ab', 1, 1, 'bold');
  assert.equal(r.text, 'a**bold text**b');
  assert.equal(r.text.slice(r.start, r.end), 'bold text');
  r = wrapInline('ab', 1, 1, 'italic');
  assert.equal(r.text, 'a_italic text_b');
  assert.equal(r.text.slice(r.start, r.end), 'italic text');
  r = wrapInline('ab', 1, 1, 'code');
  assert.equal(r.text, 'a`code`b');
  // link: empty selection, then with a selection the url is selected for typing
  r = wrapInline('see ', 4, 4, 'link');
  assert.equal(r.text, 'see [link text](url)');
  assert.equal(r.text.slice(r.start, r.end), 'link text');
  r = wrapInline('see Orbit now', 4, 9, 'link');
  assert.equal(r.text, 'see [Orbit](url) now');
  assert.equal(r.text.slice(r.start, r.end), 'url');
});

test('keyboard: Enter splits blocks, ordered lists renumber, Backspace merges', () => {
  // paragraph split mid-text
  let blocks = [createBlock('paragraph', 'Hello world')];
  let res = splitBlock(blocks, blocks[0].key, 5);
  assert.equal(serializeBlocks(res.blocks), 'Hello\n\n world\n');
  assert.equal(res.focusKey, res.blocks[1].key);
  assert.equal(res.caret, 0);

  // bullet split keeps the list type
  blocks = parseBlocks('- one\n- two\n');
  res = splitBlock(blocks, blocks[0].key, 3);
  assert.deepEqual(res.blocks.map((b) => b.type), ['bullet', 'bullet', 'bullet']);
  assert.equal(serializeBlocks(res.blocks), '- one\n- \n- two\n');

  // ordered split at the end inserts the next number and renumbers followers
  blocks = parseBlocks('1. one\n2. two\n');
  res = splitBlock(blocks, blocks[0].key, 3);
  assert.deepEqual(res.blocks.map((b) => b.marker), ['1', '2', '3']);
  assert.equal(serializeBlocks(res.blocks), '1. one\n2. \n3. two\n');

  // heading split opens a paragraph below
  blocks = parseBlocks('# title\n');
  res = splitBlock(blocks, blocks[0].key, 5);
  assert.deepEqual(res.blocks.map((b) => b.type), ['h1', 'paragraph']);

  // Backspace at start merges into a compatible previous block, caret at the seam
  blocks = parseBlocks('Hello\n\nworld\n');
  const merge = mergeBlockBack(blocks, blocks[1].key);
  assert.equal(merge.changed, true);
  assert.equal(serializeBlocks(merge.blocks), 'Helloworld\n');
  assert.equal(merge.caret, 5);

  // Backspace on an empty block deletes it and focuses the previous block's end
  blocks = parseBlocks('One\n\nTwo\n');
  const empty = createBlock('paragraph', '');
  const withEmpty = [...blocks.slice(0, 1), empty, blocks[1]];
  const del = mergeBlockBack(withEmpty, empty.key);
  assert.equal(del.blocks.length, 2);
  assert.equal(del.focusKey, blocks[0].key);
  assert.equal(del.caret, 3);

  // Cannot merge into a heading or a code block; the no-op keeps the keys
  blocks = parseBlocks('# title\n\ntext\n');
  const noMerge = mergeBlockBack(blocks, blocks[1].key);
  assert.equal(noMerge.changed, false);
  assert.equal(noMerge.blocks.length, 2);
});

test('preview: inline tokenizer handles emphasis, code, links, images, breaks and escapes', () => {
  const tokens = parseInline('a **bold** and _it_ `code` [link](x.md) ![alt](pic.png)');
  const kinds = tokens.map((t) => t.kind);
  assert.deepEqual(kinds, ['text', 'bold', 'text', 'italic', 'text', 'code', 'text', 'link', 'text', 'image']);
  assert.deepEqual(tokens[1].children, [{ kind: 'text', text: 'bold' }]);
  assert.deepEqual(tokens[7].children, [{ kind: 'text', text: 'link' }]);
  assert.equal(tokens[7].href, 'x.md');
  assert.equal(tokens[9].alt, 'alt');
  assert.equal(tokens[9].src, 'pic.png');
  // snake_case stays literal, no italics
  assert.deepEqual(parseInline('use snake_case_name here'), [{ kind: 'text', text: 'use snake_case_name here' }]);
  // escapes are literal text
  assert.deepEqual(parseInline('\\*not italic\\*'), [{ kind: 'text', text: '*not italic*' }]);
  // nested emphasis
  const nested = parseInline('**bold _and italic_**');
  assert.equal(nested[0].kind, 'bold');
  assert.equal(nested[0].children[1].kind, 'italic');
  // newlines become line breaks
  assert.deepEqual(parseInline('a\nb').map((t) => t.kind), ['text', 'break', 'text']);
  // unsafe schemes are rejected for rendering
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,<script>'), null);
  assert.equal(safeHref('https://orbit.example'), 'https://orbit.example');
  assert.equal(safeHref('./report.pdf'), './report.pdf');
  assert.equal(safeHref('#section'), '#section');
});

test('preview: table parser reads header, alignment and rows', () => {
  const t = parseTable(['| Name | Size | Kind |', '| :--- | ---: | :---: |', '| a.png | 12 KB | image |', '| b.md | 3 KB | doc |']);
  assert.equal(t.hasHeader, true);
  assert.deepEqual(t.header, ['Name', 'Size', 'Kind']);
  assert.deepEqual(t.align, ['left', 'right', 'center']);
  assert.deepEqual(t.rows, [['a.png', '12 KB', 'image'], ['b.md', '3 KB', 'doc']]);
  const noHeader = parseTable(['| a | b |']);
  assert.equal(noHeader.hasHeader, false);
  assert.deepEqual(noHeader.rows, [['a', 'b']]);
});

test('conflict diff: distinguishes their lines from yours', () => {
  const d = diffLines('alpha\nshared\n', 'shared\nbeta\n');
  assert.deepEqual(d, [
    { kind: 'del', text: 'alpha' },
    { kind: 'same', text: 'shared' },
    { kind: 'add', text: 'beta' },
  ]);
  assert.deepEqual(diffLines('same\n', 'same\n'), [{ kind: 'same', text: 'same' }]);
});
