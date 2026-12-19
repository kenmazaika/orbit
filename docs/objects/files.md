# Files — folders, files, versions and blobs

Status: shared-core contract (migration `0025_files.sql`). Implementation lives in
`worker/objects/{files.ts,files-api.ts,file-types.ts,blob-store.ts,zip.ts}`.

Folders and files are ordinary `obj_objects` rows (kinds `orbit.folder` / `orbit.file`)
plus three side tables: `obj_file_blobs` (content-addressed blob metadata),
`obj_file_versions` (immutable version chain per file) and `obj_artifact_files`
(artifact ↔ file relationships, owned by the artifacts work). A folder/file write
never goes through `POST /objects`; the generic route answers `400 use_files_api`.

## Ids

Prefixed opaque ids, never derived from name or path:

| prefix | resource |
|---|---|
| `fld_` + 16 hex | folder |
| `file_` + 16 hex | file |
| `fver_` + 16 hex | file version |
| `blob_` + 16 hex | blob row |
| `afl_` + 16 hex | artifact attachment row |

Rename and move never change an id; a folder move rewrites only the moved folder's
`parent_id` (descendants resolve through their parents).

## Data model (`0025_files.sql`)

- `obj_file_blobs` — `UNIQUE(workspace_id, sha256)`, `storage_key` =
  `ws/<workspace>/blobs/<sha[0:2]>/<sha>`. Identical bytes in one workspace share a blob.
- `obj_file_versions` — `UNIQUE(file_id, version)`; text versions carry `content`
  inline (`text=1`), binary versions carry `blob_id`; `legacy_asset_id` is the
  idempotent back-fill key for `obj_assets` (never copied).
- `obj_artifact_files` — `UNIQUE(artifact_id, file_id)`; roles `include` / `reference`
  / `cover`; `revision_id` scopes the link to an artifact revision.

Folder `data_json`: `{parent_id, position, artifact_id?, system?}`.
File `data_json`: `{folder_id, position, filename, mime, size, kind, text,
content_hash, current_version_id, artifact_id?, legacy_asset_id?}`.

`kind` (`markdown|text|data|image|pdf|document|binary`) is derived once at creation
from MIME + extension (`file-types.ts`) and is a presentation hint, not authorization.

## Storage

Blob bytes live in R2 (`ORBIT_FILES_BUCKET`), key
`ws/<workspace>/blobs/<sha[0:2]>/<sha>`, private, served only through the Worker
(`GET /api/v1/files/:id/content`). `ORBIT_FILES_BLOB_STORE` is the in-memory test
double. With neither bound, binary writes fail closed with
`503 {error:'storage_unavailable'}` — there is no D1 fallback.

Limits (overridable by env): 25 MiB/file (`ORBIT_FILES_MAX_BYTES`), 1 MiB inline
text, 2 GiB/workspace quota (`ORBIT_FILES_WORKSPACE_QUOTA`), 10 GiB/installation
(`ORBIT_FILES_INSTALL_QUOTA`), upload + request rate limits
(`ORBIT_FILES_RATE_*`), 4 concurrent uploads/workspace
(`ORBIT_FILES_MAX_CONCURRENT_UPLOADS`), ZIP 200 entries / 200 MiB. Quotas are
enforced server-side with concurrency-safe reservations; see
[`storage-limits.md`](storage-limits.md) for defaults, how to change them,
pricing citations and the bypass analysis.

## Auth / scopes

Enforced in the shared core (`files-api.ts`):

- read: human session, `*`, `files:read`, or `objects:read`
- write: human session, `*`, `files:write`, or `artifacts:write`

An `inbox`-only token gets neither. Every query is scoped to the principal's
workspace; a foreign id is `404 not_found`, never `403`. Cookie writes keep the
same-origin CSRF rule.

## Endpoints (`/api/v1`)

### Folders

| Method | Path | Notes |
|---|---|---|
| `GET` | `/files?folder_id=<id\|root>&limit=&offset=&sort=name\|updated\|manual` | one level; folders + files paginated together; expired files stay listed (`retention_state:'expired'`) unless `?hide_expired=1` |
| `POST` | `/folders` | `{name, parent_id?}` → `201 {folder}`; `409 name_taken`, `404 parent_not_found` |
| `GET` | `/folders/:id` | `{folder, path, folders, files, artifact}`; `?hide_expired=1` drops expired files |
| `PATCH` | `/folders/:id` | `{name?, parent_id?, position?}`; `409 cycle` |
| `DELETE` | `/folders/:id?recursive=1` | immediate delete of the subtree; non-empty without recursive → `409 not_empty`; unreferenced blobs freed promptly |
| `POST` | `/folders/:id/restore` | **removed** — `410 {error:'restore_removed'}` (no 30-day window) |
| `GET` | `/folders/:id/tree?max_depth=12` | recursive manifest with folder-relative paths |
| `GET` | `/folders/:id/zip` | streaming ZIP (`application/zip`) |

### Files

| Method | Path | Notes |
|---|---|---|
| `POST` | `/files` | JSON `{folder_id?, filename, content, mime?}` for text kinds, or `multipart/form-data` with `file` + `folder_id` (+ optional `filename`) for any bytes. Supports `Idempotency-Key` (24 h). Response `201 {file, version, pending}` where `pending = {pending_expires_at, max_days, warn_days, policy}` states the pending-transfer terms (C05B): an unattested temporary transfer is removed at `pending_expires_at` unless an agent confirms a durable local copy; `pending_expires_at` is null for authored/artifact/pinned files |
| `GET` | `/files/:id` | `{file}` — includes `retention_class`, `expires_at`, `retention_state`, `content_available` |
| `GET` | `/files/:id/content?version=<fver>&download=1` | bytes; `ETag: "<sha256>"`, `If-None-Match` → `304`; inline only for safe kinds; `nosniff`. Expired file → `410 {error:'file_expired', state:'expired', file_id, expires_at, can_reupload:true, file:{id, filename, size, mime, retention_class, expires_at}}` |
| `PUT` | `/files/:id/content` | binary replace; requires `If-Match: "<hash>"` or `?base_version_id=`. On an expired file this is the explicit re-upload (emits `file.rehydrated`) |
| `POST` | `/files/:id/rehydrate` | explicit rehydration: multipart `file` (or raw bytes) reattaches a binary to an **expired** file's id — version N+1, fresh temp expiry, `{file, version, duplicate:false, rehydrated:true}`; `409 not_expired` if available; `404` unknown/deleted/foreign; write scope required. See `local-first.md` |
| `PUT` | `/files/:id/markdown` | `{content, base_version_id}` or `If-Match`; `428` missing precondition, `409 conflict` with current state, `413`, `415` |
| `PATCH` | `/files/:id` | `{filename?, folder_id?, position?}` |
| `DELETE` | `/files/:id` | immediate logical delete; unreferenced blob freed promptly; agent + live attachment → `409 file_in_use` |
| `POST` | `/files/:id/restore` | **removed** — `410 {error:'restore_removed'}` (no 30-day window) |
| `GET` | `/files/:id/revisions?limit=&offset=` | newest first |
| `GET` | `/files/:id/revisions/:versionId?content=1` | version metadata (+ inline content for text) |
| `GET` | `/files/search?q=&kind=&folder_id=&limit=&offset=` | folders before files; name-prefix → substring → content hit; LIKE wildcards escaped |
| `GET` | `/files/resolve?ref=<id\|path\|name>&kind=` | exact id → absolute path → bare name; `409 ambiguous` never guesses |
| `GET` | `/files/recent?limit=` | live files by `updated_at DESC` |

Errors use `{error, ...extra}`: `bad_json`, `bad_request`, `invalid_name`,
`invalid_path`, `name_taken`, `not_found`, `folder_not_found`, `not_text`,
`is_text`, `not_folder`, `cycle`, `not_empty`, `file_too_large`,
`content_too_large`, `quota_exceeded` (with `scope: 'workspace'|'install'`),
`too_many_concurrent_uploads`, `rate_limited` (with `bucket` + `Retry-After`),
`zip_too_large`, `unsupported_type`,
`empty_file`, `precondition_required`, `conflict`, `file_in_use`, `ambiguous`,
`storage_unavailable`, `insufficient_scope`.

## Revisions and conflict detection

Every content change appends one immutable `obj_file_versions` row and mirrors
`content_hash`, `size`, `current_version_id` on the object. Updates require the
version (or hash) the writer had read:

- missing precondition → `428 {error:'precondition_required'}`
- stale precondition → `409 {error:'conflict', current_version_id,
  current_content_hash, current_content}` (text only)
- identical bytes → `200 {file, version, duplicate:true}` with no new row

History is capped at 100 versions per file: beyond that, every non-`edit` version
is kept plus the newest 50 `edit` versions.

## Safety rules

- Filenames: path stripped to its last segment, control chars and anything outside
  Unicode letters/digits + ` . _ - ( ) [ ]` removed, whitespace collapsed, leading/
  trailing dots/spaces trimmed, max 200 chars (120 for folders), Windows device
  names prefixed `_`, empty → `400 invalid_name`.
- Sibling names are unique case-insensitively across folders and files in one
  container, so path resolution is deterministic.
- Path refs: no `..`/`.`, no empty segment, no `\`, no NUL, ≤ 12 segments, each
  ≤ 120 chars → else `400 invalid_path` before any query.
- `text/html`, `image/svg+xml`, `application/javascript` and friends are stored as
  `application/octet-stream`, served as `attachment` with `nosniff`.
- Markdown is stored and returned raw; no server-side HTML rendering.

## Deletion, retention, and garbage collection (G10)

The 30-day deleted-file retention model was **removed** (ARCHITECTURE §5, D12).
`DELETE /files/:id` (and `DELETE /folders/:id?recursive=1`) marks `deleted_at` +
`status='deleted'` + `data_json.deleted_by` immediately (folders cascade to live
descendants with `data_json.trashed_root_id`). Deleted rows disappear from
listings, search, resolve, manifests and ZIP. There is no restore: both restore
routes answer `410 {error:'restore_removed'}` and the UI no longer shows a restore
control or mentions 30 days.

**Blobs are freed promptly, not after 30 days.** Right after a delete commits the
service attempts `collectUnreferencedBlobs` for the workspace (bounded, best-effort);
anything left behind is completed by the hourly GC. A blob is collectable only when
no live, non-expired file version references it and no Work manifest pin / live Work
session needs it — shared blobs (content-addressed dedupe), artifact-linked tombstones
waiting on a projection, and recorded Work inputs keep their bytes.

**Tombstones:** deleted file rows stay as lightweight tombstones while any live
`obj_artifact_files` link or Work manifest references them (so artifact attachments
keep rendering `file_deleted: true`). Unreferenced tombstones — and deleted folders
with no children left — are hard-deleted by GC after `ORBIT_FILES_TOMBSTONE_HOURS`
(default 24 h). Version rows of a hard-deleted tombstone are removed with it.

### Temporary files (7-day default)

See [retention.md](retention.md) for the full model, defaults, env vars, the GC job
and the legacy-file transition. Summary:

| Class | Who | Auto-expires |
|---|---|---|
| `authored` | inline markdown/text/data files | never |
| `artifact` | attached to a live artifact (link or artifact folder) | never while attached; detach → `temp` |
| `pinned` | recorded Work input (manifest) / used or produced by a live Work session | never while pinned; session close re-evaluates to `temp` |
| `temp` | everything else (PDFs, images, screenshots, reports, transfers) | after `ORBIT_FILES_TEMP_TTL_SECONDS` of inactivity (default 7 days) |
| `legacy` | files that existed before migration 0026 (`retention_class IS NULL`) | only after an operator runs the explicit retention transition |

Reading content (`GET /files/:id/content`), a new version, rename/move and attach all
count as activity: `last_accessed_at` is updated (throttled to one write/hour) and a
`temp` file's `expires_at` slides forward to `now + TTL`. An expired file keeps its
metadata and text; its current binary version gets `blob_missing_at`, the file
carries `data_json.retention_state = 'expired'` and emits `file.expired`.
`GET /files/:id/content` answers `410 {error:'file_expired'}` and a `file.expired`
event is recorded once.

Legacy `obj_assets` rows are never deleted by this surface.

### GC and retention endpoints (`/api/v1`, human session only)

| Method | Path | Body | Notes |
|---|---|---|---|
| `POST` | `/migrate/files/gc` | `{dryRun?, limit?}` or `?dryRun=1` | workspace-scoped GC run (`runFilesGc`); `?all=1` → `403` (the install sweep is the scheduled handler) |
| `GET` | `/migrate/files/retention/audit` | — | counts/bytes per proposed class, protected sets, `would_expire` with grace + TTL; writes nothing |
| `POST` | `/migrate/files/retention/apply` | `{confirm:true}` | explicit legacy transition: stamps classes on `retention_class IS NULL` rows, `expires_at = now + grace + TTL` for `temp`; idempotent; `400 confirm_required` without confirm |

Agents are refused (`403 forbidden`) on all three. The old `POST /migrate/files/purge`
route and its 30-day constant are gone (now `404`).

---

## Artifact attachments (card 07)

Artifacts reuse the same Files infrastructure — there is no second attachment
store. A file (identity, versions, bytes) is separate from the **relationship**
between a file and an artifact (`obj_artifact_files`).

### Automatic artifact folder

- Created lazily the first time an artifact receives an attachment (upload,
  attach or back-fill) — never on artifact creation, so no empty folders exist.
- `Artifacts/` is the single well-known root (`data_json.system='artifacts_root'`);
  an existing top-level folder named `Artifacts` is adopted, never duplicated.
- The artifact's folder carries `data_json.artifact_id = <artifact id>`; the
  folder title is a copy of the artifact title at creation time and never
  follows a rename. `GET /artifacts/:id` returns `files_folder_id`.
- Deleting the folder is allowed; a later attach re-creates it.

### Routes (all under `/api/v1`)

| Method | Path | Body | Response |
|---|---|---|---|
| `GET` | `/artifacts/:id/files` | — | `{folder, attachments, files, legacy_assets, masthead, cover_candidates}` |
| `POST` | `/artifacts/:id/folder` | `{}` | `200 {folder, created}` — idempotent get-or-create |
| `POST` | `/artifacts/:id/files` | `{file_ids: string[], role?: 'include'\|'reference'\|'cover'}` | `201 {attachments, created, folder_id}` |
| `PATCH` | `/artifacts/:id/files/:fileId` | `{role?, include?, position?, revision_id?, state?}` | `{attachment}` |
| `DELETE` | `/artifacts/:id/files/:fileId` | — | `{ok:true}` — removes the relationship only |
| `POST` | `/artifacts/:id/images` | legacy upload body | `{ok, id, file_id, attachment_id, filename, mime, size, role, state}` — implemented over Files (no new `obj_assets` row) |
| `POST` | `/artifacts/:id/feedback` | `{…, imageIds?, fileIds?}` | as before; `fileIds` accepts attachment, file or legacy asset ids |
| `POST` | `/migrate/files?dryRun=1` | — | back-fill report (idempotent) |
| `GET` | `/migrate/files/reconcile` | — | drift report; `ok` is true only when everything lines up |
| `POST` | `/migrate/files/gc` | `{dryRun?, limit?}` | human-only workspace-scoped GC (see Deletion, retention, and garbage collection) |
| `GET` | `/migrate/files/retention/audit` | — | human-only legacy-retention audit (dry run) |
| `POST` | `/migrate/files/retention/apply` | `{confirm:true}` | human-only explicit legacy-retention transition |

`Attachment`:

```jsonc
{ "id": "afl_…", "artifact_id": "art_…", "file_id": "file_…", "filename": "IMG_8492.png",
  "mime": "image/png", "file_kind": "image", "size": 421000,
  "role": "include", "include_flag": 1, "position": 0, "revision_id": null, "state": null,
  "legacy_asset_id": null, "url": "/api/v1/files/file_…/content",
  "file_deleted": false, "request_id": null, "created_at": "…" }
```

### Roles (relationship properties)

- `include` — embedded in the article. Images only. `include_flag = 1`.
- `reference` — supporting material the agent may read; **default for every
  non-image type** and never auto-embedded. `include_flag = 0`.
- `cover` — masthead image. `state ∈ active|candidate|historical`; at most one
  `active` per artifact (`PATCH {state:'active'}` demotes the previous one).
- Non-image + `include`/`cover` → `422 {error:'role_not_allowed', allowed:['reference']}`.
- `revision_id` scopes a link to an artifact revision (`null` = all revisions).

### Shared identity and deletion

- Attaching an existing file to a second artifact adds **one** `obj_artifact_files`
  row and zero files, versions or blobs. Roles are per link.
- `DELETE /artifacts/:id/files/:fileId` deletes the relationship; the file, its
  versions, its blob and every other artifact are untouched.
- `DELETE /files/:id`: a human may delete a referenced file immediately (the
  attachment shows `file_deleted: true` and the unreferenced blob is freed promptly);
  an agent gets `409 {error:'file_in_use', artifacts}`. The tombstone row is kept
  while the live artifact link exists, so the projection never dangles; restore is
  gone (`410 restore_removed`, regression: `tests/objects/repairs-b-delete-restore.test.mjs`).
  To remove an attachment without deleting the file, use `DELETE /artifacts/:id/files/:fileId`.
- Legacy `DELETE /images/:id` on a back-filled asset detaches the relationship and
  leaves the `obj_assets` row in place (published URLs keep resolving).

### Legacy back-fill (`obj_assets` → Files)

Per workspace, for each `obj_assets` row ordered by `(object_id, created_at, id)`:

1. a link with `legacy_asset_id = asset.id` exists → skip (idempotency key);
2. `object_id` must be a live `orbit.artifact`, else `skipped: orphan_asset`;
3. `ensureArtifactFolder(artifact)` → folder;
4. `orbit.file` (`legacy_asset_id`, `artifact_id`, `folder_id`, kind from the type
   table, `created_at = asset.created_at`);
5. `obj_file_versions` v1: `legacy_asset_id`, `blob_id NULL`, `source='import'`,
   `content_hash = sha256(asset bytes)` — **no byte copy**;
6. `obj_artifact_files`: `role='masthead'` → `cover` + `state`, `include_flag=1` →
   `include`, else `reference`; `resolved_role`, `instruction`, `revision_id` copied;
7. folder `position` follows artifact creation; file/link `position` follows the
   asset order.

`obj_assets` rows and BLOBs are never modified or deleted by the back-fill. A
crash mid-run resumes at the first asset without a link (`legacy_asset_id` on the
link row, the version row and the file row are the durable keys).

### Agent payload

`GET /agent/actions` (the bridge queue) adds `files: [{attachment_id, file_id,
filename, mime, file_kind, size, role, include_flag, url, legacy_asset_id}]` to
every artifact job — the live attachment list at pickup time. The legacy `images`
array is unchanged. `submitFeedback` stores `file_ids` (attachment ids) and a
`files` snapshot in the action's `input_json`. Agents retrieve bytes with
`GET /api/v1/files/:file_id/content` or `orbit files read <file_id>` /
`orbit files download <file_id>`.
