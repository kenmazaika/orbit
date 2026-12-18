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
text, 2 GiB/workspace quota (`ORBIT_FILES_WORKSPACE_QUOTA`), ZIP 200 entries /
200 MiB.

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
| `GET` | `/files?folder_id=<id\|root>&limit=&offset=&sort=name\|updated\|manual` | one level; folders + files paginated together |
| `POST` | `/folders` | `{name, parent_id?}` → `201 {folder}`; `409 name_taken`, `404 parent_not_found` |
| `GET` | `/folders/:id` | `{folder, path, folders, files, artifact}` |
| `PATCH` | `/folders/:id` | `{name?, parent_id?, position?}`; `409 cycle` |
| `DELETE` | `/folders/:id?recursive=1` | soft delete subtree; non-empty without recursive → `409 not_empty` |
| `POST` | `/folders/:id/restore` | restores the trashed subtree |
| `GET` | `/folders/:id/tree?max_depth=12` | recursive manifest with folder-relative paths |
| `GET` | `/folders/:id/zip` | streaming ZIP (`application/zip`) |

### Files

| Method | Path | Notes |
|---|---|---|
| `POST` | `/files` | JSON `{folder_id?, filename, content, mime?}` for text kinds, or `multipart/form-data` with `file` + `folder_id` (+ optional `filename`) for any bytes. Supports `Idempotency-Key` (24 h) |
| `GET` | `/files/:id` | `{file}` |
| `GET` | `/files/:id/content?version=<fver>&download=1` | bytes; `ETag: "<sha256>"`, `If-None-Match` → `304`; inline only for safe kinds; `nosniff` |
| `PUT` | `/files/:id/content` | binary replace; requires `If-Match: "<hash>"` or `?base_version_id=` |
| `PUT` | `/files/:id/markdown` | `{content, base_version_id}` or `If-Match`; `428` missing precondition, `409 conflict` with current state, `413`, `415` |
| `PATCH` | `/files/:id` | `{filename?, folder_id?, position?}` |
| `DELETE` | `/files/:id` | soft delete; agent + live attachment → `409 file_in_use` |
| `POST` | `/files/:id/restore` | restore (to a live ancestor if the folder is trashed) |
| `GET` | `/files/:id/revisions?limit=&offset=` | newest first |
| `GET` | `/files/:id/revisions/:versionId?content=1` | version metadata (+ inline content for text) |
| `GET` | `/files/search?q=&kind=&folder_id=&limit=&offset=` | folders before files; name-prefix → substring → content hit; LIKE wildcards escaped |
| `GET` | `/files/resolve?ref=<id\|path\|name>&kind=` | exact id → absolute path → bare name; `409 ambiguous` never guesses |
| `GET` | `/files/recent?limit=` | live files by `updated_at DESC` |

Errors use `{error, ...extra}`: `bad_json`, `bad_request`, `invalid_name`,
`invalid_path`, `name_taken`, `not_found`, `folder_not_found`, `not_text`,
`is_text`, `not_folder`, `cycle`, `not_empty`, `file_too_large`,
`content_too_large`, `quota_exceeded`, `zip_too_large`, `unsupported_type`,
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

## Deletion

Soft delete sets `deleted_at` + `status='deleted'` + `data_json.deleted_by`; a
folder delete cascades to live descendants with `data_json.trashed_root_id`.
Trashed rows disappear from listings, search, resolve, manifests and ZIP, and are
restorable for 30 days. Legacy `obj_assets` rows are never deleted by this surface.
