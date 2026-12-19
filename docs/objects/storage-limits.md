# Storage safeguards — quotas, rate limits, concurrency and counters

Status: shared-core contract (card G09, ARCHITECTURE §4). Implementation lives in
`worker/objects/{storage-quota.ts,rate-limit.ts,admin-storage.ts}` with the upload
path in `files.ts` and the request gate in `files-api.ts`.

All limits are enforced **server-side** in the shared core for human sessions and
agent API tokens alike (`POST /files`, `PUT /files/:id/content` go through the
same code path for both principals). Frontend validation and Cloudflare billing
alerts are not relied on.

## Defaults and how to change them

Every limit is a plain wrangler `vars` value in the hosted overlay
(`~/orbit-cloud/wrangler.cloud.json` for production,
`wrangler.cloud-staging.json` for staging) with the same value as an in-code
fallback in `worker/objects/types.ts` / `limitsFrom(env)` in
`worker/objects/files.ts`. **Changing a limit = edit the var and redeploy**; an
invalid or missing value falls back to the in-code default. Tests set small
values per stack.

| Env var | Default | Meaning |
|---|---|---|
| `ORBIT_FILES_MAX_BYTES` | `26214400` (25 MiB) | Maximum individual file size |
| `ORBIT_FILES_WORKSPACE_QUOTA` | `2147483648` (2 GiB) | Maximum stored blob bytes per workspace |
| `ORBIT_FILES_INSTALL_QUOTA` | `10737418240` (10 GiB) | Maximum stored blob bytes across the installation |
| `ORBIT_FILES_RATE_UPLOAD_PER_MIN` | `30` | Upload requests per workspace per minute (`POST /files`, `PUT /files/:id/content`) |
| `ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN` | `120` | Upload requests installation-wide per minute |
| `ORBIT_FILES_RATE_REQUESTS_PER_MIN` | `120` | All `/files*` / `/folders*` requests per workspace per minute |
| `ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN` | `600` | All `/files*` / `/folders*` requests installation-wide per minute |
| `ORBIT_FILES_MAX_CONCURRENT_UPLOADS` | `4` | In-flight binary uploads per workspace (also bounds Worker memory: 25 MiB buffered per request) |
| `ORBIT_FILES_RESERVATION_TTL_SECONDS` | `120` | A reservation older than this that is still `reserved` is treated as abandoned and swept |
| `ORBIT_FILES_PENDING_MAX_DAYS` | `30` | Max retention for an unattested temporary transfer (pending transfer) before it is removed (`ORBIT_FILES_PENDING_MAX_SECONDS` overrides for accelerated tests) |
| `ORBIT_FILES_PENDING_WARN_DAYS` | `7` | Inbox warning window before a pending transfer's removal (`ORBIT_FILES_PENDING_FINAL_WARN_DAYS` default `1`, optional final warning; `0` disables) |
| `ORBIT_FILES_PENDING_POLICY_STARTED_AT` | `2026-12-19T22:45:00.000Z` | Prospective effective timestamp for pending-transfer retention; pre-existing rows get `max(created_at, policy_started_at) + max retention` |

Related limits kept unchanged: 1 MiB inline text body, ZIP manifests 200 entries /
200 MiB uncompressed, version history cap 100.

### Why these defaults (small invite-only base)

- **Install quota 10 GiB** equals R2's free-tier storage allowance, so the storage
  bill at the cap is $0/month. Five full workspaces (2 GiB each) reach the cap.
- **Per-file 25 MiB / workspace 2 GiB** were already the conservative Files limits.
- **Upload rate 30/min/workspace, 120/min/install** bounds R2 Class A operations
  (each new blob = one `PutObject`; duplicate bytes dedupe with no PutObject).
  Concurrent same-workspace uploads are additionally capped at 4.
- **Request rate 120/min/workspace, 600/min/install** bounds Class B operations
  (each content read = one `GetObject`), separate from the upload bucket so a read
  burst cannot starve uploads and vice versa.

## Cloudflare R2 pricing and limits (read 2026-12-19)

Sources:
- <https://developers.cloudflare.com/r2/pricing> — Standard storage **$0.0185 per
  GB-month** (the page notes this rate takes effect 2027-01-01 for existing
  pay-as-you-go accounts; Infrequent Access $0.01/GB-month), **Class A
  $4.50/million**, **Class B $0.36/million**, **egress free**, **DeleteObject /
  AbortMultipartUpload free**, monthly free tier **10 GB-month storage, 1 million
  Class A, 10 million Class B**.
- <https://developers.cloudflare.com/r2/platform/limits> — object size up to 5 TiB,
  single `PutObject` up to 5 GiB (we cap at 25 MiB, so every upload is a single
  Class A operation), bucket management ops 50/s.
- <https://developers.cloudflare.com/workers/platform/limits/> — scheduled Worker
  max wall time 15 minutes (the hourly GC keeps bounded batches).

Estimated monthly cost (Standard rates, 1 GB ≈ 1 GiB):

| Level | Storage / month | Class A (new blobs) | Class B (reads) | Expected total |
|---|---|---|---|---|
| Now / capped at 10 GiB | $0 (within 10 GB free) | 1,000 uploads = 0.001 M → $0 | 10,000 reads = 0.01 M → $0 | **$0/month** |
| 25 GiB | 15 GB × $0.0185 ≈ $0.28 | realistic ≤ $0.02 | realistic ≤ $0.04 | **≈ $0.30/month** |
| 100 GiB | 90 GB × $0.0185 ≈ $1.67 | realistic ≤ $0.10 | realistic ≤ $0.40 | **≈ $2.20/month** |
| Theoretical ceiling if upload rate saturated 24/7 | quota-bounded | 120/min × 43,200 = 5.18 M → 4.18 M billable ≈ $18.80 | 600/min × 43,200 = 25.9 M → 15.9 M billable ≈ $5.72 | bounded, unrealistic for this base |

GC `DeleteObject` calls are free; the hourly cron is negligible (720
invocations/month). R2 lifecycle rules are deliberately **not** used as the
enforcement mechanism — server-side quotas, reservations and the GC sweep are the
enforcement.

## Concurrency-safe accounting

Byte accounting lives in `obj_storage_usage` (one `workspace` row per workspace +
one `install` row; migration `0026_ops_storage.sql`, seeded from
`obj_file_blobs`). Every binary upload is **reserve → put → commit**:

1. **Dedupe short-circuit.** If `(workspace_id, sha256)` already exists in
   `obj_file_blobs`, the bytes are shared and no reservation/charge happens (the
   request is still counted in rate limits; the file/version rows are still
   created). Identical-byte replacements hit the existing `duplicate:true` path.
2. **Reserve** (`storage-quota.ts: reserveUpload`) — one atomic D1 batch:
   `INSERT OR IGNORE` both usage rows, then a conditional
   `UPDATE … SET bytes_reserved = bytes_reserved + n, inflight_uploads = inflight_uploads + 1
   WHERE bytes_used + bytes_reserved + n <= quota AND inflight_uploads < max`
   for the workspace and the installation quota for `install`, then insert an
   `obj_upload_reservations` row (`state='reserved'`, `expires_at = now + TTL`,
   `storage_key` set up front for orphan cleanup).
   D1 runs a batch as one transaction and serialises writes, so two concurrent
   uploads cannot both pass the same condition. If either conditional update
   reports 0 changes the other increment (and the reservation) is compensated in
   a second idempotent batch, then `429 quota_exceeded {scope, limit, used}` or
   `429 too_many_concurrent_uploads {max}` is returned.
3. **Put** — the blob bytes go to R2 at the content-addressed key.
4. **Commit** (`commitUploadReservation`) — after the `obj_file_blobs` insert
   succeeds: `bytes_used += n`, `bytes_reserved -= n`, `inflight_uploads -= 1`
   for workspace and install, reservation `state='committed'`. Counter updates
   only apply while the reservation is still `reserved`, so a retried commit
   cannot double-charge.
5. **Release** (`releaseUploadReservation`) — on any failure, lost dedupe race or
   stale sweep: reservation → `released` and counters decremented once, atomically.

Bypass analysis (each case is a test in `tests/objects/storage-limits.test.mjs`):

| Vector | Mitigation |
|---|---|
| Concurrent uploads near quota | conditional-UPDATE reservation in one atomic batch; parallel requests cannot overshoot (`bytes_used` never exceeds the limit, `SUM(obj_file_blobs.size)` stays equal to `bytes_used`) |
| Incomplete / failed upload (R2 error, exception) | reservation released in `finally`/catch; the counters return to their pre-upload values |
| Duplicate request (retry with `Idempotency-Key`) | existing 24 h idempotency marker returns the file with `duplicate:true` before any reservation |
| File replacement | new bytes are reserved and charged; the old blob stays counted until the GC frees it, so replacing cannot dodge the quota; identical bytes stay free |
| Direct agent uploads | same route and the same accounting/rate-limit code for agent tokens and human sessions |
| Abandoned upload (worker dies after reserve, or after R2 put but before commit) | TTL sweep `releaseStaleReservations` (run by the hourly GC, G10) releases expired `reserved` rows and deletes orphan R2 objects with no `obj_file_blobs` row |
| Counter drift | `bytes_used` is cross-checked against `SUM(obj_file_blobs.size)` in `GET /admin/storage`; `releaseBlobBytes` decrements both scopes when GC deletes a blob row |

Reservations are per upload; content dedupe means identical bytes stored twice in
one workspace are one blob row and count once.

## Errors

| Status | Body | When |
|---|---|---|
| `413` | `{error:'file_too_large', max}` | single file exceeds `ORBIT_FILES_MAX_BYTES` |
| `429` | `{error:'quota_exceeded', scope:'workspace'\|'install', limit, used}` | workspace or installation stored-bytes quota would be exceeded |
| `429` | `{error:'too_many_concurrent_uploads', max}` | workspace already has `ORBIT_FILES_MAX_CONCURRENT_UPLOADS` uploads in flight |
| `429` | `{error:'rate_limited', bucket:'upload'\|'request', retry_after}` + `Retry-After` header | per-workspace or install fixed-window limiter exceeded |
| `503` | `{error:'storage_unavailable', retryable:true}` | R2 put failed; the reservation is released |

Rate limits use the existing `obj_rate_limits` table (hosted migration
`migrations/cloud/0010_rate_limits.sql`) with a fixed 60-second window. Keys:
`files:req:ws:<ws>:<win>`, `files:req:install:<win>`,
`files:upload:ws:<ws>:<win>`, `files:upload:install:<win>`. Counter write errors
**fail open** (a self-hosted install without that table, or a transient D1 error,
never breaks uploads) — the same tolerance as the admin API rate limiter. Old
window rows are pruned by the GC sweep (G10).

## GC integration (G10)

`worker/objects/files-gc.ts` `runFilesGc(db, env, {now?, workspaceId?, limit?, dryRun?})`
is the hourly sweep (hosted `scheduled()` in G12; `worker/index.js` exports the same
handler for self-hosted opt-in). It uses the two `storage-quota.ts` hooks:

- `releaseStaleReservations(db, env, {now?, limit?, store?, workspaceId?})` → summary
  `{reservations_released, orphans_deleted, bytes_freed}`. Releases expired
  `reserved` reservations and deletes any R2 object whose key has no
  `obj_file_blobs` row (an orphan from a put that never committed). Objects still
  referenced by a blob row are kept.
- `releaseBlobBytes(db, workspaceId, size, now)` — decrement the workspace and
  install `bytes_used` counters when GC deletes a blob row.

GC also prunes `obj_rate_limits` windows older than 48 h and finished upload
reservations older than 7 d, and writes `obj_meta` key `gc:last_run` (install sweep)
or `gc:last_ws:<workspace_id>` (workspace-scoped run). `GET /admin/storage` reads
`gc:last_run` for its `gc` block.

Retention env vars live in the same wrangler `vars` block: `ORBIT_FILES_TEMP_TTL_SECONDS`
(default `604800` = 7 days), `ORBIT_FILES_TOMBSTONE_HOURS` (default `24`),
`ORBIT_FILES_LEGACY_GRACE_DAYS` (default `14`). See `docs/objects/retention.md`.

## Admin visibility

`GET /api/v1/admin/storage` (admin key, scope `admin:analytics:read`) returns
installation totals, effective limits, 24 h upload/request counters, the last GC
summary and the top 200 workspaces by `bytes_used`. See `docs/admin-api.md`.

## Tests

`tests/objects/storage-limits.test.mjs` (16 tests): per-file limit (human +
agent), workspace quota, installation quota across workspaces, 10-way concurrent
quota race, concurrent-upload gate, replacement accounting, identical-byte
dedupe, duplicate request, failed R2 put, agent-token path, upload rate limit,
request-volume limit, install-wide upload limit, stale reservation + orphan R2
sweep, blob-byte release hook, `/admin/storage` shape and boundary.
