// File type table — the single source of truth for upload validation,
// inline safety and presentation kind (ARCHITECTURE.md §1.3).
//
// The `kind` derived here is a presentation hint, never authorization.

export type FileKind = 'markdown' | 'text' | 'data' | 'image' | 'pdf' | 'document' | 'binary';

export type TypeInfo = {
  kind: FileKind;
  mime: string;       // effective storage mime
  serveMime: string;  // Content-Type on download
  text: boolean;      // content stored inline in obj_file_versions.content
  inline: boolean;    // may be served with Content-Disposition: inline
};

const OCTET = 'application/octet-stream';

// Mimes that are accepted but never served inline and never kept as their own
// type (stored-XSS surface): html, svg, javascript, xhtml.
const UNSAFE_INLINE_MIMES = new Set([
  'text/html', 'image/svg+xml', 'application/javascript', 'text/javascript', 'application/xhtml+xml',
]);

const EXTENSION_MIMES: Record<string, string> = {
  md: 'text/markdown', markdown: 'text/markdown', mdx: 'text/markdown',
  txt: 'text/plain', text: 'text/plain', log: 'text/plain',
  csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MIME_TABLE: Array<{ kind: FileKind; mimes: string[]; serve: string; text: boolean; inline: boolean }> = [
  { kind: 'markdown', mimes: ['text/markdown', 'text/x-markdown'], serve: 'text/markdown; charset=utf-8', text: true, inline: true },
  { kind: 'text', mimes: ['text/plain', 'text/csv', 'text/tab-separated-values'], serve: 'text/plain; charset=utf-8', text: true, inline: true },
  { kind: 'data', mimes: ['application/json'], serve: 'application/json', text: true, inline: true },
  { kind: 'image', mimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], serve: '', text: false, inline: true },
  { kind: 'pdf', mimes: ['application/pdf'], serve: 'application/pdf', text: false, inline: true },
];

export function extensionOf(filename: string): string {
  const name = String(filename || '');
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** Normalize a client-declared MIME (`text/plain; charset=utf-8` -> `text/plain`). */
export function normalizeMime(mime: unknown): string {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

/** Client MIME when usable, else the extension map, else octet-stream. */
export function resolveUploadMime(mime: unknown, filename: string): string {
  const declared = normalizeMime(mime);
  if (declared && declared !== OCTET) return declared;
  const byExt = EXTENSION_MIMES[extensionOf(filename)];
  return byExt || OCTET;
}

export function typeInfoFor(mime: unknown, filename: string): TypeInfo {
  const resolved = resolveUploadMime(mime, filename);
  if (UNSAFE_INLINE_MIMES.has(resolved)) {
    return { kind: 'binary', mime: OCTET, serveMime: OCTET, text: false, inline: false };
  }
  for (const row of MIME_TABLE) {
    if (row.mimes.includes(resolved)) {
      const serveMime = row.kind === 'image' ? resolved : row.serve;
      return { kind: row.kind, mime: resolved, serveMime, text: row.text, inline: row.inline };
    }
  }
  if (resolved === 'application/msword' || resolved === 'application/vnd.ms-excel'
    || resolved.startsWith('application/vnd.openxmlformats-officedocument.')) {
    return { kind: 'document', mime: resolved, serveMime: resolved, text: false, inline: false };
  }
  return { kind: 'binary', mime: OCTET, serveMime: OCTET, text: false, inline: false };
}

export function isTextFileKind(kind: string): boolean {
  return kind === 'markdown' || kind === 'text' || kind === 'data';
}

const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export type SanitizeResult = { ok: true; name: string } | { ok: false; error: 'invalid_name' };

/**
 * Sanitize a client-supplied display name (ARCHITECTURE.md §4.8).
 * Strips path separators and control characters, keeps Unicode letters,
 * digits and ` . _ - ( ) [ ]`, collapses whitespace, trims dots/spaces,
 * clamps to `max`, prefixes reserved Windows device names with `_`.
 */
export function sanitizeName(raw: unknown, max = 200): SanitizeResult {
  let name = typeof raw === 'string' ? raw : '';
  // Never let a path through: keep only the last segment.
  name = name.replace(/\\/g, '/');
  const slash = name.lastIndexOf('/');
  if (slash >= 0) name = name.slice(slash + 1);
  // Remove control characters (C0 + DEL) and any character outside the allowlist.
  name = name.replace(/[\u0000-\u001f\u007f]/g, '');
  name = name.replace(/[^\p{L}\p{N} ._\-()[\]]/gu, '');
  name = name.replace(/\s+/g, ' ');
  // Trim whitespace and dots from both ends ("..", " . ", trailing dots are hostile).
  name = name.replace(/^[\s.]+|[\s.]+$/g, '');
  if (!name) return { ok: false, error: 'invalid_name' };
  // Clamp without splitting a surrogate pair.
  if (name.length > max) {
    let cut = name.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    name = cut.replace(/[\s.]+$/g, '');
  }
  if (!name) return { ok: false, error: 'invalid_name' };
  if (RESERVED_WINDOWS.test(name)) name = '_' + name;
  return { ok: true, name };
}

export function sanitizeFilename(raw: unknown): SanitizeResult {
  return sanitizeName(raw, 200);
}

export function sanitizeFolderName(raw: unknown): SanitizeResult {
  return sanitizeName(raw, 120);
}

// ---------------------------------------------------------------- paths ---

export type PathParse = { ok: true; segments: string[] } | { ok: false; error: 'invalid_path' };

const MAX_PATH_DEPTH = 12;
const MAX_SEGMENT = 120;

/**
 * Validate a path reference. Must be `/`-separated, no `..`/`.`, no empty
 * segment, no backslash, no NUL, <= 12 segments, each <= 120 chars.
 */
export function parseRefPath(raw: unknown): PathParse {
  const ref = typeof raw === 'string' ? raw.trim() : '';
  if (!ref || !ref.startsWith('/')) return { ok: false, error: 'invalid_path' };
  if (ref.includes('\\') || ref.includes('\u0000')) return { ok: false, error: 'invalid_path' };
  if (ref.length > 2000) return { ok: false, error: 'invalid_path' };
  const parts = ref.split('/').slice(1);
  if (parts.length > MAX_PATH_DEPTH) return { ok: false, error: 'invalid_path' };
  const segments: string[] = [];
  for (const part of parts) {
    if (part === '') continue; // tolerate a trailing slash only
    if (part === '.' || part === '..') return { ok: false, error: 'invalid_path' };
    if (part.includes('\u0000') || part.length > MAX_SEGMENT) return { ok: false, error: 'invalid_path' };
    segments.push(part);
  }
  // An empty path (`/`) is not a resolvable object.
  if (segments.length === 0) return { ok: false, error: 'invalid_path' };
  // Only a single trailing slash is tolerated: reject `a//b`.
  const trailingOk = ref.endsWith('/') ? ref.slice(0, -1) : ref;
  if (trailingOk.includes('//')) return { ok: false, error: 'invalid_path' };
  return { ok: true, segments };
}
