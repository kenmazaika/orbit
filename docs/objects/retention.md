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
| `temp` | everything else: PDFs, images, screenshots, reports, transfers, uploaded binaries | attested: `last activity + TTL`; unattested (pending transfer): `max(created_at, policy_started_at) + pending max retention` (see below) |
| `legacy` | rows that existed before migration 0026 (`retention_class IS NULL`) | `NULL` — never expired until an operator runs the explicit transition below |

Precedence: artifact → authored → pinned → temp. A text file that is attached to an
artifact is classed `artifact` (both classes never expire). A Work input manifest
keeps pinning its recorded versions even after the session completes (recorded
inputs must stay readable); the live-execution protection ("used/produced by a live
session") ends when the session closes.

### Protected dependencies (C05B)

A `temp` file referenced by a protected item is classed `pinned` and never
pending-expired. Covered references:

- a live **artifact attachment** (`obj_artifact_files`) or a file in a live artifact
  folder — class `artifact` (existing behavior);
- a **Work manifest** pin (file or version) or a file used/produced by a live Work
  session — class `pinned` (existing behavior);
- a file id (`file_<16 hex>`) mentioned in a live **authored document** (inline
  text/markdown/data file content) or in a live **artifact revision** markdown — e.g.
  an embedded `/api/v1/files/<id>/content` link. This "dependency" protection is new
  in C05B (`dependencyReferenceFileIds` in `files-retention.ts`); GC re-checks it and
  reclassifies the dependency to `pinned` instead of expiring it.

## Pending-transfer max retention (C05B)

Ken's 2026-12-19 storage consideration: *unattested files should not be allowed to
accumulate indefinitely in R2 when an agent is disconnected, uninstalled, or never
successfully configured.* Orbit Files is a transfer and access layer, not indefinite
cloud storage. C05B adds a configurable maximum retention for **unattested
temporary-transfer files**.

**Rule.** A live file with `retention_class = 'temp'`, `durable_at IS NULL` (no
confirmed durable copy) and no expired marker is a *pending transfer*. It becomes
expiry-eligible at

```
pending_deadline = max(created_at, policy_started_at) + max_retention
```

`retentionStateOf` reports it `expired` at/after that deadline; GC phase 2a marks
it expired (`data_json.retention_state = 'expired'`, `data_json.expiry_reason =
'pending_retention'`, `pending_expired_at`), writes `file.expired` with
`reason:'pending_retention_expired'`, and phase 3 collects the blob through the
normal sweep (no extra cron). Attested files are governed only by the durable TTL +
freshness gate above, never by the pending deadline. Legacy rows
(`retention_class IS NULL`) stay untouched; the legacy transition is not run.

**Prospective / existing files.** `policy_started_at` is an explicit effective
timestamp (`FILES_PENDING_POLICY_STARTED_AT` = `2026-12-19T22:45:00.000Z`, override
`ORBIT_FILES_PENDING_POLICY_STARTED_AT`). Because the deadline uses
`max(created_at, policy_started_at)`, a pre-existing unattested temp row gets the
full notice window starting at cutover — no existing file can become immediately
due.

**Config (env on the worker, read by core):**

| Var | Default | Meaning |
|---|---|---|
| `ORBIT_FILES_PENDING_MAX_DAYS` | `30` | max retention for pending transfers |
| `ORBIT_FILES_PENDING_MAX_SECONDS` | — | accelerated-test override for the max (wins over days when set) |
| `ORBIT_FILES_PENDING_WARN_DAYS` | `7` | first Inbox warning window before the deadline (`0` disables) |
| `ORBIT_FILES_PENDING_FINAL_WARN_DAYS` | `1` | optional final warning window (`0` disables) |
| `ORBIT_FILES_PENDING_WARN_SECONDS` / `ORBIT_FILES_PENDING_FINAL_WARN_SECONDS` | — | accelerated-test overrides for the warning windows |
| `ORBIT_FILES_PENDING_POLICY_STARTED_AT` | `2026-12-19T22:45:00.000Z` | prospective policy effective timestamp |

**Upload-time disclosure.** `POST /api/v1/files` includes `pending`:
`{ pending_expires_at, max_days, warn_days, policy }` (`pending_expires_at` is null
for authored/artifact/pinned files). `fileView` (`GET /files/:id`, lists) also
carries `pending_expires_at` for the UI (C06). The policy text: *"Orbit Files keeps a file
until your agent saves a confirmed local copy. If no agent confirms it within 30
days, the file is removed. Connect your agent, or download the file to keep it."*
`orbit files push` prints the same terms (and `--json` echoes the response).

**Inbox warning.** Inside the warning window GC creates a user-visible Inbox item
(the existing `orbit.inbox` object through `createInboxItem` — no LLM, no new cron)
naming the file, the removal date, both remedies (reconnect the agent — the bridge
persists/attests automatically — or download the file) and linking the file as a
structured ref (`refs: [{kind:'file', id, label}]`). One item per `(file, stage)`,
deduplicated by Inbox `external_id`: `pending-retention:<file_id>:warn` and
`pending-retention:<file_id>:final`. Never created for attested, protected or
deleted files. Body/title builder: `pendingWarningContent` (`files-gc.ts`).

**Admin counters** (`GET /api/v1/admin/storage`): `install.pending_files`,
`install.pending_soonest_expires_at`, `install.pending_warnings_sent`,
`install.pending_expired_files`, `install.pending_expired_total`,
`install.pending_max_days`, `install.pending_policy_started_at` and
`install.limits.pending_*`; per workspace `pending_files`,
`pending_soonest_expires_at`, `pending_warnings_sent`, `pending_expired_files`.
GC summary adds `pending_expired` and `pending_warnings`.

**Schema (0028_pending_retention.sql).** Additive only: an index for the pending
scan and `schema_version = '0028'`. No new columns — the deadline is derived from
`created_at` + the policy start config, warnings dedupe through Inbox
`external_id`, and pending-expired rows reuse the existing `retention_state` marker
with `expiry_reason`.

**Safeguards recap.** Authored documents, artifact attachments/folders, pinned
items, live Work sessions, protected dependencies and legacy rows are never
pending-expired. Explicit deletion, the existing workspace and installation-wide
quotas, and their accounting are unchanged.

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
(`?hide_expired=1` hides them). (Pending-expired transfers keep the same metadata
row and 410 `file_expired` content behavior — they have no durable copy to retrieve.) Re-uploading the local copy to the same id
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
2. a. pending-transfer retention (C05B): warn about and pending-expire unattested
   `temp` files at their `pending_deadline` (re-checking protections, see above);
   b. expire due attested `temp` files (re-checking protections, see above);
3. collect unreferenced blobs, delete the R2 object, delete the row, decrement
   `obj_storage_usage` counters (`releaseBlobBytes`);
4. hard-delete unreferenced tombstones;
5. prune `obj_rate_limits` windows older than 48 h and `committed`/`released`
   reservations older than 7 d.

Summary: `{at, scope, workspace_id, workspaces, files_expired, pending_expired,
pending_warnings, files_reclassified, blobs_deleted, bytes_freed,
tombstones_deleted, reservations_released, orphans_deleted, rate_limits_pruned,
reservations_pruned, jobs_pruned, leases_released, dry_run}` (`files_expired`
includes `pending_expired`) stored in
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

`tests/objects/files-pending-retention.test.mjs` (11 tests, C05B) — config defaults +
seconds overrides; `retentionStateOf` pending deadline; upload response pending terms;
warning once per `(file, stage)` + final warning + pending expiry + blob collection;
attested/deleted files never warned and attested files unaffected by the pending
deadline; safeguards (authored / artifact / pinned / protected dependencies / legacy);
grandfathered pre-policy rows; admin/storage counters; quotas unchanged; workspace
scope.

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
