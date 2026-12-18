import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import {
  filesApi, editorApi, saveMarkdownKeepalive, markdownDownloadUrl,
  type FileRec, type FileVersion,
} from '../api';
import { CopyId, copyText } from '../copy-id';
import {
  Icons, OverflowMenu, Toast, Dialog, ConfirmDialog, downloadUrl,
  fileMeta, folderPathOf, fmtBytes, relTime, type ToastState,
} from '../files-common';
import {
  type Block, type BlockType, type InlineToken,
  parseBlocks, serializeBlocks, checkBasicEditable, BASIC_FALLBACK_REASON,
  createBlock, setBlockType, toggleCheck, wrapInline, splitBlock, mergeBlockBack,
  parseInline, parseTable, safeHref, isExternalHref, diffLines,
} from '../lib/markdown-edit';
import '../editor.css';

/* FileEditor — `/files/:id/edit`, the markdown editor (card 06).
 *
 * Plain markdown is canonical. Three surfaces over the same document:
 *   - Edit    the basic editor: a block model (headings, paragraphs, lists,
 *             checklists, quotes, code) with proportional typography, natural
 *             spacing, a compact formatting toolbar, native textarea keyboard /
 *             dictation / selection. Offered only when the document round-trips
 *             byte for byte; otherwise the original stays in Source (fallback).
 *   - Source  raw markdown, editable, full control.
 *   - Preview the rendered document: code blocks, tables, checklists, links and
 *             relative references to sibling images/files.
 *
 * Autosave is mandatory: debounced (2 s idle / 10 s continuous) plus flush on
 * blur, mode switch, visibility change and page hide. A local draft in
 * localStorage recovers edits after a refresh or crash. Every save carries the
 * base version id; a 409 surfaces a conflict panel — the user chooses, nothing
 * is overwritten silently. Revision history lists versions, lets you view one
 * and restore it as a new version.
 *
 * Mobile: the editor shell is pinned to the visual viewport (window.visualViewport
 * height/offsetTop CSS variables) so the formatting toolbar sits above the iOS
 * keyboard and the page does not jump. Real iOS Safari is not available on the
 * build host — browser emulation only (see evidence/markdown-editor).
 */

const IDLE_SAVE_MS = 2000;
const MAX_SAVE_MS = 10000;
const RETRY_FIRST_MS = 2000;
const RETRY_MAX_MS = 15000;
const DRAFT_PREFIX = 'orbit:editor:draft:v1:';

type Mode = 'edit' | 'source' | 'preview';
type Phase = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict';

type Draft = { content: string; baseVersionId: string; updatedAt: number };
type Conflict = {
  currentContent: string;
  currentVersionId: string;
  currentHash: string;
  mine: string;
  at: number;
};

function readDraft(fileId: string): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + fileId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.content !== 'string') return null;
    return {
      content: parsed.content,
      baseVersionId: typeof parsed.baseVersionId === 'string' ? parsed.baseVersionId : '',
      updatedAt: Number(parsed.updatedAt) || Date.now(),
    };
  } catch { return null; }
}
function writeDraft(fileId: string, draft: Draft) {
  try { localStorage.setItem(DRAFT_PREFIX + fileId, JSON.stringify(draft)); } catch { /* private mode / quota */ }
}
function clearDraft(fileId: string) {
  try { localStorage.removeItem(DRAFT_PREFIX + fileId); } catch { /* ignore */ }
}

function clockOf(ms: number): string {
  try { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return 'earlier'; }
}

function autosize(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  const h = el.scrollHeight;
  el.style.height = `${Math.max(h, 24)}px`;
}

/** Scroll the focused block into view inside the editor scroller without
 *  moving the page (mobile keyboard: the caret stays visible above the toolbar). */
function ensureVisible(el: HTMLElement) {
  const scroller = el.closest('.editor-scroll') as HTMLElement | null;
  if (!scroller) { el.scrollIntoView({ block: 'nearest' }); return; }
  const r = el.getBoundingClientRect();
  const sr = scroller.getBoundingClientRect();
  const padTop = 20;
  const padBottom = 28;
  if (r.top < sr.top + padTop) scroller.scrollTop -= sr.top + padTop - r.top;
  else if (r.bottom > sr.bottom - padBottom) scroller.scrollTop += r.bottom - (sr.bottom - padBottom);
}

function blockLabel(b: Block): string {
  switch (b.type) {
    case 'h1': case 'h2': case 'h3': case 'h4': return `Heading ${b.type[1]}`;
    case 'bullet': return 'Bulleted list item';
    case 'ordered': return 'Numbered list item';
    case 'todo': return 'Checklist item';
    case 'quote': return 'Quote';
    case 'code': return 'Code block';
    default: return 'Paragraph';
  }
}

/* ─────────────────────────────────────────────────────────── small glyphs ── */

const g = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

const EdIcon = {
  check: () => <svg viewBox="0 0 24 24" {...g} aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>,
  bulletList: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <path d="M9 6.5h11M9 12h11M9 17.5h11" />
      <circle cx="4.6" cy="6.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.6" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4.6" cy="17.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  ),
  orderedList: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <path d="M9.5 6.5h11M9.5 12h11M9.5 17.5h11" />
      <text x="2.2" y="8.6" fontSize="6.4" fontWeight="700" fill="currentColor" stroke="none" fontFamily="Inter, system-ui, sans-serif">1</text>
      <text x="2.2" y="14.1" fontSize="6.4" fontWeight="700" fill="currentColor" stroke="none" fontFamily="Inter, system-ui, sans-serif">2</text>
      <text x="2.2" y="19.6" fontSize="6.4" fontWeight="700" fill="currentColor" stroke="none" fontFamily="Inter, system-ui, sans-serif">3</text>
    </svg>
  ),
  checklist: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <rect x="3" y="5" width="6" height="6" rx="1.4" /><path d="m4.4 8 1.2 1.2L7.8 6.7" />
      <rect x="3" y="13.5" width="6" height="6" rx="1.4" /><path d="M12.5 8h8.5M12.5 16.5h8.5" />
    </svg>
  ),
  link: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <path d="M10.2 13.8a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7l-1.3 1.3" />
      <path d="M13.8 10.2a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.3-1.3" />
    </svg>
  ),
  code: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <path d="m8.5 7.5-5 4.5 5 4.5M15.5 7.5l5 4.5-5 4.5M13.4 5.5l-2.8 13" />
    </svg>
  ),
  history: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" /><path d="M4.5 5v3.5H8" /><path d="M12 8.5V12l2.6 1.7" />
    </svg>
  ),
  copy: () => (
    <svg viewBox="0 0 24 24" {...g} aria-hidden="true">
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M5.5 15.5V6a1.5 1.5 0 0 1 1.5-1.5h9.5" />
    </svg>
  ),
};

/* ────────────────────────────────────────────────────────── block editor ── */

type FocusReq = { key: string; caret: number | 'end'; select?: [number, number]; nonce: number };

function BlockList({ blocks, gen, activeKey, onChange, onActivate, activeElRef, onBlur }: {
  blocks: Block[];
  gen: number;
  activeKey: string | null;
  onChange: (next: Block[]) => void;
  onActivate: (key: string, el: HTMLTextAreaElement) => void;
  activeElRef: React.MutableRefObject<HTMLTextAreaElement | null>;
  onBlur: () => void;
}) {
  const refs = React.useRef(new Map<string, HTMLTextAreaElement>());
  const [focusReq, setFocusReq] = React.useState<FocusReq | null>(null);
  const nonceRef = React.useRef(0);
  const blocksRef = React.useRef(blocks);
  blocksRef.current = blocks;

  const requestFocus = React.useCallback((key: string, caret: number | 'end', select?: [number, number]) => {
    nonceRef.current += 1;
    setFocusReq({ key, caret, select, nonce: nonceRef.current });
  }, []);

  // Grow every textarea to its content; re-measure on layout changes.
  React.useLayoutEffect(() => {
    refs.current.forEach((el) => autosize(el));
  }, [blocks, gen]);

  React.useEffect(() => {
    const measure = () => refs.current.forEach((el) => autosize(el));
    window.addEventListener('resize', measure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', measure);
    const fonts = (document as any).fonts;
    fonts?.ready?.then(measure).catch(() => {});
    return () => {
      window.removeEventListener('resize', measure);
      vv?.removeEventListener('resize', measure);
    };
  }, []);

  React.useEffect(() => {
    if (!focusReq) return;
    const el = refs.current.get(focusReq.key);
    if (!el) return;
    el.focus({ preventScroll: true });
    const len = el.value.length;
    if (focusReq.select) el.setSelectionRange(focusReq.select[0], focusReq.select[1]);
    else if (focusReq.caret === 'end') el.setSelectionRange(len, len);
    else {
      const c = Math.max(0, Math.min(focusReq.caret, len));
      el.setSelectionRange(c, c);
    }
    autosize(el);
    ensureVisible(el);
  }, [focusReq?.nonce]);

  const change = (key: string, text: string) => {
    onChange(blocksRef.current.map((b) => (b.key === key ? { ...b, text } : b)));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>, b: Block) => {
    if ((e.nativeEvent as any).isComposing) return;
    const el = e.currentTarget;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Enter' && !e.shiftKey && !mod && !e.altKey) {
      if (b.type === 'code') return; // newlines live inside a code block
      e.preventDefault();
      if ((b.type === 'bullet' || b.type === 'ordered' || b.type === 'todo') && b.text.trim() === '') {
        onChange(setBlockType(blocksRef.current, b.key as string, b.type)); // empty item exits the list
        requestFocus(b.key as string, 0);
        return;
      }
      const at = el.selectionStart ?? b.text.length;
      const res = splitBlock(blocksRef.current, b.key as string, at);
      onChange(res.blocks);
      requestFocus(res.focusKey, res.caret);
      return;
    }
    if (e.key === 'Backspace' && !mod && !e.altKey) {
      const s = el.selectionStart ?? 0;
      const en = el.selectionEnd ?? 0;
      if (s === 0 && en === 0) {
        const res = mergeBlockBack(blocksRef.current, b.key as string);
        if (res.changed) {
          e.preventDefault();
          onChange(res.blocks);
          if (res.focusKey) requestFocus(res.focusKey, res.caret ?? 'end');
        } else if (res.focusKey && res.focusKey !== b.key) {
          requestFocus(res.focusKey, res.caret ?? 'end');
        }
      }
      return;
    }
    if (e.key === 'ArrowUp' && !mod && !e.shiftKey && !e.altKey) {
      const idx = blocksRef.current.findIndex((x) => x.key === b.key);
      if (idx > 0 && (el.selectionStart ?? 0) === 0 && (el.selectionEnd ?? 0) === 0) {
        e.preventDefault();
        requestFocus(blocksRef.current[idx - 1].key as string, 'end');
      }
      return;
    }
    if (e.key === 'ArrowDown' && !mod && !e.shiftKey && !e.altKey) {
      const idx = blocksRef.current.findIndex((x) => x.key === b.key);
      if (idx >= 0 && idx < blocksRef.current.length - 1 && el.selectionStart === b.text.length && el.selectionEnd === b.text.length) {
        e.preventDefault();
        requestFocus(blocksRef.current[idx + 1].key as string, 0);
      }
    }
  };

  return (
    <>
      {blocks.map((b, i) => (
        <div
          key={`${b.key}-${gen}`}
          className={`ed-block ed-block--${b.type}${activeKey === b.key ? ' is-active' : ''}`}
          data-block-key={b.key}
          data-type={b.type}
        >
          {b.type === 'todo' ? (
            <button
              type="button"
              role="checkbox"
              aria-checked={Boolean(b.checked)}
              aria-label={b.checked ? 'Mark item as not done' : 'Mark item as done'}
              className={`ed-check${b.checked ? ' is-checked' : ''}`}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => onChange(toggleCheck(blocksRef.current, b.key as string))}
            >
              {b.checked ? <EdIcon.check /> : null}
            </button>
          ) : b.type === 'bullet' ? (
            <span className="ed-mark ed-mark--dot" aria-hidden="true">•</span>
          ) : b.type === 'ordered' ? (
            <span className="ed-mark ed-mark--num" aria-hidden="true">{b.marker || '1'}.</span>
          ) : null}
          <textarea
            ref={(el) => {
              if (el) refs.current.set(b.key as string, el);
              else refs.current.delete(b.key as string);
            }}
            className="ed-input"
            aria-label={`${blockLabel(b)} (block ${i + 1} of ${blocks.length})`}
            placeholder={blocks.length === 1 && b.text === '' ? 'Start writing…' : undefined}
            value={b.text}
            rows={1}
            spellCheck
            autoCapitalize="sentences"
            autoCorrect="on"
            onChange={(e) => change(b.key as string, e.target.value)}
            onKeyDown={(e) => onKeyDown(e, b)}
            onFocus={(e) => onActivate(b.key as string, e.currentTarget)}
            onBlur={onBlur}
            onInput={(e) => autosize(e.currentTarget)}
          />
        </div>
      ))}
    </>
  );
}

/* ───────────────────────────────────────────────────────────── source pane ── */

function SourcePane({ value, onChange, onBlur }: {
  value: string;
  onChange: (next: string) => void;
  onBlur: () => void;
}) {
  const ref = React.useRef<HTMLTextAreaElement | null>(null);
  React.useLayoutEffect(() => { if (ref.current) autosize(ref.current); }, [value]);
  return (
    <div className="ed-source">
      <textarea
        ref={ref}
        className="files-raw ed-source-input"
        aria-label="Markdown source"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={value}
        onChange={(e) => { onChange(e.target.value); autosize(e.currentTarget); }}
        onBlur={onBlur}
      />
    </div>
  );
}

/* ──────────────────────────────────────────────────────────── preview pane ── */

type Resolved = { href: string | null; external: boolean; missing: boolean; file?: FileRec; raw: string };
type ResolveRef = (raw: string) => Resolved;

function PreviewInline({ tokens, resolve }: { tokens: InlineToken[]; resolve: ResolveRef }) {
  return (
    <>
      {tokens.map((t, i) => {
        switch (t.kind) {
          case 'text': return <React.Fragment key={i}>{t.text}</React.Fragment>;
          case 'break': return <br key={i} />;
          case 'bold': return <strong key={i}><PreviewInline tokens={t.children} resolve={resolve} /></strong>;
          case 'italic': return <em key={i}><PreviewInline tokens={t.children} resolve={resolve} /></em>;
          case 'strike': return <s key={i}><PreviewInline tokens={t.children} resolve={resolve} /></s>;
          case 'code': return <code key={i} className="ed-inline-code">{t.text}</code>;
          case 'link': {
            const r = resolve(t.href);
            if (r.href === null) {
              return (
                <span key={i} className="ed-unresolved" title={r.missing ? 'That file isn’t in this folder' : 'Link blocked for safety'}>
                  <PreviewInline tokens={t.children} resolve={resolve} />
                </span>
              );
            }
            return (
              <a key={i} href={r.href} {...(r.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
                <PreviewInline tokens={t.children} resolve={resolve} />
              </a>
            );
          }
          case 'image': {
            const r = resolve(t.src);
            const src = r.file ? filesApi.contentUrl(r.file.id) : r.href;
            if (!src || (!r.external && r.file && r.file.file_kind !== 'image')) {
              return <span key={i} className="ed-unresolved" title={r.missing ? 'That image isn’t in this folder' : 'Image blocked for safety'}>[{t.alt || 'image'}]</span>;
            }
            return <img key={i} src={src} alt={t.alt} loading="lazy" className="ed-preview-img" />;
          }
          default: return null;
        }
      })}
    </>
  );
}

function PreviewBlock({ block, resolve }: { block: Block; resolve: ResolveRef }) {
  const inline = (text: string) => <PreviewInline tokens={parseInline(text)} resolve={resolve} />;
  switch (block.type) {
    case 'h1': return <h1>{inline(block.text)}</h1>;
    case 'h2': return <h2>{inline(block.text)}</h2>;
    case 'h3': return <h3>{inline(block.text)}</h3>;
    case 'h4': return <h4>{inline(block.text)}</h4>;
    case 'paragraph': return <p>{inline(block.text)}</p>;
    case 'quote': return <blockquote>{inline(block.text)}</blockquote>;
    case 'code': return (
      <pre className="ed-pre"><code className={block.lang ? `language-${block.lang}` : undefined}>{block.text}</code></pre>
    );
    case 'hr': return <hr />;
    case 'table': {
      const t = parseTable(block.rows || block.text.split('\n'));
      const styleFor = (i: number): React.CSSProperties | undefined => {
        const a = t.align[i];
        return a ? { textAlign: a } : undefined;
      };
      return (
        <div className="ed-table-wrap">
          <table className="ed-table">
            {t.hasHeader && (
              <thead><tr>{t.header.map((c, i) => <th key={i} style={styleFor(i)}>{inline(c)}</th>)}</tr></thead>
            )}
            <tbody>
              {t.rows.map((row, ri) => (
                <tr key={ri}>{row.map((c, ci) => <td key={ci} style={styleFor(ci)}>{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case 'bullet': case 'ordered': case 'todo': return null; // grouped by the caller
    default: return null;
  }
}

function PreviewPane({ text, resolve }: { text: string; resolve: ResolveRef }) {
  const blocks = React.useMemo(() => parseBlocks(text), [text]);
  if (!text.trim()) return <p className="editor-empty">Nothing to preview yet — start writing in Edit or Source.</p>;
  const out: React.ReactNode[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    const isList = b.type === 'bullet' || b.type === 'ordered' || b.type === 'todo';
    if (!isList) {
      out.push(<PreviewBlock key={`b-${i}`} block={b} resolve={resolve} />);
      i += 1;
      continue;
    }
    const ordered = b.type === 'ordered';
    const start = ordered ? Number(b.marker) || 1 : undefined;
    const items: React.ReactNode[] = [];
    let j = i;
    while (j < blocks.length && (blocks[j].type === 'bullet' || blocks[j].type === 'ordered' || blocks[j].type === 'todo')) {
      const item = blocks[j];
      items.push(
        <li key={`li-${j}`} className={item.type === 'todo' ? 'ed-task' : undefined}>
          {item.type === 'todo' && (
            <input type="checkbox" checked={Boolean(item.checked)} readOnly tabIndex={-1} aria-label={item.checked ? 'Done' : 'Not done'} />
          )}
          <PreviewInline tokens={parseInline(item.text)} resolve={resolve} />
        </li>,
      );
      j += 1;
    }
    const Tag: any = ordered ? 'ol' : 'ul';
    out.push(<Tag key={`l-${i}`} start={start}>{items}</Tag>);
    i = j;
  }
  return <article className="ed-preview" aria-label="Rendered preview">{out}</article>;
}

/* ────────────────────────────────────────────────────── revision history ── */

function RevisionDialog({ fileId, currentVersionId, onClose, onRestored }: {
  fileId: string;
  currentVersionId: string | null;
  onClose: () => void;
  onRestored: (res: { file: FileRec; version: FileVersion }, content: string, fromVersion: number) => void;
}) {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['revisions', fileId],
    queryFn: () => editorApi.revisions(fileId, { limit: 50 }),
    retry: false,
  });
  const [selected, setSelected] = React.useState<string | null>(null);
  const detail = useQuery({
    queryKey: ['revision', fileId, selected],
    queryFn: () => editorApi.revision(fileId, selected as string),
    enabled: !!selected,
    retry: false,
  });
  const [confirm, setConfirm] = React.useState<{ version: FileVersion; content: string } | null>(null);
  const [restoring, setRestoring] = React.useState(false);
  const [error, setError] = React.useState('');

  const revisions: FileVersion[] = list.data?.revisions || [];
  const selectedMeta = revisions.find((r) => r.id === selected) || detail.data?.version || null;
  const selectedContent = typeof detail.data?.content === 'string' ? detail.data.content : '';

  // Default to the current version so the panel opens with something to read.
  React.useEffect(() => {
    if (!selected && revisions.length) setSelected(revisions[0].id);
  }, [revisions, selected]);

  const restore = async () => {
    if (!confirm || restoring) return;
    setRestoring(true);
    setError('');
    try {
      const res = await editorApi.saveMarkdown(fileId, {
        content: confirm.content,
        base_version_id: currentVersionId || undefined,
        source: 'edit',
      });
      qc.invalidateQueries({ queryKey: ['revisions', fileId] });
      qc.invalidateQueries({ queryKey: ['revision', fileId] });
      setSelected(res.version.id);
      onRestored(res, confirm.content, confirm.version.version);
    } catch (e: any) {
      setError(e?.status === 409
        ? 'This file changed elsewhere while history was open. Close history, resolve the conflict, then try again.'
        : `Couldn’t restore that version (${e?.message || 'error'}).`);
    } finally {
      setRestoring(false);
      setConfirm(null);
    }
  };

  return (
    <>
      <Dialog title="Revision history" onClose={onClose} labelledBy="editor-history-title">
        <div className="files-dlg-body editor-history">
          {list.isLoading && <p className="files-note">Loading revisions…</p>}
          {list.error && <p className="files-err" role="alert">Couldn’t load revisions ({(list.error as any)?.message || 'error'}).</p>}
          {revisions.length > 0 && (
            <ul className="editor-rev-list" aria-label="Revisions">
              {revisions.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    className={`editor-rev-row${selected === r.id ? ' is-on' : ''}`}
                    aria-current={selected === r.id ? 'true' : undefined}
                    onClick={() => { setSelected(r.id); setError(''); }}
                  >
                    <span className="editor-rev-ver">
                      Version {r.version}
                      {r.id === currentVersionId ? <span className="editor-rev-badge">Current</span> : null}
                    </span>
                    <span className="editor-rev-meta">
                      {r.source === 'agent' ? 'Agent' : r.source === 'upload' ? 'Uploaded' : 'Edited'}
                      {r.actor ? ` · ${r.actor}` : ''} · {relTime(r.created_at)} · {fmtBytes(r.size)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {selected && (
            <div className="editor-rev-view">
              <div className="editor-rev-viewhead">
                <span>
                  {selectedMeta ? `Version ${selectedMeta.version}` : 'Version'} — read only
                  {selected === currentVersionId ? ' (current)' : ''}
                </span>
                <span className="editor-rev-hash">{selectedMeta ? `${selectedMeta.content_hash.slice(0, 10)}…` : ''}</span>
              </div>
              {detail.isLoading ? (
                <p className="files-note">Loading version…</p>
              ) : detail.error ? (
                <p className="files-err" role="alert">Couldn’t load that version.</p>
              ) : (
                <pre className="files-raw editor-rev-content" aria-label="Selected version content">{selectedContent || '(empty file)'}</pre>
              )}
            </div>
          )}
          {error && <p className="files-err" role="alert">{error}</p>}
          <div className="files-dlg-actions">
            <button type="button" className="files-btn" onClick={onClose}>Close</button>
            <button
              type="button"
              className="files-btn primary"
              disabled={!selected || selected === currentVersionId || detail.isLoading || !!detail.error || restoring || !!error}
              onClick={() => selectedMeta && setConfirm({ version: selectedMeta, content: selectedContent })}
            >
              Restore this version
            </button>
          </div>
        </div>
      </Dialog>
      {confirm && (
        <ConfirmDialog
          title={`Restore version ${confirm.version.version}?`}
          body={<div className="files-dlg-text"><p>The file gets a new version with this content. Your current version stays in history.</p><p>Unsaved edits in the editor will be replaced.</p></div>}
          confirmLabel="Restore"
          busy={restoring}
          onCancel={() => setConfirm(null)}
          onConfirm={restore}
        />
      )}
    </>
  );
}

/* ────────────────────────────────────────────────────────────── the editor ── */

export default function FileEditor() {
  const { id = '' } = useParams();
  const qc = useQueryClient();

  const [load, setLoad] = React.useState<{ status: 'loading' | 'ready' | 'notfound' | 'error'; message?: string }>({ status: 'loading' });
  const [file, setFile] = React.useState<FileRec | null>(null);
  const [currentVersionId, setCurrentVersionId] = React.useState<string | null>(null);

  const [docText, setDocText] = React.useState('');
  const [blocks, setBlocks] = React.useState<Block[]>([]);
  const [gen, setGen] = React.useState(0);
  const [mode, setMode] = React.useState<Mode>('edit');
  const [fallbackReason, setFallbackReason] = React.useState<string | null>(null);
  const [activeKey, setActiveKey] = React.useState<string | null>(null);

  const [phase, setPhase] = React.useState<Phase>('saved');
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [recovered, setRecovered] = React.useState<{ at: number } | null>(null);
  const [conflict, setConflict] = React.useState<Conflict | null>(null);
  const [busy, setBusy] = React.useState<'' | 'keep' | 'history'>('');
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [toast, setToast] = React.useState<ToastState>(null);
  const [, setTick] = React.useState(0);

  // Mutable mirrors read by timers / listeners / toolbar handlers.
  const docRef = React.useRef('');
  const blocksRef = React.useRef<Block[]>([]);
  const savedTextRef = React.useRef('');
  const savedVersionRef = React.useRef('');
  const savedHashRef = React.useRef('');
  const savedAtRef = React.useRef<number | null>(null);
  const dirtyRef = React.useRef(false);
  const savingRef = React.useRef(false);
  const pendingRef = React.useRef(false);
  const conflictRef = React.useRef<Conflict | null>(null);
  const idleTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelayRef = React.useRef(RETRY_FIRST_MS);
  const activeElRef = React.useRef<HTMLTextAreaElement | null>(null);
  const activeKeyRef = React.useRef<string | null>(null);
  const loadedIdRef = React.useRef<string>('');
  const runSaveRef = React.useRef<() => Promise<void>>(async () => {});
  const modeRef = React.useRef<Mode>('edit');
  modeRef.current = mode;

  const clearTimers = React.useCallback(() => {
    if (idleTimer.current) { clearTimeout(idleTimer.current); idleTimer.current = null; }
    if (maxTimer.current) { clearTimeout(maxTimer.current); maxTimer.current = null; }
    if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null; }
  }, []);

  const scheduleSave = React.useCallback(() => {
    if (conflictRef.current) return;
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => { idleTimer.current = null; void runSaveRef.current(); }, IDLE_SAVE_MS);
    if (!maxTimer.current) {
      maxTimer.current = setTimeout(() => { maxTimer.current = null; void runSaveRef.current(); }, MAX_SAVE_MS);
    }
  }, []);

  const scheduleRetry = React.useCallback(() => {
    if (retryTimer.current) return;
    const delay = retryDelayRef.current;
    retryDelayRef.current = Math.min(delay * 2, RETRY_MAX_MS);
    retryTimer.current = setTimeout(() => { retryTimer.current = null; void runSaveRef.current(); }, delay);
  }, []);

  const runSave = React.useCallback(async () => {
    if (idleTimer.current) { clearTimeout(idleTimer.current); idleTimer.current = null; }
    if (maxTimer.current) { clearTimeout(maxTimer.current); maxTimer.current = null; }
    if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null; }
    if (!id || loadedIdRef.current !== id) return;
    if (conflictRef.current) return;
    if (savingRef.current) { pendingRef.current = true; return; }
    const text = docRef.current;
    if (text === savedTextRef.current) {
      if (!conflictRef.current) { dirtyRef.current = false; setPhase('saved'); }
      return;
    }
    savingRef.current = true;
    setPhase('saving');
    try {
      const res = await editorApi.saveMarkdown(id, { content: text, base_version_id: savedVersionRef.current, source: 'edit' });
      savedTextRef.current = text;
      savedVersionRef.current = res.version.id;
      savedHashRef.current = res.version.content_hash;
      savedAtRef.current = Date.now();
      retryDelayRef.current = RETRY_FIRST_MS;
      setFile(res.file);
      setCurrentVersionId(res.version.id);
      setSavedAt(savedAtRef.current);
      qc.invalidateQueries({ queryKey: ['revisions', id] });
      qc.invalidateQueries({ queryKey: ['folder', res.file.folder_id || 'root'] });
      qc.invalidateQueries({ queryKey: ['files'] });
      if (docRef.current === text) {
        dirtyRef.current = false;
        clearDraft(id);
        setPhase('saved');
        setRecovered(null);
      } else {
        setPhase('dirty');
        scheduleSave();
      }
    } catch (e: any) {
      if (e?.status === 409 && e?.body?.error === 'conflict') {
        const c: Conflict = {
          currentContent: typeof e.body.current_content === 'string' ? e.body.current_content : '',
          currentVersionId: String(e.body.current_version_id || ''),
          currentHash: String(e.body.current_content_hash || ''),
          mine: docRef.current,
          at: Date.now(),
        };
        conflictRef.current = c;
        setConflict(c);
        setPhase('conflict');
      } else {
        setPhase('error');
        scheduleRetry();
      }
    } finally {
      savingRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        if (dirtyRef.current && !conflictRef.current) scheduleSave();
      }
    }
  }, [id, qc, scheduleSave, scheduleRetry]);
  runSaveRef.current = runSave;

  const markDirty = React.useCallback((next: string) => {
    if (docRef.current === next) return;
    docRef.current = next;
    setDocText(next);
    const changed = next !== savedTextRef.current;
    dirtyRef.current = changed;
    if (!changed) {
      clearDraft(id);
      if (!conflictRef.current) setPhase('saved');
      return;
    }
    writeDraft(id, { content: next, baseVersionId: savedVersionRef.current, updatedAt: Date.now() });
    if (conflictRef.current) return;
    setPhase('dirty');
    scheduleSave();
  }, [id, scheduleSave]);

  const commitBlocks = React.useCallback((next: Block[]) => {
    blocksRef.current = next;
    setBlocks(next);
    markDirty(serializeBlocks(next));
  }, [markDirty]);

  /* ── load the file + reconcile with any local draft ── */
  React.useEffect(() => {
    let cancelled = false;
    loadedIdRef.current = '';
    clearTimers();
    savingRef.current = false;
    pendingRef.current = false;
    conflictRef.current = null;
    retryDelayRef.current = RETRY_FIRST_MS;
    setLoad({ status: 'loading' });
    setFile(null);
    setCurrentVersionId(null);
    setConflict(null);
    setRecovered(null);
    setHistoryOpen(false);
    setSavedAt(null);
    setFallbackReason(null);
    setActiveKey(null);
    activeElRef.current = null;
    activeKeyRef.current = null;
    dirtyRef.current = false;
    (async () => {
      try {
        const meta = await filesApi.file(id);
        if (cancelled) return;
        setFile(meta.file);
        setCurrentVersionId(meta.file.current_version_id || null);
        if (!meta.file.text) { setLoad({ status: 'ready' }); return; }
        const serverText = await filesApi.fileText(id);
        if (cancelled) return;
        savedTextRef.current = serverText;
        savedVersionRef.current = meta.file.current_version_id || '';
        savedHashRef.current = meta.file.content_hash || '';
        savedAtRef.current = null;
        loadedIdRef.current = id;

        const draft = readDraft(id);
        const check = checkBasicEditable(serverText);
        let startText = serverText;

        if (draft && draft.content !== serverText) {
          startText = draft.content;
          docRef.current = draft.content;
          setDocText(draft.content);
          const parsed = parseBlocks(draft.content);
          const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
          blocksRef.current = nextBlocks;
          setBlocks(nextBlocks);
          setGen((n) => n + 1);
          setRecovered({ at: draft.updatedAt || Date.now() });
          if (draft.baseVersionId && meta.file.current_version_id && draft.baseVersionId !== meta.file.current_version_id) {
            const c: Conflict = {
              currentContent: serverText,
              currentVersionId: meta.file.current_version_id || '',
              currentHash: meta.file.content_hash || '',
              mine: draft.content,
              at: Date.now(),
            };
            conflictRef.current = c;
            setConflict(c);
            setPhase('conflict');
          } else {
            dirtyRef.current = true;
            setPhase('dirty');
            scheduleSave();
          }
        } else {
          if (draft) clearDraft(id);
          docRef.current = serverText;
          setDocText(serverText);
          const parsed = parseBlocks(serverText);
          const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
          blocksRef.current = nextBlocks;
          setBlocks(nextBlocks);
          setGen((n) => n + 1);
          setPhase('saved');
        }

        // Open in the basic editor when the document round-trips; otherwise keep
        // the original in Source and explain (safe fallback).
        const startCheck = checkBasicEditable(startText);
        if (startCheck.ok) {
          setMode('edit');
          setFallbackReason(null);
        } else {
          setMode('source');
          setFallbackReason(startCheck.reason || 'syntax');
        }
        setLoad({ status: 'ready' });
      } catch (e: any) {
        if (cancelled) return;
        if (e?.status === 404) setLoad({ status: 'notfound' });
        else setLoad({ status: 'error', message: e?.message || 'error' });
      }
    })();
    return () => { cancelled = true; };
  }, [id, clearTimers, scheduleSave]);

  /* ── body class: hide the global masthead/dock while editing on mobile ── */
  React.useEffect(() => {
    const isText = !!file && file.text;
    const on = isText && load.status === 'ready';
    if (on) document.body.classList.add('editor-open');
    else document.body.classList.remove('editor-open');
    return () => { document.body.classList.remove('editor-open'); };
  }, [file, load.status]);

  /* ── visualViewport → CSS vars so the mobile shell tracks the keyboard ── */
  React.useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const vv = window.visualViewport;
      if (!vv) { root.style.removeProperty('--vv-height'); root.style.removeProperty('--vv-top'); return; }
      root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
      root.style.setProperty('--vv-top', `${Math.round(vv.offsetTop)}px`);
    };
    apply();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', apply);
    vv?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    return () => {
      vv?.removeEventListener('resize', apply);
      vv?.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      root.style.removeProperty('--vv-height');
      root.style.removeProperty('--vv-top');
    };
  }, []);

  /* ── flush on app switch / page hide / unmount ── */
  React.useEffect(() => {
    const flushKeepalive = () => {
      if (!dirtyRef.current || conflictRef.current || loadedIdRef.current !== id) return;
      saveMarkdownKeepalive(id, { content: docRef.current, base_version_id: savedVersionRef.current, source: 'edit' });
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushKeepalive(); };
    const onPageHide = () => flushKeepalive();
    const onBlur = () => { if (dirtyRef.current && !conflictRef.current) void runSaveRef.current(); };
    const onOnline = () => { if (dirtyRef.current && !conflictRef.current) { retryDelayRef.current = RETRY_FIRST_MS; void runSaveRef.current(); } };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('blur', onBlur);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('online', onOnline);
      clearTimers();
      flushKeepalive();
    };
  }, [id, clearTimers]);

  /* ── re-render every 20s so "Saved · 2 min ago" stays truthful ── */
  React.useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 20000);
    return () => clearInterval(t);
  }, []);

  /* ── sibling files for resolving relative references in Preview ── */
  const isTextFile = !!file && file.text;
  const folderQuery = useQuery({
    queryKey: ['folder-contents', file?.folder_id || 'root'],
    queryFn: () => filesApi.contents(file?.folder_id ?? null, { limit: 100 }),
    enabled: isTextFile,
    retry: false,
  });

  const resolveRef = React.useCallback((raw: string): Resolved => {
    const safe = safeHref(raw);
    if (!safe) return { href: null, external: false, missing: false, raw };
    if (isExternalHref(safe) || safe.startsWith('#') || safe.startsWith('/')) {
      return { href: safe, external: isExternalHref(safe), missing: false, raw: safe };
    }
    const name = safe.replace(/^\.\//, '').split('#')[0].split('?')[0];
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* keep raw */ }
    const siblings = folderQuery.data?.files || [];
    const hit = siblings.find((f) => f.filename.toLowerCase() === decoded.toLowerCase());
    if (!hit) return { href: null, external: false, missing: true, raw: safe };
    if (hit.file_kind === 'image') return { href: filesApi.contentUrl(hit.id), external: false, missing: false, file: hit, raw: safe };
    if (hit.text) return { href: `/files/${encodeURIComponent(hit.id)}/edit`, external: false, missing: false, file: hit, raw: safe };
    return { href: filesApi.contentUrl(hit.id), external: false, missing: false, file: hit, raw: safe };
  }, [folderQuery.data]);

  /* ── actions ── */
  const switchMode = (next: Mode) => {
    if (next === mode || load.status !== 'ready' || !isTextFile) return;
    if (dirtyRef.current && !conflictRef.current) void runSaveRef.current();
    if (next === 'edit') {
      const check = checkBasicEditable(docRef.current);
      if (!check.ok) {
        setFallbackReason(check.reason || 'syntax');
        setMode('source');
        return;
      }
      setFallbackReason(null);
      const parsed = parseBlocks(docRef.current);
      const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
      blocksRef.current = nextBlocks;
      setBlocks(nextBlocks);
      setGen((n) => n + 1);
      setMode('edit');
      return;
    }
    setMode(next);
  };

  const activateBlock = (key: string, el: HTMLTextAreaElement) => {
    activeKeyRef.current = key;
    activeElRef.current = el;
    setActiveKey(key);
  };

  const applyBlock = (type: BlockType) => {
    if (mode !== 'edit') return;
    const key = activeKeyRef.current || blocksRef.current[0]?.key;
    if (!key) return;
    commitBlocks(setBlockType(blocksRef.current, key, type));
  };

  const applyInline = (kind: 'bold' | 'italic' | 'code' | 'link') => {
    if (mode !== 'edit') return;
    const key = activeKeyRef.current || blocksRef.current[0]?.key;
    if (!key) return;
    const block = blocksRef.current.find((b) => b.key === key);
    if (!block) return;
    const el = activeElRef.current;
    const start = el ? (el.selectionStart ?? block.text.length) : block.text.length;
    const end = el ? (el.selectionEnd ?? start) : start;
    const res = wrapInline(block.text, start, end, kind);
    commitBlocks(blocksRef.current.map((b) => (b.key === key ? { ...b, text: res.text } : b)));
    window.requestAnimationFrame(() => {
      const target = activeElRef.current
        || document.querySelector<HTMLTextAreaElement>(`.ed-block[data-block-key="${key}"] textarea`);
      if (!target) return;
      target.focus({ preventScroll: true });
      target.setSelectionRange(res.start, res.end);
      activeKeyRef.current = key;
      activeElRef.current = target;
    });
  };

  const copyMarkdown = async () => {
    try {
      await copyText(docRef.current);
      setToast({ message: 'Markdown copied' });
    } catch {
      setToast({ message: 'Couldn’t copy — select and copy instead' });
    }
  };

  const downloadMarkdown = async () => {
    if (dirtyRef.current && !conflictRef.current) await runSaveRef.current();
    if (file) downloadUrl(markdownDownloadUrl(file.id), file.filename);
  };

  const discardRecovery = () => {
    clearTimers();
    docRef.current = savedTextRef.current;
    setDocText(savedTextRef.current);
    dirtyRef.current = false;
    clearDraft(id);
    const parsed = parseBlocks(savedTextRef.current);
    const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
    blocksRef.current = nextBlocks;
    setBlocks(nextBlocks);
    setGen((n) => n + 1);
    setRecovered(null);
    if (!conflictRef.current) setPhase('saved');
  };

  const keepMine = async () => {
    const c = conflictRef.current;
    if (!c || busy === 'keep') return;
    setBusy('keep');
    try {
      const content = docRef.current;
      const res = await editorApi.saveMarkdown(id, { content, base_version_id: c.currentVersionId, source: 'edit' });
      savedTextRef.current = content;
      savedVersionRef.current = res.version.id;
      savedHashRef.current = res.version.content_hash;
      savedAtRef.current = Date.now();
      setSavedAt(savedAtRef.current);
      dirtyRef.current = false;
      clearDraft(id);
      setFile(res.file);
      setCurrentVersionId(res.version.id);
      conflictRef.current = null;
      setConflict(null);
      setRecovered(null);
      setPhase('saved');
      retryDelayRef.current = RETRY_FIRST_MS;
      qc.invalidateQueries({ queryKey: ['revisions', id] });
      qc.invalidateQueries({ queryKey: ['files'] });
      setToast({ message: `Saved your version as version ${res.version.version}` });
    } catch (e: any) {
      if (e?.status === 409 && e?.body?.error === 'conflict') {
        const c2: Conflict = {
          currentContent: typeof e.body.current_content === 'string' ? e.body.current_content : '',
          currentVersionId: String(e.body.current_version_id || ''),
          currentHash: String(e.body.current_content_hash || ''),
          mine: docRef.current,
          at: Date.now(),
        };
        conflictRef.current = c2;
        setConflict(c2);
        setToast({ message: 'The file changed again — conflict refreshed' });
      } else {
        setToast({ message: `Couldn’t save (${e?.message || 'error'})` });
      }
    } finally {
      setBusy('');
    }
  };

  const useTheirs = () => {
    const c = conflictRef.current;
    if (!c) return;
    clearTimers();
    savedTextRef.current = c.currentContent;
    savedVersionRef.current = c.currentVersionId;
    savedHashRef.current = c.currentHash;
    savedAtRef.current = Date.now();
    setSavedAt(savedAtRef.current);
    docRef.current = c.currentContent;
    setDocText(c.currentContent);
    dirtyRef.current = false;
    clearDraft(id);
    const parsed = parseBlocks(c.currentContent);
    const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
    blocksRef.current = nextBlocks;
    setBlocks(nextBlocks);
    setGen((n) => n + 1);
    conflictRef.current = null;
    setConflict(null);
    setRecovered(null);
    setCurrentVersionId(c.currentVersionId);
    setPhase('saved');
    setToast({ message: 'Using the latest version' });
    filesApi.file(id).then((r) => setFile(r.file)).catch(() => {});
    qc.invalidateQueries({ queryKey: ['files'] });
  };

  const downloadMine = () => {
    try {
      const blob = new Blob([docRef.current], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const name = (file?.filename || 'draft.md').replace(/(\.(md|markdown|txt))?$/i, '') + ' — my conflict draft.md';
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      requestAnimationFrame(() => { a.remove(); URL.revokeObjectURL(url); });
    } catch { setToast({ message: 'Couldn’t prepare the draft download' }); }
  };

  const onRestored = (res: { file: FileRec; version: FileVersion }, content: string, fromVersion: number) => {
    clearTimers();
    savedTextRef.current = content;
    savedVersionRef.current = res.version.id;
    savedHashRef.current = res.version.content_hash;
    savedAtRef.current = Date.now();
    setSavedAt(savedAtRef.current);
    docRef.current = content;
    setDocText(content);
    dirtyRef.current = false;
    clearDraft(id);
    const parsed = parseBlocks(content);
    const nextBlocks = parsed.length ? parsed : [createBlock('paragraph', '')];
    blocksRef.current = nextBlocks;
    setBlocks(nextBlocks);
    setGen((n) => n + 1);
    conflictRef.current = null;
    setConflict(null);
    setRecovered(null);
    setFile(res.file);
    setCurrentVersionId(res.version.id);
    setPhase('saved');
    const check = checkBasicEditable(content);
    if (!check.ok && modeRef.current === 'edit') { setMode('source'); setFallbackReason(check.reason || 'syntax'); }
    setToast({ message: `Restored version ${fromVersion} as version ${res.version.version}` });
    qc.invalidateQueries({ queryKey: ['files'] });
  };

  /* ── render: loading / not found / error ── */
  if (load.status === 'loading' && !file) {
    return <div className="files-wrap"><p className="files-note">Loading file…</p></div>;
  }
  if (load.status === 'notfound') {
    return (
      <div className="files-wrap">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb"><Link to="/files">Files</Link></nav>
          <h1>File not found</h1>
          <p className="files-sub">It may have been deleted.</p>
        </header>
        <Link className="files-btn" to="/files">Back to Files</Link>
      </div>
    );
  }
  if (load.status === 'error' || !file) {
    return (
      <div className="files-wrap">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb"><Link to="/files">Files</Link></nav>
          <h1>Couldn’t open this file</h1>
          <p className="files-sub">Try again in a moment.</p>
        </header>
        <button type="button" className="files-btn" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }

  const dir = folderPathOf(file.path);
  const back = file.folder_id ? `/files/${encodeURIComponent(file.folder_id)}` : '/files';

  /* ── non-text files: preview or download (not editable here) ── */
  if (!file.text) {
    return (
      <div className="files-wrap files-editor">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb">
            <Link to="/files">Files</Link>
            {dir ? dir.split(' / ').filter(Boolean).map((name, i) => (
              <React.Fragment key={`${name}-${i}`}>
                <span className="files-crumb-sep" aria-hidden="true">/</span>
                <span>{name}</span>
              </React.Fragment>
            )) : null}
            <span className="files-crumb-sep" aria-hidden="true">/</span>
            <span className="files-crumb-leaf" aria-current="page">{file.filename}</span>
          </nav>
          <h1>{file.filename}</h1>
          <div className="files-title-meta">
            <span>{fileMeta(file)}</span>
            <CopyId id={file.id} kind="file" className="copyid--files-head" />
          </div>
          <span className="files-rule" aria-hidden="true" />
        </header>
        <div className="files-actions">
          <Link className="files-btn" to={back}><Icons.back /> Back to folder</Link>
          <a className="files-btn" href={filesApi.contentUrl(file.id, { download: true })} download={file.filename}>
            <Icons.download /> Download
          </a>
        </div>
        {file.file_kind === 'image' ? (
          <div className="files-editor-image">
            <img src={filesApi.contentUrl(file.id)} alt={file.filename} />
            <span className="files-meta">{fmtBytes(file.size)}</span>
          </div>
        ) : (
          <div className="files-editor-binary">
            <p className="files-note">This file can’t be edited as markdown ({fmtBytes(file.size)}).</p>
            <a className="files-btn primary" href={filesApi.contentUrl(file.id)} target="_blank" rel="noopener noreferrer">Open file</a>
          </div>
        )}
      </div>
    );
  }

  /* ── status line ── */
  const savedIso = savedAt ? new Date(savedAt).toISOString() : null;
  const savedRel = savedIso ? relTime(savedIso).toLowerCase() : '';
  const statusText = phase === 'saved'
    ? (savedRel ? `Saved · ${savedRel}` : 'Saved')
    : phase === 'error' ? 'Unable to save'
    : phase === 'conflict' ? 'Conflict — review'
    : 'Saving…';

  const activeBlock = blocks.find((b) => b.key === activeKey) || null;
  const conflictDiff = conflict ? diffLines(conflict.currentContent, docText) : [];

  const overflowActions = [
    { label: 'Revision history', run: () => setHistoryOpen(true) },
    { separator: true as const },
    { label: 'Copy markdown', run: () => copyMarkdown() },
    { label: 'Download markdown', run: () => downloadMarkdown() },
    { label: 'Copy ID', run: async () => { await copyText(file.id); setToast({ message: 'File ID copied' }); } },
  ];

  return (
    <div className={`editor-shell editor-shell--${mode}`} data-testid="markdown-editor" data-mode={mode}>
      <header className="editor-top">
        <div className="editor-toprow">
          <Link className="editor-back" to={back} aria-label="Back to folder"><Icons.back /></Link>
          <div className="editor-titlewrap">
            <nav className="editor-crumbs" aria-label="Breadcrumb">
              <Link to="/files">Files</Link>
              {dir ? dir.split(' / ').filter(Boolean).map((name, i) => (
                <React.Fragment key={`${name}-${i}`}>
                  <span className="files-crumb-sep" aria-hidden="true">/</span>
                  <span>{name}</span>
                </React.Fragment>
              )) : null}
            </nav>
            <h1 className="editor-filename" title={file.filename}>{file.filename}</h1>
            <div className="editor-meta">{fileMeta(file)}</div>
          </div>
          <OverflowMenu label={`More actions for ${file.filename}`} className="editor-more" actions={overflowActions} />
        </div>
        <div className="editor-bar">
          <div className="editor-modes" role="tablist" aria-label="Editor mode">
            {(['edit', 'source', 'preview'] as Mode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={`editor-mode-btn${mode === m ? ' on' : ''}`}
                data-mode-tab={m}
                onClick={() => switchMode(m)}
              >
                {m === 'edit' ? 'Edit' : m === 'source' ? 'Source' : 'Preview'}
              </button>
            ))}
          </div>
          <span
            className={`editor-status editor-status--${phase}`}
            role="status"
            aria-live="polite"
            data-status={phase}
            data-testid="save-status"
          >
            <span className="editor-status-dot" aria-hidden="true" />
            <span className="editor-status-text">{statusText}</span>
            {phase === 'error' && (
              <button
                type="button"
                className="editor-retry"
                onClick={() => { retryDelayRef.current = RETRY_FIRST_MS; void runSaveRef.current(); }}
              >
                Retry
              </button>
            )}
          </span>
          <button type="button" className="editor-history-open" onClick={() => setHistoryOpen(true)} aria-label="Revision history">
            <EdIcon.history />
            <span>History</span>
          </button>
        </div>
      </header>

      {recovered && !conflict && (
        <div className="editor-banner editor-banner--recover" role="status">
          <span>
            <strong>Recovered unsaved edits</strong> from {clockOf(recovered.at)} — kept on this device.
          </span>
          <button type="button" className="editor-banner-btn" onClick={discardRecovery}>Discard draft</button>
        </div>
      )}

      {fallbackReason && mode === 'source' && (
        <div className="editor-banner editor-banner--fallback" role="status" data-testid="basic-fallback">
          <span>{BASIC_FALLBACK_REASON[fallbackReason] || BASIC_FALLBACK_REASON.syntax}</span>
          <button type="button" className="editor-banner-btn" onClick={() => setFallbackReason(null)}>Dismiss</button>
        </div>
      )}

      {conflict && (
        <section className="editor-conflict" role="alertdialog" aria-label="Edit conflict" data-testid="conflict-panel">
          <div className="editor-conflict-head">
            <span className="editor-conflict-icon" aria-hidden="true">!</span>
            <div className="editor-conflict-copy">
              <strong>This file changed elsewhere while you were editing.</strong>
              <p>Your edits are safe on this device. Nothing is overwritten until you choose.</p>
            </div>
          </div>
          <div className="editor-diff" aria-label="Differences: their version vs yours">
            <div className="editor-diff-head">
              <span>Their version</span>
              <span>Your version</span>
            </div>
            <ul className="editor-diff-lines">
              {conflictDiff.map((d, i) => (
                <li key={i} className={`editor-diff-line editor-diff-line--${d.kind}`}>
                  <span className="editor-diff-sign" aria-hidden="true">{d.kind === 'add' ? '+' : d.kind === 'del' ? '−' : ' '}</span>
                  <span className="editor-diff-text">{d.text || '\u00a0'}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="editor-conflict-actions">
            <button type="button" className="files-btn primary" onClick={keepMine} disabled={busy === 'keep'}>
              {busy === 'keep' ? 'Saving…' : 'Keep my version'}
            </button>
            <button type="button" className="files-btn" onClick={useTheirs} disabled={busy === 'keep'}>Use their version</button>
            <button type="button" className="files-btn" onClick={downloadMine}>Download my draft</button>
          </div>
        </section>
      )}

      <div className="editor-scroll" data-testid="editor-scroll">
        {mode === 'edit' && (
          <div className="ed-body" data-testid="basic-editor">
            <BlockList
              blocks={blocks}
              gen={gen}
              activeKey={activeKey}
              onChange={commitBlocks}
              onActivate={activateBlock}
              activeElRef={activeElRef}
              onBlur={() => { if (dirtyRef.current && !conflictRef.current) void runSaveRef.current(); }}
            />
          </div>
        )}
        {mode === 'source' && (
          <SourcePane
            value={docText}
            onChange={markDirty}
            onBlur={() => { if (dirtyRef.current && !conflictRef.current) void runSaveRef.current(); }}
          />
        )}
        {mode === 'preview' && <PreviewPane text={docText} resolve={resolveRef} />}
      </div>

      {mode === 'edit' ? (
        <footer className="editor-toolbar" role="toolbar" aria-label="Formatting" data-testid="format-toolbar">
          <button
            type="button" className="ed-tool ed-tool--h" aria-label="Heading 1" title="Heading 1"
            aria-pressed={activeBlock?.type === 'h1'} data-tool="h1"
            onPointerDown={(e) => e.preventDefault()} onClick={() => applyBlock('h1')}
          >H1</button>
          <button
            type="button" className="ed-tool ed-tool--h" aria-label="Heading 2" title="Heading 2"
            aria-pressed={activeBlock?.type === 'h2'} data-tool="h2"
            onPointerDown={(e) => e.preventDefault()} onClick={() => applyBlock('h2')}
          >H2</button>
          <span className="ed-tool-sep" aria-hidden="true" />
          <button
            type="button" className="ed-tool" aria-label="Bulleted list" title="Bulleted list"
            aria-pressed={activeBlock?.type === 'bullet'} data-tool="bullet"
            onPointerDown={(e) => e.preventDefault()} onClick={() => applyBlock('bullet')}
          ><EdIcon.bulletList /></button>
          <button
            type="button" className="ed-tool" aria-label="Numbered list" title="Numbered list"
            aria-pressed={activeBlock?.type === 'ordered'} data-tool="ordered"
            onPointerDown={(e) => e.preventDefault()} onClick={() => applyBlock('ordered')}
          ><EdIcon.orderedList /></button>
          <button
            type="button" className="ed-tool" aria-label="Checklist" title="Checklist"
            aria-pressed={activeBlock?.type === 'todo'} data-tool="todo"
            onPointerDown={(e) => e.preventDefault()} onClick={() => applyBlock('todo')}
          ><EdIcon.checklist /></button>
          <span className="ed-tool-sep" aria-hidden="true" />
          <button
            type="button" className="ed-tool ed-tool--b" aria-label="Bold" title="Bold"
            data-tool="bold" onPointerDown={(e) => e.preventDefault()} onClick={() => applyInline('bold')}
          ><strong>B</strong></button>
          <button
            type="button" className="ed-tool ed-tool--i" aria-label="Italic" title="Italic"
            data-tool="italic" onPointerDown={(e) => e.preventDefault()} onClick={() => applyInline('italic')}
          ><em>I</em></button>
          <button
            type="button" className="ed-tool" aria-label="Link" title="Link"
            data-tool="link" onPointerDown={(e) => e.preventDefault()} onClick={() => applyInline('link')}
          ><EdIcon.link /></button>
          <button
            type="button" className="ed-tool" aria-label="Inline code" title="Inline code"
            data-tool="code" onPointerDown={(e) => e.preventDefault()} onClick={() => applyInline('code')}
          ><EdIcon.code /></button>
        </footer>
      ) : (
        <footer className="editor-fixedbar" aria-label="Markdown actions">
          <button type="button" className="files-btn" onClick={() => copyMarkdown()}>
            <EdIcon.copy /> Copy markdown
          </button>
          <button type="button" className="files-btn" onClick={() => downloadMarkdown()}>
            <Icons.download /> Download .md
          </button>
        </footer>
      )}

      {historyOpen && (
        <RevisionDialog
          fileId={id}
          currentVersionId={currentVersionId}
          onClose={() => setHistoryOpen(false)}
          onRestored={onRestored}
        />
      )}

      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
