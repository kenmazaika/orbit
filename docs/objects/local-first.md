# Local-first file availability

Orbit Files is a temporary cloud bridge between a person's phone/browser and the server
where their agent runs. The durable copy, when one exists, lives on the agent's machine;
Cloudflare stores the bytes only while they are useful. This document is the contract for
what survives when the temporary binary expires and how an agent puts it back.

Design decision record: `ARCHITECTURE.md` §6 (D14, D11–D13).

## The model

```
  phone/browser ──upload──▶ Orbit Files (R2, temp class, 7-day inactivity TTL)
                                     │
                                     ├─ agent pulls / reads bytes while available
                                     │
                                     ▼  TTL passes (or GC runs)
                          metadata + stable id stay
                          binary is gone (blob deleted, version marked missing)
                                     │
                                     ▼  person asks the agent for the file again
                          explicit re-upload to the same file id
                                     │
                                     ▼
                          same file id, same Inbox link → available again
```

- **What survives expiry**: the `orbit.file` row (`obj_objects`), every
  `obj_file_versions` row (metadata, hashes, sizes; the expired binary version carries
  `blob_missing_at`), the file id (`file_…`), its folder, name, and any Inbox references
  pointing at it. `retention_state` reads `expired`, `content_available:false`.
- **What is removed**: the binary blob in R2 (and its `obj_file_blobs` row) — the expensive
  part. GC does this (see `retention.md`).
- **Pending transfers (C05B)**: an unattested temporary transfer is a *pending
  transfer* until an agent saves a confirmed durable local copy. It is removed
  when `max(created_at, policy_started_at) + ORBIT_FILES_PENDING_MAX_DAYS` (default
  30 days) passes without one — with an Inbox warning before the deadline and the
  upload response stating the terms (`pending_expires_at`, `max_days`, policy).
  Reconnecting the agent persists and attests automatically; downloading keeps your
  own copy. See [`retention.md`](./retention.md#pending-transfer-max-retention-c05b).
- **What is never automatic**: Orbit does not fetch anything back. There is no sync daemon,
  no bidirectional filesystem mirror, no Dropbox replacement. A downloaded copy is not
  proof that the agent still has the file — the person asks the agent, and the agent
  decides from its own local disk whether it can re-upload.

## What the API does

### Expired state (reading)

| Route | Expired file |
|---|---|
| `GET /api/v1/files/:id` | `200` — metadata with `retention_class:'temp'`, `expires_at`, `retention_state:'expired'`, `content_available:false` |
| `GET /api/v1/files?folder_id=…` | the expired file is listed with the same fields (so the person can see it exists and re-upload). `?hide_expired=1` (also on `GET /folders/:id`) drops `content_available:false` entries |
| `GET /api/v1/folders/:id` | expired files included with `retention_state:'expired'`; `?hide_expired=1` hides them |
| `GET /api/v1/files/:id/content` | `410` `{error:'file_expired', state:'expired', file_id, expires_at, can_reupload:true, file:{id, filename, size, mime, retention_class, expires_at}}` |
| `GET /api/v1/files/:id/revisions` | `200` — version metadata stays listable |
| Inbox `refs` (`GET /api/v1/inbox/:id`) | the file ref resolves `state:'expired'`, `available:false`, `content_available:false`, `route:null`; the label/metadata stay |

Authoring content is different: text/markdown files are classed `authored` and never
auto-expire, so the "expired" state in practice applies to binaries (PDFs, images,
screenshots, transfers).

### Explicit re-upload / rehydration (writing)

Two equivalent entries, both keyed by the **existing file id** so old links keep working:

1. **`POST /api/v1/files/:id/rehydrate`** — the explicit operation.
   - Body: `multipart/form-data` with a `file` part (same shape as `POST /files` /
     `PUT /files/:id/content`), or raw bytes with a `content-type` header.
   - Valid only while the file reads as expired; otherwise `409 {error:'not_expired',
     retention_state:'active', content_available:true, current_version_id}`.
   - On success: creates version N+1 (`base_version_id` = the expired version), clears the
     expired marker, sets `retention_class:'temp'`, `expires_at = now + ORBIT_FILES_TEMP_TTL_SECONDS`,
     `retention_state:'active'`, stores the new blob, records a `file.rehydrated` event
     `{id, version_id, version, previous_version_id, content_hash, expires_at, retention_class}`.
   - Response `200`: `{file, version, duplicate:false, rehydrated:true}` (same shape as a
     version write, so callers can reuse their rendering).
   - Quota accounting, per-file size limits and upload rate limits apply exactly as for any
     upload (`POST /files/:id/rehydrate` counts against the upload bucket).
   - Optional `If-Match: "<hash>"` (or `?base_version_id=` is not needed — the expiry itself
     is the precondition). A stale `If-Match` answers `409 conflict`.
2. **`PUT /api/v1/files/:id/content?base_version_id=<current_version_id>`** — the ordinary
   replace endpoint, which also works on an expired file (the version id still resolves
   because the metadata survived). It emits the same `file.rehydrated` event.

Re-uploading the **same bytes** that expired is a real rehydration, not a duplicate no-op:
the blob is stored again and a new version is created (`duplicate:false`).

Errors: unknown or foreign-workspace id → `404 not_found`; deleted tombstone → `404
{error:'not_found', state:'deleted', detail:'file_deleted', file_id}` (deletion is
immediate and terminal — re-upload does not resurrect a deleted file); live file → `409
not_expired`; agent token without `files:write` → `403 insufficient_scope`; empty file →
`400 empty_file`; missing `file` part → `400 bad_request`.

### After rehydration

- The Inbox ref flips from `state:'expired'` back to `state:'ok'` with its route
  `/files/<id>/view?from=inbox:<item>` — the notification text does not change and no new
  object is created.
- The superseded expired version keeps its `blob_missing_at` marker as history (it is not
  downloadable); the file's `current_version_id` points at the new version.
- The rehydrated file is an ordinary `temp` file: it expires again after the TTL of
  inactivity unless it becomes `artifact`/`pinned`/`authored`.

## UI

- **Read-only viewer (`/files/:id/view`)**: expired files render the state card "This file
  has expired from Orbit. Ask your agent to upload it again.", the copyable file id, a
  **Back to Inbox** link, and the exact command
  `orbit files rehydrate <file-id> <local-path>`. No download button while unavailable.
- **Files index / folder detail**: a temp file past its TTL shows the chip "Expired —
  re-upload to restore"; opening it routes to the read-only viewer instead of a broken
  image/PDF request. `Expires <date>` / `Expires soon` chips remain for active temp files.
- No automatic background fetch, no polling for rehydration: the person asks their agent,
  and the agent runs the explicit command.

## CLI

```bash
# An expired file is still visible; show includes its retention state.
orbit files show file_0123456789abcdef
# → retention  temp  expired  2026-12-19T09:00:00.000Z  available=false

# Put the local copy back under the same file id (multipart POST /files/:id/rehydrate).
orbit files rehydrate file_0123456789abcdef ./sprint-report.pdf
# → rehydrated  file_0123456789abcdef  /Sprints/sprint-report.pdf  V2  expires 2026-12-26T09:00:00.000Z

# Equivalent flag form on push.
orbit files push ./sprint-report.pdf --replace file_0123456789abcdef --rehydrate
```

- `orbit files rehydrate <file-id|path> <local-path> [--work-session <work-id>] [--json]` —
  resolves the target id or path, uploads the local bytes to `/files/:id/rehydrate`.
- `orbit files push … --replace <file-id> --rehydrate` sends the same request; `--rehydrate`
  without `--replace` is a usage error (exit 2).
- Errors follow the usual CLI contract: `409 not_expired` → exit 1 (with the server body
  under `--json`), `404 not_found` → exit 5, `403` → exit 3, bad usage → exit 2.

## Agent guidance

An agent that generated a file locally should keep its local copy until the person no
longer needs it, and when asked to make an expired file available again:

1. `orbit files show <file-id>` (or the `410 file_expired` response) — confirm it is
   expired, not deleted; read the filename/size from the metadata.
2. Find or regenerate the local copy (`orbit files rehydrate <file-id> <local-path>`).
3. Tell the person the existing link works again. Do **not** create a new file id or a new
   Inbox notification — the old reference is still valid and now resolves `ok`.

If the local copy is gone, the agent says so; the person can ask for the file to be
regenerated instead. Orbit makes no promise that a downloaded file still exists locally.

## Explicitly future (documented, not built)

Automatic rehydration is intentionally out of scope for this sprint. A future design could
use a lightweight request queue instead of a sync daemon:

1. A person's "make it available again" action writes a `rehydration_requested` event (or
   small `obj_rehydration_requests` table row) for the file id.
2. The agent-side bridge polls that queue (e.g. at the start of its next session, or on its
   existing bridge heartbeat — no new always-running filesystem daemon), looks up the
   `file_id → local path` mapping `orbit files pull` already writes to
   `.orbit/manifest.json`, verifies the file exists and its hash, and calls
   `POST /files/:id/rehydrate`.
3. Requests expire and are rate-limited; Orbit never assumes the local copy exists.

Why not now: it requires a persistent bridge-side store and a polling loop, plus a trust
decision that an agent's manifest is current; the manual command already covers the
primary use case with one call and zero background infrastructure.

## Limits and non-goals

- Expired files are not downloadable per-version either (`?version=` on an expired version
  answers `404 content_unavailable`, as with any missing blob).
- Rehydration does not change the file's name, folder, or references, and is not a rename
  or move.
- No always-running synchronization, no Dropbox replacement, no public/signed links.
- Legacy rows (pre-migration `retention_class IS NULL`) never expire unless an operator
  applies the retention transition (`retention.md`); they need no rehydration.
- Activity that still exists: reading a live temp file extends its expiry (throttled to one
  write/hour), so a file that is actually in use rarely expires.
