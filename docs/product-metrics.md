# Product metrics (beta readiness)

The beta product-metrics contract implemented by `GET /api/v1/admin/kpis` in
`worker/objects/admin-metrics.ts` and `worker/objects/admin-product-metrics.ts`.
The admin API is read-only and PII-free: every value is a count, rate, timestamp
or fixed label. No emails, names, user ids, workspace ids, titles, bodies or
payloads are ever returned.

The existing KPI keys (`dau`, `wau`, `mau`, `engaged_users_28d`,
`returning_users_30d`, `dispatches_delivered_30d`, …) are unchanged. This
document covers the additive fields introduced for Requirement 6. Every new
metric carries the existing `{ external, owner, unit, status }` shape with
`status` one of `ok`, `partial_history`, `insufficient_history` (see
[admin-api.md](admin-api.md#history-completeness-status)).

## Where to read the values

- `metrics.<name>` — headline numbers, split `external` (the default branch:
  real external users only) and `owner` (Ken's own accounts/workspaces), each
  with `unit`, `status`, optional `denominator`, `goal` and `components`.
- `product_metrics` — the detailed breakdowns that do not fit a single number:
  - `engaged_beta` — the `engaged_beta_users_7d` goal (`X of 5`),
  - `last_meaningful_activity` — aggregate recency buckets and quiet activated
    users,
  - `surfaces` — Dispatches / Inbox / Artifacts / Work, 24 h and 7 d, split by
    human vs agent authorship, plus dispatch reader reactions and the
    human-session dispatch read signal,
  - `adoption` — multi-surface users, users initiating work, full-loop users,
    recurring-workflow users,
  - `movements` — changes over the last 24 h and 7 d,
  - `limitations` — the explicit list of things that are not measured.

## Exclusions (applied to every metric)

All exclusions are implemented in `worker/objects/admin-classify.ts` and re-used
by `admin-product-metrics.ts`:

| Excluded | Rule |
|---|---|
| Owner accounts / workspaces | `ORBIT_ADMIN_OWNER_EMAILS` / `ORBIT_ADMIN_OWNER_WORKSPACES`, explicit `obj_account_classes` class `owner`, a single-member workspace whose only member's email is owner. Owner activity is reported in the `owner` branch but never in `external`. |
| Test / synthetic / clean-room accounts | explicit `obj_account_classes` classes `test`, `synthetic`, `cleanroom`, `clean-room`, `qa`, `fixture`, `dummy`, `probe`, `smoke`, `e2e`; emails on `example.test`, `example.com`, `example.invalid`, `example.org`; local parts carrying a `test|probe|e2e|fixture|dummy|synthetic|cleanroom|clean-room|qa` token; Ken's plus-aliases `ken+…@lumenthreadlabs.com`; workspaces with `settings_json.synthetic=true`, a test token in the id/slug, or only test-class members. |
| Cross-branch mismatch | A human identity must belong to the workspace's branch: an external user in an external workspace, an owner user in an owner workspace. A mismatch (e.g. an owner acting inside an external workspace) counts in neither branch. |
| Synthetic / maintenance events | `obj_events` with a non-human `actor`, an excluded type prefix (`agent.`, `runner.`, `auth.`, `key.`, `membership.`), or truthy `payload_json.maintenance`. Reported in `excluded.synthetic_events_excluded_in_window`. |
| Agent-only background activity | Agent principals (`key_…`, `agent:…`, `bridge:…`, `runner:…`, `tok_…`, known `obj_api_tokens.id`, `openclaw`, `inbox-sync`) are never "qualifying human activity". Their work is reported only in the `agent` surface split and as agent-generated deliverables. |
| Automation / system records | Authors `early-access`, `system`, `maintenance`, `migration`, `import`, `admin`, `setup` are not agent deliverables and are classified `other` (never human or agent). |

Invitation counts also exclude owner and test emails: an invitation is counted
only when its email classifies `external`.

## Definitions

### External user

A registered account in Better Auth `user` ∪ `obj_users` (status != `disabled`),
deduped by lowercased email with the earliest `created_at` kept, whose email /
user classification is `external`. Invitations and early-access rows are not
registered users.

### Qualifying human activity

An `obj_events` row or `obj_inbox_executions` row (`actor_kind='human'`) by a
human user id in a workspace of the same branch class, excluding synthetic /
maintenance events and excluded event prefixes. Agent-only background activity
never counts.

- **Daily active user (DAU)** — external users with ≥ 1 qualifying human activity
  in the trailing 24 hours (`dau`).
- **Weekly active user (WAU)** — same, trailing 7 days (`wau`).
- **Users active ≥ 3 distinct days in last 7 days** — `active_3_days_7d`:
  external users with qualifying human activity on ≥ 3 distinct UTC calendar
  days inside the trailing 7 days. Denominator: `wau`.
- **Returning external users** — `returning_users_30d` (existing): ≥ 2 distinct
  active UTC days in trailing 30 d. `returned_7d`: active in the trailing 7 d
  whose earliest observed qualifying activity is before the 7-day window
  (30-day lookback). The two are separate and never conflated.
- **Last meaningful activity** — the maximum qualifying human activity timestamp
  per external user within the 30-day lookback. Exposed only as aggregate
  buckets (`active_24h`, `active_2_to_7d`, `active_8_to_30d`,
  `inactive_over_30d_or_none`) over registered external users, plus
  `activated_quiet_7d`: activated users with no qualifying human activity in the
  last 7 days.

### Connected agent

An external workspace with an unrevoked runner credential that has been used:
`obj_api_tokens` (`kind='runner'`, `last_used_at IS NOT NULL`, `revoked_at IS
NULL`) or an `obj_runner_activity` row with `last_used_at`. Users are members of
such a workspace. Reported as `users_with_connected_agent` (same definition as
the existing `agent_connected_users`, which is kept).

### Genuine agent-generated deliverable

A human-visible object authored by an agent principal into a workspace of the
user's branch: a **published** `orbit.dispatch`, an `orbit.inbox` item, an
`orbit.decision`, or an `orbit.artifact` creation or revision (`obj_revisions`
on an artifact). The author must be an agent principal (known `obj_api_tokens.id`,
`openclaw` / `inbox-sync`, or a `key_`/`agent:`/`bridge:`/`runner:`/`tok_`
prefix) and never `early-access` / `system` / maintenance. Background
`agent.write` events, raw file writes, agent-only activity and human-authored
objects are not deliverables. Reported as `users_with_genuine_agent_deliverable`
(distinct external users who are members of a workspace that received one).

### Activated user

An external user whose workspace has (a) a connected agent and (b) at least one
genuine agent-generated deliverable. `activated_users` reports the intersection;
`components.connected_agent` and `components.genuine_agent_deliverable` report
the two sets. Denominator: `registered_users`.

Activation time = the later of the workspace's **first durable agent use** and
its first genuine agent deliverable, earliest across the user's workspaces.
Durable first-use signals are the one-time `onboarding.runner_first_auth`
`obj_events` row (written by the hosted `verifyKey` path at a runner key's first
successful use) and the earliest `obj_agent_actions` row for the workspace; when
neither exists (legacy history) the first genuine agent deliverable is the
earliest durable evidence the agent was live and is used as the timing fallback.
`obj_api_tokens.last_used_at` and `obj_runner_activity.last_used_at` are
rewritten on every authenticated agent request and are **never** used for
activation timing (a polling agent does not create a new activation).
`new_activations_7d` counts activations in the trailing 7 days.

- **Signup-to-activation conversion** — `signup_to_activation_conversion`:
  `activated_users / registered_users` (rate rounded to 2 decimals; `null` at
  denominator 0), with `numerator` and `denominator` reported.

### Engaged beta user

`engaged_beta_users_7d`: an external user with **all three** of:
1. a connected agent,
2. a genuine agent-generated deliverable, and
3. qualifying human activity on ≥ 3 distinct UTC days in the rolling 7-day
   window.

The response reports the three component counts so a small sample is
transparent. The goal is tracked as `goal: 5` on the metric and in
`product_metrics.engaged_beta` (`goal`, `current_external`,
`remaining_to_goal`, `met`). This is a new definition; the existing
`engaged_users_28d` (≥ 2 active days in 28 d + any meaningful action) is kept
unchanged and is not relabelled.

### Invitations

Live invitation semantics, not the overloaded `obj_early_access.status`:

- `invitations_outstanding` — distinct external emails with an unexpired,
  unused / unaccepted invitation row (`obj_invitations.used_at IS NULL AND
  expires_at > now`, or `obj_workspace_invitations.accepted_at IS NULL AND
  expires_at > now`).
- `invitations_accepted` — distinct external emails with `obj_invitations.used_at`
  or `obj_workspace_invitations.accepted_at` or `obj_early_access.accepted_at`.
- `invitations_expired` — distinct external emails with an expired, unused /
  unaccepted invitation row (`expires_at <= now`).
- `early_access_invited_without_live_invitation` — distinct external emails with
  `obj_early_access.status='invited'` and no live invitation (the old status is
  not a live invitation).

Invitation counts are point-in-time (not windowed). When none of the invitation
tables exist or they contain no rows the metrics report `insufficient_history`
with `null` values. Owner/test emails are excluded.

### Surface usage

Trailing 24 h and 7 d, in external (and owner) workspaces, with attribution:

- `human` — author is a known human identity in a workspace of the same class.
- `agent` — author is an agent principal (definition above).
- `other` — any other author (`early-access`, `system`, unknown); counted
  separately and never as human or agent.

Each split reports `{ total, human, agent, other }` per branch; distinct-user
helpers per surface are `users_7d.human_users_7d` (distinct human actors) and
`users_7d.agent_recipient_users_7d` (distinct external members of workspaces
that received an agent-authored item).

- **Dispatches** — `delivered`: published `orbit.dispatch` objects whose
  `data_json.published_at` (fallback `updated_at`, `created_at`) is in the
  window. There is no per-recipient delivery table, so published = delivered.
  `read`: human-session reads recorded by the Feed (see **Dispatch read**
  below), with 24 h / 7 d `total`/`human`/`agent`/`other` splits,
  `users_7d`, `dispatches_read_7d` (distinct human reader–Dispatch pairs in
  the trailing 7 d), `readers_7d` (distinct external human readers),
  `instrumented_since` and `status`. `feedback`: `orbit.dispatch_feedback`
  objects by `data_json.type` — `useful`, `already_knew`, `not_relevant`,
  `acted_on` (plus `other`, `total`, `external_users` distinct human reactors)
  in external workspaces, 24 h and 7 d.
- **Inbox** — `delivered`: `orbit.inbox` objects created in the window.
  `acted`: **distinct** `orbit.inbox` items with an `obj_inbox_executions` row
  `outcome IN ('work','execute')` and `status IN ('queued','running','succeeded')`
  (an item acted twice counts once, the same unit as the pre-existing
  `inbox_items_acted_30d`), attributed by `actor_kind` (human > agent > other so
  `total = human + agent + other`). `read`: **distinct** items with
  `outcome='read'` and `status='succeeded'`, same attribution rule.
- **Artifacts** — `created`: `orbit.artifact` objects created in the window,
  split by `created_by`. `revised`: `obj_revisions` on artifact objects created
  in the window, split by `actor` (an agent-authored revision is a genuine
  agent deliverable even when the artifact itself was human-created).
- **Work** — `initiated`: `orbit.work` objects created in the window, split by
  `created_by` (human-initiated is the adoption signal). `completed`:
  `orbit.work` with `data_json.state='completed'` and
  `COALESCE(data_json.completed_at, updated_at)` in the window, split by who
  initiated it.

### Dispatch read (human-session signal)

A Dispatch is "read" when a signed-in person opens its detail view in the Feed
(the Feed list itself is not a read) or opens the structured Daily Report
(`/report/<date>`), which renders the Dispatch mirrored with
`slug = report_date`. The browser then posts one behavioral
observation: `POST /api/v1/objects/:id/behavior` with
`signal: 'dispatch_read'`, `source: 'orbit-feed'`, and an idempotency key
`dispatch-read:<object id>:<session token>`, stored as
`obj_events.type = 'behavior.dispatch_read'` with the person's user id as
`actor`. The observation is a raw behavioral event, never a rating or
preference label.

- **Once per session.** The first open of a Dispatch in a browser session
  stores a token in `sessionStorage`; reloads, re-renders and repeated clicks
  in that session send nothing new (and the idempotency key makes a duplicate
  POST a no-op). A later session records a fresh observation.
- **Human only.** The write route refuses any non-`user` principal (agent keys,
  Bridge, background callers) with `403 human_only`, and only accepts a
  published `orbit.dispatch` in the caller's workspace. Attribution in the
  metrics still classifies the actor, so any unexpected actor appears in the
  `agent`/`other` split and never as a human reader.
- **Counting.** `product_metrics.surfaces.dispatches.read` reports 24 h / 7 d
  splits (`total`/`human`/`agent`/`other` per branch), `users_7d`,
  `dispatches_read_7d` (distinct human reader–Dispatch pairs in the trailing
  7 d — repeat sessions collapse), `readers_7d` (distinct external human
  readers), `instrumented_since` and `status` (`partial_history` while the
  7-day window starts before the first recorded read, **and** while no read has
  been recorded yet — `instrumented_since` is then `null`, so a zero can never
  read as a complete week of zero reads; `insufficient_history` without an
  events source). `metrics.dispatches_read_7d` carries the same
  pair count with its `readers` block and `read_events_7d` split.
- **Qualifying human activity.** Like every `behavior.*` event, a read is
  qualifying human activity for DAU/WAU/active-days/`engaged_beta_users_7d`
  when the actor is a human in the matching workspace branch; it is also a
  `dispatches` surface action for multi-surface adoption.
- **No backfill.** Reads before `instrumented_since` were never recorded and
  are never estimated.

### Adoption depth (trailing 7 days, external)

- `users_multi_surface_7d` — external users with human activity on ≥ 2 distinct
  surfaces. Surfaces: Inbox (human inbox execution), Work (human-created Work or
  human inbox `work`/`execute`), Artifacts (human artifact creation or
  revision), Files (human file creation), Dispatches (human-authored published
  dispatch, human dispatch read or human dispatch reaction).
- `users_initiated_work_7d` — external users who created a Work session or had
  a human Inbox outcome `work`/`execute` in the window.
- `users_full_loop_7d` — external users who are members of a workspace where, in
  the same external workspace inside the trailing 7 days, there is (a) a human
  Inbox act (`outcome IN ('work','execute')`, `status IN
  ('queued','running','succeeded')`), (b) a completed Work session, and (c) a
  genuine agent-generated deliverable. `workspaces_full_loop_7d` reports the
  workspace count behind it.
- `users_with_recurring_workflow` — external users in an external workspace with
  ≥ 1 active (status != `removed`) `obj_workflow_installations` row;
  `workspaces_with_recurring_workflow` and
  `workspaces_with_multiple_workflows` (≥ 2 distinct workflow definitions) are
  reported alongside. See the limitation below.

### Movements (last 24 h and 7 d)

`product_metrics.movements['24h']` and `['7d']` each report counts only:

- `newly_activated` — external users whose activation time (durable first agent
  use and first genuine agent deliverable; never `last_used_at`) is in the
  window.
- `returned` — external users active in the window whose earliest observed
  qualifying activity is before the window (30-day lookback).
- `first_work_completed` — external users whose first ever completed Work
  session (per workspace) is in the window.
- `new_surface` — external users with a human surface action in the window and
  no use of that surface in the 30-day lookback before the window.
- `quiet_after_activation` — activated external users with no qualifying human
  activity in the window.

Each carries `status` (`ok` / `partial_history` / `insufficient_history`)
against the 30-day lookback.

## Known limitations (stated, never approximated)

1. **Dispatches delivered = published.** No per-recipient delivery table exists.
2. **Dispatch read is a minimal human-session signal, not a full read log.**
   Only a signed-in browser session that opens a published Dispatch detail in
   the Feed (note, report, or Daily Report at `/report/<date>`) can record
   `behavior.dispatch_read` (once per session). Reads before
   `instrumented_since` were never recorded and are never estimated; before
   any read is recorded `instrumented_since` is `null` and `status` is
   `partial_history` (never a confident `ok`/0); opening does not mean the
   Dispatch was fully read or found useful.
3. **`obj_early_access.status='invited'` is not a live invitation.** Outstanding
   and expired use live invitation rows; stale `invited` rows are reported
   separately.
4. **30-day lookback for returning/movements.** Activity older than 30 days is
   not examined; `returned_7d`, `new_surface` and movement counts use the
   30-day lookback and report `partial_history` when the source starts later.
5. **Recurring workflows cover Orbit-managed installations only.** Native
   `openclaw cron` / `hermes cron` schedules are invisible to Orbit and are never
   estimated.
6. **Small samples.** Rates are rounded to 2 decimals; existing insights carry
   `caveat: 'small_sample'` below 10 and the report should prefer counts over
   percentages while the beta has ≤ 5 users.
7. **History completeness.** A metric whose window starts before its source's
   earliest row is `partial_history` with `complete_since`; a source with no
   rows is `insufficient_history` with a null value. No zero is fabricated.
   A multi-source metric is only as complete as its **newest** required source
   (for example `engaged_beta_users_7d` is `partial_history` whenever
   `active_3_days_7d`, the credential source or the deliverable source is).
   The dispatch-read metric is `partial_history` whenever no read has been
   recorded yet (`instrumented_since: null`), never `ok` with a zero.

## Verification

`tests/objects/admin-product-metrics.test.mjs` covers the definitions,
human-vs-agent attribution, owner/test/clean-room/synthetic/early-access
exclusions, contamination toggling (removing an explicit class exposes the
account, restoring it hides it again), PII-free responses, the HTTP endpoint,
empty-install `insufficient_history`, and regression fixtures for the C04
defects: a polling agent on an old workspace is never a new activation, an
agent-authored revision alone is a genuine deliverable, multi-source status is
governed by the newest source, a zero-read week is `partial_history`, and an
inbox item acted twice counts once. `tests/objects/admin-metrics.test.mjs`
keeps the original KPI contract assertions. `tests/browser/dispatch-read.test.mjs`
drives the built bundle and proves the Daily Report route (`/report/<date>`)
posts one read per session for its mirrored Dispatch.
