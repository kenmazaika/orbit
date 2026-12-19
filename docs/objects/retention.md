# File retention and garbage collection

Status: implemented in card G10 (`great-sage/sprint`, core `worker/objects/files-retention.ts`,
`worker/objects/files-gc.ts`, `worker/objects/files-migrate.ts`, `worker/objects/files.ts`).
Contract: ARCHITECTURE §5 (D11–D14). `obj_assets` is untouched.

Orbit Files is a transfer/staging surface, not permanent cloud storage. The 30-day
deleted-file retention model was removed; ordinary uploaded files expire after a
short, configurable period of inactivity, while authored content and files an
artifact or Work session depends on are protected.

## Retention classes

| Class | Assigned to | `expires_at` |
|---|---|---|
| `authored` | text kinds (`markdown`/`text`/`data`, `text=1`) | `NULL` (never auto-expires) |
| `artifact` | file attached to a live artifact (`obj_artifact_files`) or living in a live artifact folder (`data_json.artifact_id`) | `NULL` while attached; detach → `temp`, `expires_at = now + TTL` |
| `pinned` | a version pinned by a live Work input manifest (`data.inputs.manifest`), or a file used/produced by a live Work session (`preparing … blocked`) | `NULL` while pinned; a produced/used file is re-evaluated when the session is closed/cancelled (→ `temp`, `expires_at = close + TTL`) |
| `temp` | everything else: PDFs, images, screenshots, reports, transfers, uploaded binaries | `last activity + TTL` |
| `legacy` | rows that existed before migration 0026 (`retention_class IS NULL`) | `NULL` — never expired until an operator runs the explicit transition below |

Precedence: artifact → authored → pinned → temp. A text file that is attached to an
artifact is classed `artifact` (both classes never expire). A Work input manifest
keeps pinning its recorded versions even after the session completes (recorded
inputs must stay readable); the live-execution protection ("used/produced by a live
session") ends when the session closes.

## Defaults and configuration (env vars / wrangler `vars`)

| Var | Default | Meaning |
|---|---|---|
| `ORBIT_FILES_TEMP_TTL_SECONDS` | `604800` (7 days) | inactivity TTL for `temp` files; tests set small values (e.g. `2`) |
| `ORBIT_FILES_TOMBSTONE_HOURS` | `24` | deleted-row lifetime once nothing references it |
| `ORBIT_FILES_LEGACY_GRACE_DAYS` | `14` | extra grace added by the explicit legacy transition before `temp` files can expire |

Invalid/missing values fall back to the in-code default (`worker/objects/types.ts`);
`docs/objects/storage-limits.md` lists the storage-limit vars. Change = edit the var
and redeploy. Activity touch throttle is 1 hour (in-code, `FILES_ACCESS_TOUCH_SECONDS`).

## Activity and expiry

Activity events refresh `last_accessed_at` (throttled: at most one D1 write per hour
per file) and slide a `temp` file's `expires_at` to `now + TTL`:

- reading/downloading the current content (`GET /files/:id/content`),
- writing a new version (`PUT /files/:id/content`, `PUT /files/:id/markdown`),
- rename or move (`PATCH /files/:id`),
- attaching to an artifact / linking as a Work output.

Expiry (lazy on read + the GC sweep):

1. `obj_file_versions.blob_missing_at = now` for versions with a blob;
2. `data_json.retention_state = 'expired'` (derived `retention_state`:
   `active | expired | deleted`);
3. the blob rows that are now unreferenced are deleted (R2 `DeleteObject` is free);
4. `obj_events` row `file.expired` `{id, reason:'temp_expired', expires_at}`.

The metadata row, versions and any inline text stay. `GET /files/:id` returns 200
with `retention_state:'expired'`, `content_available:false`; `GET /files/:id/content`
returns `410 {error:'file_expired', state:'expired', file_id, expires_at,
can_reupload:true, file:{id, filename, size, mime, retention_class, expires_at}}`.
Expired temp files are listed (marked) so the user can see the file existed
(`?hide_expired=1` hides them). Re-uploading the local copy to the same id
(`POST /files/:id/rehydrate` or `PUT /files/:id/content` with `base_version_id`)
restores availability — see [`local-first.md`](./local-first.md).

Defensive re-check: if a due `temp` file is found attached to a live artifact, pinned
by a manifest, authored or referenced by a live Work session during the sweep, GC
re-classifies it (`artifact`/`authored`/`pinned`, `expires_at = NULL`) and does not
expire it (`files_reclassified` in the summary).

## Deletion (no 30-day window)

- `DELETE /files/:id` and `DELETE /folders/:id?recursive=1` mark `deleted_at`
  immediately. Right after the commit the service runs a bounded
  `collectUnreferencedBlobs` for the workspace; the hourly GC finishes anything left.
- `POST /files/:id/restore` and `POST /folders/:id/restore` return
  `410 {error:'restore_removed'}`. The UI restore control and "restore within 30
  days" copy are gone.
- `POST /migrate/files/purge` (the 30-day purge) is removed (`404`); its 30-day
  constant is deleted.

### Unreferenced — the GC blob predicate

A row `b` in `obj_file_blobs` is collectable when:

1. no `obj_file_versions v` with `v.blob_id = b.id` belongs to a file that is live
   (`deleted_at IS NULL`), not expired (`retention_state != 'expired'` and not
   `retention_class='temp' AND expires_at <= now`); **and**
2. no protection applies: `b`'s versions are not pinned by a Work input manifest
   (`pinnedWorkInputVersions` semantics: any live work object's
   `data.inputs.manifest`), and its file is not referenced by a live Work session
   (`state ∈ preparing|awaiting_direction|working|exploring|awaiting_feedback|awaiting_authorization|awaiting_manual|blocked`, via `data.inputs.file_ids`,
   manifest entries, `data.outputs`, or `data.produced_by_work`).

Consequences: shared blobs (content-addressed dedupe) survive while any live file
uses them; replacing a binary keeps the old version's blob while the file is live;
a human-deleted file linked to a live artifact has its attachment projected
`file_deleted: true` and its bytes freed promptly (the element is gone from the
artifact, its metadata row stays as a tombstone — the live artifact link does **not**
block blob collection); Work manifest pins and live executions do block it.

### Tombstones

Deleted file rows are lightweight tombstones. GC hard-deletes a tombstone older than
`ORBIT_FILES_TOMBSTONE_HOURS` when it is not referenced by a live
`obj_artifact_files` link and not pinned/referenced by Work; its version rows and
remaining artifact-link rows go with it. Deleted folders are removed once no child
row (folder or file) still points at them.

## GC job

`worker/objects/files-gc.ts` exports `runFilesGc(db, env, {now?, workspaceId?, limit?, dryRun?})`.

Phases (each bounded by `limit`, default 200; D1 rows only):

1. release stale `reserved` upload reservations and delete orphan R2 objects
   (`releaseStaleReservations`; `workspaceId` filter added for scoped runs);
2. expire due `temp` files (re-checking protections, see above);
3. collect unreferenced blobs, delete the R2 object, delete the row, decrement
   `obj_storage_usage` counters (`releaseBlobBytes`);
4. hard-delete unreferenced tombstones;
5. prune `obj_rate_limits` windows older than 48 h and `committed`/`released`
   reservations older than 7 d.

Summary: `{at, scope, workspace_id, workspaces, files_expired, files_reclassified,
blobs_deleted, bytes_freed, tombstones_deleted, reservations_released,
orphans_deleted, rate_limits_pruned, reservations_pruned, dry_run}` stored in
`obj_meta` key `gc:last_run` (install sweep, read by `GET /api/v1/admin/storage`) or
`gc:last_ws:<workspace_id>` (workspace-scoped run).

Triggers:

- **Hosted**: `cloud/cloud.js` `scheduled()` + `"triggers": {"crons": ["17 * * * *"]}`
  in the wrangler configs — card G12.
- **Self-hosted opt-in**: `worker/index.js` exports `scheduled(event, env, ctx)`
  calling `runFilesGcFromEnv`; no trigger ships with the core.
- **Manual (human-only)**: `POST /api/v1/migrate/files/gc` `{dryRun?, limit?}` runs
  the sweep scoped to the caller's workspace; `?all=1` → `403` (install sweep is the
  scheduled handler only).

`GET /api/v1/admin/storage` shows `install.gc.last_run_at` / `last_summary`.

## Safe transition for existing production files

Nothing existing expires silently.

1. Migration 0026 adds `retention_class`, `expires_at`, `last_accessed_at` (null for
   every pre-existing row) and `blob_missing_at`. NULL `retention_class` means
   `legacy`; GC only ever expires `retention_class = 'temp'`.
2. `GET /api/v1/migrate/files/retention/audit` (human-only, workspace-scoped, writes
   nothing) reports: `totals` (files, bytes, legacy_unclassified, already_classified),
   `proposed` counts/bytes per class, `protected` counts (`artifact_attached`,
   `artifact_folder`, `work_pinned`, `live_execution`, `authored`, `inbox_referenced`),
   `would_expire` (`files`, `bytes`, `ttl_seconds`, `grace_days`,
   `expires_at = now + grace + TTL`), and a `sample` of up to 10 legacy files that
   would become `temp`.
3. `POST /api/v1/migrate/files/retention/apply` `{confirm:true}` (human-only;
   `400 confirm_required` without confirm) stamps classes on live
   `retention_class IS NULL` rows only: protected files become
   `authored`/`artifact`/`pinned` with `expires_at NULL`; everything else becomes
   `temp` with `expires_at = now + ORBIT_FILES_LEGACY_GRACE_DAYS + TTL`. Idempotent:
   already-classified rows are untouched. Deleted rows are never touched.
4. **Default (no call)**: legacy files never expire. Ordinary activity on a legacy
   binary (rename, a new version, attach) never silently classes it `temp` — it stays
   `legacy` (or upgrades to a non-expiring protected class) until the operator applies.
   The apply is an explicit,
   recorded operator decision at deploy time (G15 runbook) — not run automatically
   and not run by this sprint.

`inbox_referenced` files are reported by the audit but do not block expiry: Inbox
references handle `expired` gracefully (state `expired`, "Ask your agent to upload it
again").

## Visible expiry (UI)

`fileView` carries `retention_class`, `expires_at`, `retention_state`,
`content_available`. The Files index (`react/src/pages/Files.tsx`) and folder detail
(`react/src/pages/FolderDetail.tsx`) show a small chip on `temp` files only:
"Expires <date>" (or "Expires soon" within 24 h, "Expired — re-upload to restore"
once past). Authored / artifact / pinned / legacy files show nothing. Expired files
stay listed (metadata + stable id survive) unless `?hide_expired=1`; opening one
shows the read-only viewer's expired card with the explicit `orbit files rehydrate`
command. The full local-first contract (expired state, explicit re-upload, future
auto-rehydration design) is [`local-first.md`](./local-first.md).

## Tests

`tests/objects/retention-gc.test.mjs` (19 tests) — classes on create, artifact
attach/detach, immediate delete + prompt blob cleanup, shared blobs, folder delete,
restore 410, GC expiry effects + event + 410 content + metadata kept, bounded/ordered
expiry + dryRun, class exemptions (authored/artifact/pinned/live output/legacy),
defensive reclassification, Work/manifest blob protection, Work close reclassify,
activity touch + throttle + rename, expired read no-op, tombstone window, GC summary
+ scoped run + reservation/rate-limit pruning, legacy audit/apply/idempotency,
legacy-activity safety (rename/new version of a legacy file never makes it expire),
human-only routes, cross-workspace isolation.

Updated existing suites: `files-crud.test.mjs` (delete is immediate, restore 410),
`repairs-b-delete-restore.test.mjs` (delete + prompt blob free, no restore),
`artifact-files-migrate.test.mjs` (purge → GC; human-only routes),
`work-from-folder.test.mjs` (Work-pinned file survives GC).
