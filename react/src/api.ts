export const API = '/api/v1';

export async function api(path: string, opts: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    credentials: 'same-origin',
  });
  if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
  if (!res.ok) {
    let body: any = null;
    try { body = await res.json(); } catch {}
    throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status, body });
  }
  return res.json();
}

export type Asset = {
  id: string; filename: string; mime: string; size: number; role: string;
  state: string; provider?: string | null; include_flag?: number; instruction?: string | null;
  request_id?: string | null;
  created_at?: string;
  /** Card 07: file-backed attachments also carry their Files identity + URL. */
  file_id?: string | null; attachment_id?: string; url?: string | null;
  legacy?: boolean; legacy_asset_id?: string | null; file_kind?: string;
};
export type Action = {
  id: string; article_id: string; kind?: string; workflow?: string | null; result_kind?: string;
  text?: string; status: string; reply?: string; error?: string | null; worker?: string;
  created_at?: string; claimed_at?: string | null; completed_at?: string | null;
  attempts?: number; max_attempts?: number; revision_id?: string | null; asset_id?: string | null;
  idempotency_key?: string | null; base_revision_id?: string | null;
};
export type Revision = { id: string; number: number; sha256?: string; source?: string; created_at: string };
export type ReviewFinding = { id: string; category?: string; summary?: string; explanation?: string; anchors?: any[] };
export type Review = {
  id: string; workflow?: string; targetRevisionId?: string; targetRevisionNumber?: number;
  findingCount?: number; summary?: string; findings?: ReviewFinding[]; notes?: Record<string, string>;
  overallNote?: string; createdAt?: string;
};
export type ArtifactState = {
  article: { id: string; title: string; canonical_path?: string; created_at?: string; closed_at?: string | null };
  currentRevisionId: string; currentNumber: number; revisions: Revision[];
  events: { id: string; role: string; text: string; created_at: string; request_id?: string | null }[];
  activeRequest?: Action | null; lastRequest?: Action | null;
  reviews: Review[]; workflowResultKinds: Record<string, string>;
  masthead?: Asset | null; mastheadCandidates?: Asset[]; publication?: any;
  images: Asset[];
  /** Card 07: the artifact's canonical folder id and unified attachment list. */
  files_folder_id?: string | null;
  files?: ArtifactAttachment[];
};
export type ArtifactRow = {
  id: string; title: string; current_number?: number; updated_at?: string; closed_at?: string | null;
};
export type InboxOutcomeName = 'read' | 'work' | 'execute';
export type InboxOutcomeChoice = { outcome: InboxOutcomeName; label: string; short: string };

/** One structured action item on an Inbox item (DESIGN §3.1, D3). Stable `id`
 *  inside the item; `disposition`/`condition`/`status` are plan-only and appear
 *  only when the server provided them. */
export type InboxActionItem = {
  id: string;
  label: string;
  detail?: string;
  group?: string;
  requires?: string[];
  disposition?: 'included' | 'excluded' | 'conditional' | 'blocked';
  condition?: string;
  status?: 'pending' | 'active' | 'done' | 'failed' | 'skipped' | 'not_run';
  status_note?: string;
};
export type InboxExecution = {
  id: string; outcome: string; status: string; attempt: number; max_attempts: number;
  error?: string | null; result?: any; policy?: any; action_id?: string | null;
  created_at?: string; updated_at?: string; started_at?: string | null;
  completed_at?: string | null; retryable?: boolean;
};
export type InboxItem = {
  id: string; orbit_id: string; object_id?: string; type: 'message' | 'decision'; title: string; body: string;
  summary?: string;
  /** True when `summary` was derived from the body (no authored summary), so the
   *  UI renders one body source instead of repeating the lead. */
  summary_derived?: boolean;
  /** Normalized `details.items` (empty when the item carries none). */
  items?: InboxActionItem[];
  /** Structured items when present, else a legacy numeric `details.items`, else 0. */
  items_count?: number;
  /** True when `details.items` was a valid structured list. */
  items_valid?: boolean;
  choices: any[]; actions: any[]; instruction?: string | null;
  actionable?: boolean;
  selections?: any[]; selected_instruction?: string; status: string; folder?: string; outbox?: boolean;
  created_at?: string; submitted_at?: string | null; processed_at?: string | null;
  /** Content identity of the projection as shown; feedback attaches to this hash. */
  content_hash?: string | null;
  /** Supporting context behind the card's Details disclosure. */
  details?: any;
  label?: string;
  /** The three-outcome contract, resolved server-side. */
  outcome?: InboxOutcomeName | null;
  outcomes?: InboxOutcomeChoice[];
  read_only?: boolean;
  declared_outcome?: string | null;
  execution_proposal?: { kind?: string | null; label?: string | null; description?: string | null; reversible?: boolean; external?: boolean } | null;
  execution?: InboxExecution | null;
  work_id?: string | null;
  /** Work modes and enabled workflows this item may start, read from the registry (card 10). */
  work_options?: InboxWorkOption[];
  /** Resolved internal references (G07/G08): file/folder/artifact/work targets. */
  refs?: InboxRefView[];
};

/** One resolved Inbox reference as GET /inbox returns it. The server resolves
 *  live state and the internal route on every read; the client never builds a
 *  URL that is stored anywhere. `route` is null unless the target is available. */
export type InboxRefView = {
  kind: 'file' | 'folder' | 'artifact' | 'work';
  id: string;
  label: string;
  state: 'ok' | 'deleted' | 'expired' | 'missing';
  available: boolean;
  title: string;
  filename?: string;
  mime?: string;
  size?: number;
  file_kind?: FileKind;
  retention_class?: string;
  expires_at?: string | null;
  content_available?: boolean;
  /** On-demand retrieval (C04/C06): a durable file in the cloud that retrieves on open. */
  retrieval?: 'on_demand' | null;
  /** The one reference that speaks for the item; absent on supporting refs. */
  primary?: boolean;
  route: string | null;
};
export type ContentNote = {
  slug: string; title: string; description?: string; category: string; pubDate: string;
  body: string; minutes: number;
};
export type ContentReport = ContentNote & { summary?: string };

/* ════════════════════════════════════════════════════════════════════════════
   FILES — card 05 (react/src/pages/Files.tsx, FolderDetail.tsx, FileEditor.tsx)
   Shapes mirror ARCHITECTURE.md §4.2–§4.4 and worker/objects/files.ts views.
   Later cards (06/07/09/10) append their own helpers BELOW this banner.
   ════════════════════════════════════════════════════════════════════════════ */

export type FileKind = 'markdown' | 'text' | 'image' | 'pdf' | 'data' | 'document' | 'binary';

export type FolderRec = {
  id: string; kind: 'folder'; name: string; parent_id: string | null; position: number;
  artifact_id: string | null; path: string; file_count: number; folder_count: number;
  updated_at: string; created_at: string;
};

export type FileRec = {
  id: string; kind: 'file'; filename: string; folder_id: string | null; path: string;
  mime: string; file_kind: FileKind; text: boolean; size: number;
  content_hash: string; etag: string; current_version_id: string | null;
  current_version: number | null; artifact_id: string | null; position: number;
  retention_class?: 'temp' | 'authored' | 'artifact' | 'pinned' | 'legacy';
  expires_at?: string | null;
  retention_state?: 'active' | 'expired' | 'deleted';
  content_available?: boolean;
  /** On-demand retrieval (ARCHITECTURE §8.2): derived state + durability/pending terms. */
  durable?: boolean;
  durable_at?: string | null;
  /** C05B: unattested temporary transfers are pending until this deadline. */
  pending_expires_at?: string | null;
  state?: 'active' | 'evicted' | 'rehydrating' | 'expired' | 'deleted' | 'missing';
  retrieval?: 'on_demand' | null;
  created_at: string; updated_at: string;
};

/** GET /files/:id/content-status (C04) — the status the UI polls while a file retrieves. */
export type ContentStatus = {
  file_id: string; version_id: string | null;
  state: 'active' | 'evicted' | 'rehydrating' | 'expired' | 'deleted' | 'missing';
  content_available: boolean;
  retention_state?: string;
  expires_at?: string | null;
  durable?: { attested: boolean; attested_at?: string | null; bytes?: number | null; sha256?: string | null };
  job?: {
    id?: string; state?: string; attempts?: number; max_attempts?: number;
    reason?: string | null; last_error?: string | null; next_attempt_at?: string | null; completed_at?: string | null;
  } | null;
  retry_after_ms?: number | null;
  bridge_last_seen_at?: string | null;
  unavailable_reason?: string | null;
  retrieval?: 'on_demand' | null;
};

/** C05B: pending-transfer terms returned by POST /files (and echoed by the CLI). */
export type UploadPendingTerms = {
  pending_expires_at: string | null;
  max_days: number;
  warn_days: number;
  policy: string;
};

export type FileVersion = {
  id: string; version: number; content_hash: string; size: number; mime: string;
  text: boolean; source: string; actor: string | null; base_version_id: string | null;
  created_at: string;
};

export type Crumb = { id: string; name: string };

export type FilesListing = {
  folder: FolderRec | null; path: Crumb[]; folders: FolderRec[]; files: FileRec[];
  limit: number; offset: number; total: number; next_offset: number | null;
};

export type FolderDetailData = {
  folder: FolderRec; path: Crumb[]; folders: FolderRec[]; files: FileRec[];
  artifact: { id: string; title: string } | null;
};

export type FileSearchHit = {
  kind: 'folder' | 'file'; id: string; name: string; path: string;
  mime?: string; size?: number; updated_at?: string;
};

/** GET /files/:id/content is bytes, never JSON — its own reader. */
export async function apiText(path: string): Promise<string> {
  const res = await fetch(API + path, { credentials: 'same-origin' });
  if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
  if (!res.ok) {
    let body: any = null;
    try { body = await res.json(); } catch { /* a plain-text error body */ }
    throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status, body });
  }
  return res.text();
}

const FILE_URL = (id: string) => `${API}/files/${encodeURIComponent(id)}/content`;

export const filesApi = {
  /** GET /files?folder_id= — null/undefined lists the root. */
  contents: (folderId?: string | null, opts: { limit?: number; offset?: number; sort?: 'manual' | 'name' | 'updated' } = {}) => {
    const q = new URLSearchParams();
    q.set('folder_id', folderId || 'root');
    if (opts.limit) q.set('limit', String(opts.limit));
    if (opts.offset) q.set('offset', String(opts.offset));
    if (opts.sort) q.set('sort', opts.sort);
    return api(`/files?${q.toString()}`) as Promise<FilesListing>;
  },
  recent: (limit = 20) => api(`/files/recent?limit=${limit}`) as Promise<{ files: FileRec[] }>,
  search: (q: string, limit = 20) =>
    api(`/files/search?q=${encodeURIComponent(q)}&limit=${limit}`) as Promise<{ results: FileSearchHit[]; total: number; next_offset: number | null }>,
  folder: (id: string) => api(`/folders/${encodeURIComponent(id)}`) as Promise<FolderDetailData>,

  createFolder: (name: string, parentId: string | null) =>
    api('/folders', { method: 'POST', body: JSON.stringify({ name, parent_id: parentId }) }) as Promise<{ folder: FolderRec }>,
  renameFolder: (id: string, name: string) =>
    api(`/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) }) as Promise<{ folder: FolderRec }>,
  moveFolder: (id: string, parentId: string | null) =>
    api(`/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ parent_id: parentId }) }) as Promise<{ folder: FolderRec }>,
  deleteFolder: (id: string) =>
    api(`/folders/${encodeURIComponent(id)}?recursive=1`, { method: 'DELETE' }) as Promise<{ ok: boolean; deleted_files: number; deleted_folders: number }>,

  /** POST /files — text kind (JSON body). */
  createMarkdown: (folderId: string | null, filename: string, content: string) =>
    api('/files', { method: 'POST', body: JSON.stringify({ folder_id: folderId || 'root', filename, content, mime: 'text/markdown' }) }) as Promise<{ file: FileRec; version: FileVersion }>,
  file: (id: string) => api(`/files/${encodeURIComponent(id)}`) as Promise<{ file: FileRec }>,
  fileText: (id: string) => apiText(`/files/${encodeURIComponent(id)}/content`),
  /** GET /files/:id/content-status — metadata-only; never enqueues a retrieval. */
  status: (id: string) => api(`/files/${encodeURIComponent(id)}/content-status`) as Promise<ContentStatus>,
  renameFile: (id: string, filename: string) =>
    api(`/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ filename }) }) as Promise<{ file: FileRec }>,
  moveFile: (id: string, folderId: string | null) =>
    api(`/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ folder_id: folderId }) }) as Promise<{ file: FileRec }>,
  deleteFile: (id: string) =>
    api(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' }) as Promise<{ ok: boolean; id: string }>,

  contentUrl: (id: string, opts: { download?: boolean; version?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.download) q.set('download', '1');
    if (opts.version) q.set('version', opts.version);
    const s = q.toString();
    return FILE_URL(id) + (s ? `?${s}` : '');
  },
  zipUrl: (folderId: string) => `${API}/folders/${encodeURIComponent(folderId)}/zip`,

  /** §4.6 work-from-folder: the folder is the explicit genesis input. The
   *  server records the input manifest (folder + pinned file versions) and
   *  freezes it when execution starts; the live folder is never modified. */
  startWork: (folder: { id: string; name: string }, opts: {
    message?: string; mode?: 'guided' | 'explore'; workflow?: string;
  } = {}) =>
    api('/work', {
      method: 'POST',
      body: JSON.stringify({
        message: opts.message || '',
        mode: opts.mode || 'guided',
        ...(opts.workflow ? { workflow: opts.workflow } : {}),
        title: folder.name,
        genesis: { type: 'folder', ref: folder.id, title: folder.name },
        idempotencyKey: `folder-work:${folder.id}:${Date.now()}`,
      }),
    }) as Promise<{ work: { id: string; external_id?: string } }>,
};

/**
 * POST /files as multipart/form-data, with real upload progress.
 * `api()` cannot be used: it forces a JSON content-type and the boundary must be
 * generated by the browser. XHR is the only transport that reports upload bytes.
 */
export function uploadFile(
  file: File,
  folderId: string | null,
  opts: { onProgress?: (fraction: number) => void; idempotencyKey?: string } = {},
): Promise<{ file: FileRec; version: FileVersion; pending?: UploadPendingTerms; duplicate?: boolean }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', API + '/files');
    xhr.withCredentials = true;
    if (opts.idempotencyKey) xhr.setRequestHeader('idempotency-key', opts.idempotencyKey);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body: any = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON failure */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(Object.assign(new Error(body?.error || `HTTP ${xhr.status}`), { status: xhr.status, body }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('network_error'), { status: 0 }));
    xhr.onabort = () => reject(Object.assign(new Error('upload_cancelled'), { status: 0 }));
    const form = new FormData();
    form.append('folder_id', folderId || 'root');
    form.append('file', file, file.name);
    xhr.send(form);
  });
}

/* ════════════════════════════════════════════════════════════════════════════
   MARKDOWN EDITOR — card 06 (react/src/pages/FileEditor.tsx, lib/markdown-edit.ts)
   PUT /files/:id/markdown with the base-version precondition (§1.8, §4.4),
   revision history reads, and a keepalive save for page-hide exits.
   ════════════════════════════════════════════════════════════════════════════ */

/** The 409 body `PUT /files/:id/markdown` returns on a stale base version. */
export type ConflictBody = {
  error: 'conflict';
  current_version_id: string;
  current_content_hash: string;
  current_content: string;
};

export type SaveMarkdownInput = { content: string; base_version_id?: string; source?: 'edit' | 'agent' };
export type SaveMarkdownResult = { file: FileRec; version: FileVersion; duplicate: boolean };
export type RevisionsPage = { revisions: FileVersion[]; limit: number; offset: number; total: number };
export type RevisionDetail = { version: FileVersion; content?: string };

export const editorApi = {
  /** PUT /files/:id/markdown — a changed hash creates version N+1; identical
   *  content returns `duplicate:true` without a new revision; a stale base
   *  version returns 409 with the current version id + content on `err.body`. */
  saveMarkdown: (id: string, body: SaveMarkdownInput) =>
    api(`/files/${encodeURIComponent(id)}/markdown`, { method: 'PUT', body: JSON.stringify(body) }) as Promise<SaveMarkdownResult>,

  /** GET /files/:id/revisions — newest first. */
  revisions: (id: string, opts: { limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit) q.set('limit', String(opts.limit));
    if (opts.offset) q.set('offset', String(opts.offset));
    const s = q.toString();
    return api(`/files/${encodeURIComponent(id)}/revisions${s ? `?${s}` : ''}`) as Promise<RevisionsPage>;
  },

  /** GET /files/:id/revisions/:versionId?content=1 — version metadata + text. */
  revision: (id: string, versionId: string) =>
    api(`/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(versionId)}?content=1`) as Promise<RevisionDetail>,
};

/** Last-moment save for pagehide / component unmount: a keepalive PUT that
 *  outlives the page. The local draft is already stored; this is a bonus flush. */
export function saveMarkdownKeepalive(id: string, body: SaveMarkdownInput): boolean {
  try {
    void fetch(`${API}/files/${encodeURIComponent(id)}/markdown`, {
      method: 'PUT',
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Download URL for a markdown/text file's saved bytes (the original markdown). */
export function markdownDownloadUrl(id: string): string {
  return filesApi.contentUrl(id, { download: true });
}

/* ════════════════════════════════════════════════════════════════════════════
   ARTIFACT FILES — card 07 (components/AttachmentPicker.tsx, pages/ArtifactDetail.tsx)
   Artifact ↔ Files relationship: automatic folder, shared file identity, roles.
   Shapes mirror ARCHITECTURE.md §4.5 and worker/objects/files-artifacts.ts.
   ════════════════════════════════════════════════════════════════════════════ */

export type AttachmentRole = 'include' | 'reference' | 'cover';

/** One file ↔ artifact relationship (or a synthesized pre-migration legacy asset). */
export type ArtifactAttachment = {
  id: string; artifact_id: string; file_id: string | null;
  filename: string; mime: string; file_kind: FileKind; size: number;
  role: AttachmentRole; include_flag: number; position: number;
  revision_id: string | null; state: string | null; resolved_role: string | null;
  instruction?: string | null;
  legacy_asset_id: string | null;
  url: string | null;
  file_deleted: boolean;
  content_hash?: string | null;
  current_version_id?: string | null;
  request_id?: string | null;
  created_at?: string | null;
  /** True only on a legacy row that has not been back-filled yet. */
  legacy?: boolean;
};

export type ArtifactFilesData = {
  folder: FolderRec | null;
  attachments: ArtifactAttachment[];
  files: ArtifactAttachment[];
  legacy_assets: { id: string; filename: string; mime: string; role: string; include_flag: number; url: string; backfilled: boolean }[];
  masthead: ArtifactAttachment | null;
  cover_candidates: ArtifactAttachment[];
};

export const artifactFilesApi = {
  /** GET /artifacts/:id/files — folder + unified attachments + legacy list. */
  list: (artifactId: string) =>
    api(`/artifacts/${encodeURIComponent(artifactId)}/files`) as Promise<ArtifactFilesData>,

  /** POST /artifacts/:id/folder — idempotent get-or-create of the canonical folder. */
  ensureFolder: (artifactId: string) =>
    api(`/artifacts/${encodeURIComponent(artifactId)}/folder`, { method: 'POST', body: '{}' }) as Promise<{ folder: FolderRec; created: boolean }>,

  /** POST /artifacts/:id/files — attach EXISTING Orbit files (no copy). */
  attach: (artifactId: string, fileIds: string[], role?: AttachmentRole) =>
    api(`/artifacts/${encodeURIComponent(artifactId)}/files`, {
      method: 'POST',
      body: JSON.stringify({ file_ids: fileIds, ...(role ? { role } : {}) }),
    }) as Promise<{ attachments: ArtifactAttachment[]; created: number; folder_id: string | null }>,

  /** PATCH /artifacts/:id/files/:fileRef — role / include / position / revision / cover state. */
  patch: (artifactId: string, fileRef: string, patch: { role?: AttachmentRole; include?: boolean; position?: number; revision_id?: string | null; state?: 'active' | 'candidate' | 'historical' }) =>
    api(`/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(fileRef)}`, {
      method: 'PATCH', body: JSON.stringify(patch),
    }) as Promise<{ attachment: ArtifactAttachment }>,

  /** DELETE /artifacts/:id/files/:fileRef — removes the relationship only. */
  detach: (artifactId: string, fileRef: string) =>
    api(`/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(fileRef)}`, { method: 'DELETE' }) as Promise<{ ok: boolean }>,
};

// --- inbox workflow choice (card 10) ----------------------------------------
// An item's `work_options` come from the server: the Work modes plus this
// workspace's enabled workflow registry entries. The browser renders them and
// never invents one.
export type InboxWorkModeName = 'execute' | 'guided' | 'explore';
export type InboxWorkOption = {
  id: string;
  kind: 'mode' | 'workflow';
  mode: InboxWorkModeName;
  label: string;
  workflow?: 'artifact' | 'explore';
  skill?: string;
};
