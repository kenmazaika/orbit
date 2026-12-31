# Admin analytics API

Read-only, narrowly scoped product analytics for the Orbit install. Both endpoints
answer with a documented JSON contract for Ken's daily metrics report and for the
personal Hermes / OpenClaw agents.

- Auth: administrative key (`Authorization: Bearer orb_admin_live_…` or
  `orb_admin_test_…`), scope `admin:analytics:read`, issued only by the operator
  CLI (`scripts/admin-keys.mjs` in the hosted overlay). Workspace keys
  (`orb_live_…` / `orb_integration_…`) and human sessions get `403 admin_required`.
- Surface: `GET /api/v1/admin/kpis`, `GET /api/v1/admin/insights`,
  `GET /api/v1/admin/storage` (operational storage counters, G09),
  `GET /api/v1/admin/keys` (key metadata). Any non-GET
  on `/api/v1/admin/*` is `405 method_not_allowed`.
- Headers: `content-type: application/json; charset=utf-8`,
  `cache-control: no-store`.
- Audit: every call writes one `obj_admin_audit` row (`action='api.call'`,
  route template, status, query **key names** only).
- Privacy: responses carry ids-free counts, rates and timestamps only. No emails,
  names, workspace ids, titles, bodies, revision/file content or agent payloads.

`schema_version: 1` is part of both contracts; changes are additive and a
breaking shape change bumps the version.

## Classification (owner / test / synthetic / external)

Implemented in `worker/objects/admin-classify.ts`. Sources are checked in order:

1. `obj_account_classes` explicit rows (`subject_type` `email` | `user` | `workspace`).
   An explicit row is authoritative: `owner`, `external`, `synthetic`/`test`, or one
   of the test-class aliases `cleanroom`, `clean-room`, `qa`, `fixture`, `dummy`,
   `probe`, `smoke`, `e2e` (all treated as excluded test classes).
2. `ORBIT_ADMIN_OWNER_EMAILS` / `ORBIT_ADMIN_OWNER_WORKSPACES` env (comma lists).
3. Heuristics:
   - test email: domain in `example.test`, `example.com`, `example.invalid`,
     `example.org`; local part carrying a `test|probe|e2e|fixture|dummy|synthetic|cleanroom|clean-room|qa`
     token separated by `._+-`; or Ken's own plus-addressed mailbox aliases
     (`ken+…@lumenthreadlabs.com`). The alias rule is deliberately narrower than a
     domain rule: `ken@` and any other mailbox on the domain are untouched.
   - synthetic workspace: `settings_json.synthetic === true`; the workspace
     id/slug carries the same token; or every member's email classifies as test.
   - owner workspace: single-member workspace whose only member's email
     classifies as owner.
4. Otherwise `external`.

Everything that is `test` or `synthetic` is excluded from every metric and
reported under `excluded` / `test_excluded`. Test identities are never counted,
even if they have real activity.

Synthetic activity: `obj_events` rows whose `actor` is not a known human user id
(`obj_users.id`), whose `type` starts with `agent.`, `runner.`, `auth.`, `key.`
or `membership.`, or whose `payload_json.maintenance` is truthy are excluded.
The count of such rows in the 30-day window is
`excluded.synthetic_events_excluded_in_window`.

For a human activity / meaningful-action row to count in a branch, the user's
class and the workspace's class must match (external user in an external
workspace, or owner in an owner workspace). A mismatch (for example an owner
account acting inside an external workspace) counts in neither branch.

## GET /api/v1/admin/kpis

Bare object, `schema_version: 1`, `generated_at` / `as_of` (UTC ISO),
`scope: "external"`, `windows` (`day: 24h`, `week: 7d`, `month: 30d`,
`engaged: 28d`), `population`, `metrics`, `product_metrics`, `excluded`,
`data_completeness`.
Every metric carries `{ external, owner, unit, status }` plus an optional
`denominator` and feature-specific fields. `external` is the default branch
(excludes owner and test); `owner` is Ken's own activity.

`product_metrics` is the additive beta product-metrics block defined in
[product-metrics.md](product-metrics.md): the `engaged_beta_users_7d` goal
(`X of 5`), last-meaningful-activity buckets, surface usage with human vs agent
attribution, adoption depth, movements and the explicit limitations list. It is
aggregate-only and never carries emails, names, ids or content.

### Population

- `registered_users` — real accounts, deduped by lowercased email across Better
  Auth `user` and `obj_users` (status != disabled), earliest timestamp kept.
  Invitations/early-access requests are **not** registered users (they feed the
  onboarding insight). Split `{external, owner, test_excluded}`.
- `workspaces` — rows in `obj_workspaces`, classified as above.

### Identity + activity definitions

- `new_users_7d`, `new_users_30d` — registered users with identity `created_at`
  inside the window, by branch.
- Human activity — distinct users with at least one of:
  - an `obj_events` row in the window that is not synthetic (see above), or
  - an `obj_inbox_executions` row with `actor_kind='human'` in the window.
- `dau` / `wau` / `mau` — distinct users with human activity in the last
  24 h / 7 d / 30 d.
- `returning_users_30d` — users with human activity on **≥ 2 distinct UTC
  calendar days** in 30 d. Denominator: `active_users_30d` (= `mau`).
- Meaningful action (any of):
  - artifact created (`obj_objects` `orbit.artifact`, `created_by` = user)
  - artifact revision (`obj_revisions` joined to an `orbit.artifact`, `actor` = user)
  - Work session started (`obj_objects` `orbit.work`, `created_by` = user)
  - file created (`obj_objects` `orbit.file`, `created_by` = user)
  - Inbox acted upon (`obj_inbox_executions`, human actor, `outcome IN ('work','execute')`,
    `status IN ('queued','running','succeeded')`)
  - Dispatch published (`obj_events` `dispatch.published`, `actor` = user)
- `engaged_users_28d` — users with ≥ 2 distinct UTC activity days in 28 d **and**
  ≥ 1 meaningful action in 28 d. Denominator: `mau`.
- `first_action_users` — users with ≥ 1 meaningful action ever. Denominator:
  `registered_users`.
- `agent_connected_users` — users in a workspace with ≥ 1 used, non-revoked agent
  credential: `obj_api_tokens.last_used_at IS NOT NULL AND revoked_at IS NULL`
  (hosted) or an `obj_runner_activity` row (self-hosted). Also reports
  `workspaces_with_agent` (external) and `owner_workspaces_with_agent`.
  Denominator: `registered_users`.

### Feature metrics (30-day window)

- `dispatches_delivered_30d` — `obj_objects` `orbit.dispatch`, `status='published'`,
  `data_json.published_at` in window. There is no per-recipient delivery table,
  so published = delivered/available.
- `inbox_items_acted_30d` — distinct `object_id` in `obj_inbox_executions` with
  `outcome IN ('work','execute')` and `status IN ('queued','running','succeeded')`.
- `inbox_items_read_30d` — distinct `object_id` with `outcome='read'`,
  `status='succeeded'`.
- `artifacts_created_30d` — `obj_objects` `orbit.artifact` created in window.
- `artifact_revisions_30d` — `obj_revisions` on `orbit.artifact` objects in window.
- `work_sessions_started_30d` — `obj_objects` `orbit.work` created in window.
- `work_sessions_completed_30d` — `orbit.work` with `data_json.state='completed'`
  and `COALESCE(data_json.completed_at, updated_at)` in window.
- `failed_agent_actions_30d` — `obj_agent_actions` `status='failed'` with
  `COALESCE(completed_at, created_at)` in window.

### Product / beta metrics (Requirement 6, additive)

Definitions, formulas, exclusions and limitations are in
[product-metrics.md](product-metrics.md). Headline additions to `metrics`:

- `users_with_connected_agent` — used, non-revoked runner credential (same
  definition as `agent_connected_users`, kept).
- `users_with_genuine_agent_deliverable` — external users whose workspace
  received a genuine agent-generated deliverable (published Dispatch, Inbox
  item, decision, or Artifact creation/revision authored by an agent principal;
  never `early-access`/system).
- `activated_users` — connected agent AND genuine agent deliverable;
  `components` reports both sets. Denominator: `registered_users`.
- `signup_to_activation_conversion` — `activated_users / registered_users`
  with `numerator` and `denominator`.
- `active_3_days_7d` — external users with qualifying human activity on ≥ 3
  distinct UTC days in the trailing 7 days. Denominator: `wau`.
- `returned_7d` — active in trailing 7 d with earliest observed activity
  before the 7-day window (30-day lookback). Separate from `returning_users_30d`.
- `new_activations_7d` — activation time in the trailing 7 days; activation
  time is the later of the workspace's first durable agent use
  (`onboarding.runner_first_auth` event or earliest `obj_agent_actions` row)
  and first genuine agent deliverable (never `last_used_at`).
- `engaged_beta_users_7d` — connected agent + genuine agent deliverable +
  qualifying human activity on ≥ 3 distinct UTC days in the rolling 7 days;
  carries `goal: 5` and `components`. Distinct from `engaged_users_28d`.
- `invitations_outstanding` / `invitations_accepted` / `invitations_expired` —
  live unused `obj_invitations` / `obj_workspace_invitations` semantics over
  external emails only; `early_access_invited_without_live_invitation` reports
  stale `obj_early_access.status='invited'` rows separately.
- `dispatches_read_7d` — distinct (human reader, published Dispatch) pairs
  opened in the Feed or the structured Daily Report (`/report/<date>`) in the
  trailing 7 days, from the human-session `behavior.dispatch_read` signal (once
  per browser session and Dispatch; the write route refuses non-user
  principals). Carries `readers` (`external`/`owner` distinct human readers),
  `read_events_7d` splits, `instrumented_since` and `status` (`partial_history`
  while the window predates `instrumented_since` or while no read is recorded
  yet, so a zero is never presented as complete).

`product_metrics` carries the surface splits (Dispatches delivered with
`human`/`agent`/`other` authorship and reader reactions, the human-session
`dispatches.read` signal with `dispatches_read_7d`/`readers_7d`; Inbox
delivered/acted/read; Artifacts created/revised; Work initiated/completed),
adoption depth (`users_multi_surface_7d`, `users_initiated_work_7d`,
`users_full_loop_7d`, `users_with_recurring_workflow`), movements (`24h`, `7d`),
`last_meaningful_activity` buckets and the `engaged_beta` goal block.

Dispatches delivered counts published dispatches (no per-recipient delivery
table). Dispatch read comes from one human-session signal posted when a
signed-in person opens a published Dispatch detail in the Feed; reads before
`instrumented_since` were never recorded and are never estimated. No agent,
Bridge or background caller can record a read. `obj_early_access.status='invited'` is not a live invitation.
Recurring-workflow counts cover Orbit-managed `obj_workflow_installations` only
(native `openclaw cron` / `hermes cron` schedules are invisible and never
estimated).

### History completeness (`status`)

- `ok` — the metric's window starts on or after the source's earliest observed
  row.
- `partial_history` — the window starts before the source's earliest row; the
  value is the observed count and `complete_since` names the earliest
  complete window start. Never read it as a complete window. Multi-source
  metrics use the newest (least complete) required source. The dispatch-read
  metric is `partial_history` whenever no read has been recorded yet.
- `insufficient_history` — the source has no usable rows at all; `external` and
  `owner` are `null` (no fabricated zero).

`data_completeness.sources` lists the earliest observed timestamp per source
(`events_since`, `inbox_executions_since`, `users_since`, plus `objects_since`,
`revisions_since`, `agent_actions_since`, `agent_credentials_since`).

## GET /api/v1/admin/insights

Structured aggregated observations with fixed ids; no prose answers, no AI
service, no dashboard. `sample` = `{external_users, external_workspaces,
window:"30d"}`. Every observation has `id`, `question`, `denominator`,
`denominator_name`, `counts`, `rates`, and `caveat:"small_sample"` whenever the
denominator is below 10. Rates are `count / denominator` rounded to 2 decimals,
`null` at denominator 0. Counts are what the sources contain; insights never
extrapolate history.

| id | denominator | counts |
|---|---|---|
| `onboarding.dropoff` | invited external emails in 30 d (`obj_early_access` ∪ `obj_invitations` ∪ `obj_workspace_invitations`) | `invited`, `registered`, `workspace_member`, `agent_connected`, `first_meaningful_action`, `returning` |
| `agent.connection` | registered external | `connected_workspace`, `connected_and_used`, `runner_keys_used`, `runner_keys_never_used` |
| `retention.returning` | active external (30 d) | `active`, `two_or_more_active_days`, `active_in_prior_30d` |
| `features.usage` | registered external | `files_users`, `inbox_users`, `artifact_users`, `work_users`, `dispatch_users` (30 d, distinct users) |
| `dispatches.not_acted` | external dispatches delivered (30 d) | `dispatches_delivered`, `workspaces_with_followup_action_7d`, `dispatches_with_followup_action_7d`, `dispatches_without_followup_action_7d` |
| `artifacts.work.initiation` | registered external | `created_artifact`, `started_work`, `either`, `created_artifact_30d`, `started_work_30d` |
| `workflows.failures` | external agent actions (30 d) | `actions_total`, `actions_failed`; `by_action` (action name + total/failed, never error text), `by_inbox_execution` (outcome + total/failed) |

`dispatches.not_acted` is a workspace-level heuristic, flagged in the response
`method`: a dispatch counts as followed up when its workspace has any human inbox
execution, artifact revision, Work session or file upload in the 7 days after
publication. It is not per-user read state.

## GET /api/v1/admin/storage

Operational storage counters for the safeguards in
[`objects/storage-limits.md`](objects/storage-limits.md). Read-only, no file
content, no titles or emails; workspace ids appear here (they are needed as
operational counters) but never in `/kpis` or `/insights`.

```jsonc
{
  "schema_version": 1,
  "generated_at": "2026-12-19T17:00:00.000Z",
  "install": {
    "bytes_used": 123456789, "bytes_reserved": 0, "inflight_uploads": 0,
    "blob_count": 42, "file_count": 57,
    "bytes_blobs_sum": 123456789,          // cross-check: SUM(obj_file_blobs.size)
    "quota_bytes": 10737418240,
    "limits": { "max_file_bytes": 26214400, "workspace_quota_bytes": 2147483648,
                "upload_per_min": 120, "requests_per_min": 600,
                "max_concurrent_uploads": 4 },
    "uploads_24h": 18, "requests_24h": 640,
    "gc": { "last_run_at": null, "last_summary": null }
  },
  "workspaces": [
    { "workspace_id": "ws_…", "bytes_used": 1048576, "bytes_reserved": 0,
      "inflight_uploads": 0, "blob_count": 3, "file_count": 5,
      "quota_bytes": 2147483648 }
  ]
}
```

- `bytes_used` / `bytes_reserved` / `inflight_uploads` come from
  `obj_storage_usage` (the concurrency-safe counters the upload path reserves
  against). `bytes_blobs_sum` is `SUM(obj_file_blobs.size)` — the two should
  agree; a difference means counter drift was detected.
- `uploads_24h` / `requests_24h` sum the installation-wide `obj_rate_limits`
  windows for the last 24 h (0 when the table is absent, e.g. a core-only
  install).
- `gc` mirrors `obj_meta` key `gc:last_run`, written by the hourly GC sweep
  (G10): `{ at, workspaces, blobs_deleted, bytes_freed, files_expired,
  reservations_released, tombstones_deleted, rate_limits_pruned }`. Null until the
  first sweep runs.
- `workspaces` is ordered by `bytes_used DESC` and capped at 200 rows; the
  `limits` block carries the installation-wide values
  (`ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN`,
  `ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN`), per-workspace rates are in
  `docs/objects/storage-limits.md`.

## Classification caveats

Without `obj_account_classes` rows or `ORBIT_ADMIN_OWNER_EMAILS/WORKSPACES`,
Ken's own accounts classify as `external`. The `excluded` / `population` blocks
make a wrong classification visible: `owner_users` / `owner_workspaces` should be
non-zero on a production install that has owner classification configured.

## Admin credential management

See `evidence/admin-keys/IMPLEMENTATION.md` for token shape, issuance, rotation
and revocation (`scripts/admin-keys.mjs` in the overlay). Tokens are stored
SHA-256 only; plaintext is printed once by the operator CLI.
