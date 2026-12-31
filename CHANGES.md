# CHANGES — Sun Wukong F04: metrics gate fixes (C04-1..C04-6)

Corrective changes to the product metrics and the human-session read signal so
C04/V02 re-review on the same API surface and keys. Additive and
backward-compatible: no migration, no renamed metric, no new admin key.
`/admin/*` stays GET-only and PII-free.

- **C04-1 (High)** `worker/objects/admin-product-metrics.ts`: activation time no
  longer derives from the rolling `obj_api_tokens.last_used_at` /
  `obj_runner_activity.last_used_at` columns. It is the later of the
  workspace's first durable agent use (the one-time
  `onboarding.runner_first_auth` `obj_events` row or earliest
  `obj_agent_actions` row) and its first genuine agent deliverable; when no
  durable first-use timestamp exists the first deliverable is the timing
  fallback. A polling agent on an old activated workspace is no longer counted
  in `new_activations_7d` / `movements.newly_activated`.
- **C04-2 (Medium)**: the deliverable scan now aliases `r.actor AS created_by`
  for `obj_revisions`, so an agent-authored artifact revision counts as a
  genuine agent deliverable (and can activate / engage a user).
- **C04-3 (Medium)**: `react/src/pages/Report.tsx` `DateReportPage` posts
  `behavior.dispatch_read` for the Dispatch mirrored with
  `slug = report_date` when the structured Daily Report (`/report/<date>`) is
  opened, in the same per-session idempotent unit as the Feed detail routes;
  `worker/react-prod-assets.generated.js` rebuilt.
- **C04-4 (Medium)**: multi-source status uses the newest required source
  (`deliverableSource`, `activationSource`, `engagedSource`), so a metric is
  `partial_history` whenever any component source starts inside the window.
- **C04-5 (Low)**: dispatch-read metrics report `partial_history` (never `ok`)
  when no read has been recorded yet (`instrumented_since: null`).
- **C04-6 (Low)**: `surfaces.inbox.acted` / `read` count distinct Inbox items
  per window (an item acted twice counts once), attributed human > agent >
  other.
- **C04-7 (Low)**: every additive product metric and Inbox/Artifacts/Work
  surface block now carries a one-line `definition`; dead `deliverableWsLast7`
  removed (C04-11).
- Docs: `docs/product-metrics.md`, `docs/admin-api.md` updated for activation
  semantics, read instrumentation on `/report/<date>`, zero-read
  `partial_history`, inbox item units and multi-source completeness.
- Tests: six regression fixtures in
  `tests/objects/admin-product-metrics.test.mjs` (C04-1/2/4/5/6) and a Daily
  Report read test in `tests/browser/dispatch-read.test.mjs` (with a seeded
  report + dispatch mirror in `scripts/feedback-preview.mjs`).

---

# CHANGES — Sun Wukong S07: minimal human-session dispatch read instrumentation

Additive only; no migration, no breaking change to existing behavior events or
admin API keys. `/admin/*` stays GET-only and PII-free.

- `worker/objects/behavior.ts` adds the `dispatch_read` behavioral signal (raw
  observation with its explicit "does not mean" rule; never a rating).
- `worker/objects/api.ts`: `POST /api/v1/objects/:id/behavior` with
  `signal: 'dispatch_read'` is accepted only from a signed-in `user` principal
  and only for a published `orbit.dispatch` in the caller's workspace; agent /
  Bridge / other principals get `403 human_only`, any other object `404`.
- `react/src/dispatch-read.ts` + `react/src/pages/Content.tsx`: opening a
  Dispatch detail in the Feed (note or report) records one read observation,
  idempotent per browser session via a `sessionStorage` token and an
  idempotency key (`dispatch-read:<objectId>:<token>`). Reloads, re-renders and
  repeated clicks in the same session send nothing new; the Feed list itself is
  not a read; failures never break the page.
- `worker/objects/admin-product-metrics.ts`: `product_metrics.surfaces.dispatches.read`
  replaces the `not_instrumented` placeholder with 24 h / 7 d human/agent/other
  splits, `users_7d`, `dispatches_read_7d` (distinct reader–Dispatch pairs),
  `readers_7d`, `instrumented_since` and `status`; adds metrics
  `dispatches_read_7d` (with `readers` and `read_events_7d`); reads count as a
  `dispatches` surface action for multi-surface adoption and as qualifying
  human activity (all `behavior.*` events already were). Owner/test/agent/
  cross-branch rows are excluded by the existing rules.
- `docs/product-metrics.md`, `docs/admin-api.md`: document the signal, counting
  and the honest limitations (no backfill; zero can mean nobody opened a
  Dispatch; opening is not endorsement).
- Tests: `tests/objects/provenance-feedback-api.test.mjs` (human-only route,
  published-dispatch requirement, idempotent duplicate POST),
  `tests/objects/admin-product-metrics.test.mjs` (read counts, exclusions,
  `partial_history`, updated read assertions) and
  `tests/browser/dispatch-read.test.mjs` (real built bundle + real API: one
  event per session, no duplicate on reload, new session records again).

---

# CHANGES — Sun Wukong S06: product metrics definitions and admin metrics extension

Additive product/beta metrics on the admin analytics API. No breaking change:
`GET /api/v1/admin/kpis` keeps `schema_version: 1` and every existing metric
key/value; `GET /api/v1/admin/*` stays GET-only, read-only and PII-free.

- `worker/objects/admin-product-metrics.ts` (new) implements the Requirement 6
  definitions: external/activated user, connected agent, genuine
  agent-generated deliverable, DAU/WAU, active ≥ 3 distinct days in rolling 7 d,
  returning (`returned_7d` separate from `returning_users_30d`), last meaningful
  activity buckets, signup-to-activation conversion, engaged beta user
  (`engaged_beta_users_7d`, goal 5, with component counts), live-invitation
  outstanding/accepted/expired, surface usage with human vs agent authorship
  (Dispatches delivered + reader reactions with honest
  `not_instrumented` read, Inbox delivered/acted/read, Artifacts
  created/revised, Work initiated/completed), adoption depth (multi-surface,
  work initiation, full loop, recurring workflows), and 24 h / 7 d movements.
- `worker/objects/admin-metrics.ts` adds the new `metrics` entries and a
  `product_metrics` block to `/admin/kpis`, and records first credential use
  per workspace for activation timing. Owner accounts, test/synthetic/
  clean-room classifications, synthetic/maintenance events, agent-only
  background activity and `early-access`/system records are excluded.
- `docs/product-metrics.md` (new) documents definitions, formulas, exclusions
  and limitations; `docs/admin-api.md` links it and describes the additive
  fields.
- `tests/objects/admin-product-metrics.test.mjs` (new) proves the definitions,
  attribution, exclusions/contamination toggling, PII-free output, HTTP
  exposure and empty-install `insufficient_history`; the existing contract test
  in `tests/objects/admin-metrics.test.mjs` keeps its assertions with the
  additive key list.

---

# CHANGES — Sun Wukong S05: public README and documentation alignment

Docs only. No worker, API, UI, migration or test-suite behavior change.

- `README.md` now covers Orbit Cloud (hosted, private beta) and the self-hosted edition, the
  `orbit-cli` / `orbit-bridge` ecosystem, the OpenClaw/Hermes adapters and the Bridge's
  stdin/stdout JSON contract for other shell-capable agents, the product walkthrough link,
  practical agent delivery examples, and the Daily Report / tracked-metrics capability. The
  self-hosted deploy steps now apply every shipped object migration (`migrations/objects/*.sql`,
  `0001`–`0007` + `0018`–`0029`) instead of stopping at `0007`, document the
  `ORBIT_ARTIFACT_BRIDGE_TOKEN` secret, and note that Files binary blobs require the
  `ORBIT_FILES_BUCKET` R2 binding.
- `docs/agent-routing.md` drops the stale pinned guidance-skill version; the routing block
  itself is unchanged (parity-checked against `orbit-bridge`).
- `docs/objects/README.md` is labelled as the historical phase-1 design record.
- `tests/objects/docs-consistency.test.mjs` prevents the old gaps from returning (link targets
  exist, no `orbit-blog` reference, migration loop covers every shipped migration, routing
  markers intact).

---

# CHANGES — Kongming Lantern K19: validation defect fixes (K17/K18)

Fixes for the defects K17 (round 1) and K18 (round 2) reported. No migration, no new
table, no API signature change; old Inbox items, old plans and the legacy numeric
`details.items` / `details.groups` shapes behave as before.

| Defect | What changed | Files (main) |
|---|---|---|
| K17-D1 | `details.groups` names are joined to each item's `group` id (`groupLabelFor`) in the Inbox batch list and in the Work plan card, which previously showed the bare letter or nothing. `planView`/origin carries `details.groups` through `genesis.origin`. | `react/src/action-items.js` (new), `react/src/pages/Inbox.tsx`, `react/src/pages/Work.tsx`, `react/src/plan.css` |
| K17-D2 | An excluded item's read-only scope row prints `Skipped` once: the status word is suppressed when it repeats the disposition word. | `react/src/pages/Work.tsx` |
| K17-D3 | Every batch count is grammatical: `countLabel` renders `1 item`, never `1 items`. | `react/src/action-items.js`, `react/src/pages/Inbox.tsx`, `react/src/pages/Work.tsx` |
| K17-D4 | A message's `details.links` collection stays reachable behind one collapsed `Links (N)` disclosure (pre-existing gap; the field was only rendered on decisions). | `react/src/pages/Inbox.tsx` |
| K17-O1 | A restated plan item that omits `condition`, `requires`, `group` or `detail` keeps the value from the prior revision (or the Inbox source on a first revision), instead of losing its gate. | `worker/objects/work.ts`, `docs/objects/work-scope.md` |
| K18-D1 | Phone-width controls meet a 44 px target and 12 px label: Work header mode/Stop buttons, state pill, Guided/Explore toggle, Work workflow selects (16 px, 44 px), and Inbox `COPY ID` (keyed on a phone-width viewport as well as a coarse pointer). | `react/src/react.css`, `react/src/work.css`, `react/src/copy-id.css` |
| K18-D2 | On phones ≤ 560 px the Work header drops the truncated title fragment and keeps its controls; the full title is the body H1. The state pill carries the full label as its `title`. | `react/src/react.css`, `react/src/pages/Work.tsx` |
| K18-D3 | A wide Markdown table shows a `Scroll to see more →` hint while it overflows (`wrapTables` + `syncTableHints`); a table that fits shows none, and the hint hides once the reader reaches the right edge. | `react/src/lib.tsx`, `src/styles/global.css` |

K18-D4 (delivered documents linking sibling files by relative path) is a guidance fix
in `orbit-bridge` (`orbit` skill 2.1.0), not a core change. K18-D5 is a test-harness
environment issue, no product change. Regression tests: `tests/browser/mobile-acceptance.test.mjs`,
`tests/browser/markdown-tables.test.mjs`, `tests/browser/work-scope-plan.test.mjs`,
`tests/browser/inbox-attention.test.mjs`, `tests/objects/work-scope-lifecycle.test.mjs`.

---

# CHANGES — Kongming Lantern K07–K12 + K15 integration review

UI, handoff and integration work on the sprint branch, recorded here at integration (K15)
because the per-card entries stopped at K05 and K13. No migration, no new table, no API
signature change; old plans, old Inbox items and old bridge payloads behave as before.

| Area | What changed | Files (main) | Contract |
|---|---|---|---|
| Inbox→Work handoff (K07) | `moveInboxToWork` stores a structured `genesis.origin` (title, explanation, expected outcome, kind, state, primary refs, items) plus an `inbox?item=` deep link; Work renders an origin card instead of a centred system note, keeps the original body behind a disclosure, and labels legacy sessions honestly. `closeWork` records `Closed before a result was recorded.` (`unclosed: true`) instead of claiming the work is done; `traceInboxWorkCompletion` writes `(completed)` only when a result exists. | `worker/objects/work.ts`, `worker/objects/inbox-routing.ts`, `react/src/pages/Work.tsx`, `react/src/react.css` | DESIGN §1.1–§1.3, §2.6 |
| Work mobile layout (K07B) | One-row sticky header with truncated title, mode chip opening a bottom sheet ≤480 px, `⋯` menu carrying Copy ID / Open in Inbox / Close / Stop, `100dvh` + `visualViewport` keyboard handling, `enterKeyHint`, scroll-to-latest above a threshold; `MastheadNav` stays in the DOM for navigation parity. | `react/src/pages/Work.tsx`, `react/src/chat-ui.tsx`, `react/src/react.css`, `react/src/plan.css` | DESIGN §1.4 |
| Default ordinary execution (K08) | Non-explore `/work/:id/draft` returns nulls and empty pickers; `planView.defaultAction` is derived when a guided plan declares neither skill nor destination; `acceptWorkPlan` no longer inherits a session workflow, so default plans run with the agent's normal capabilities and create no Artifact; PlanCard shows pickers only for Explore or a plan-declared skill; bridge `workPrompt` states the rule and picks PLAN/EXPLORE by action phase. | `worker/objects/work.ts`, `react/src/pages/Work.tsx`, `orbit-bridge/bridge.mjs` | DESIGN §2.1–§2.4 |
| Multi-item plan scope (K09) | `plan.items` / `plan.dispositions` / `accepted_scope`, `item_results` ledger, per-item enforcement (excluded, blocked, prerequisite unmet), scope-change review during execution; PlanCard item list with Include / Skip / Hold and a read-only approved scope; bridge prompt blocks `CURRENT PLAN`, `APPROVED SCOPE`, `ALREADY COMPLETED ITEMS`. See `docs/objects/work-scope.md`. | `worker/objects/work-scope.ts` (new), `worker/objects/work.ts`, `react/src/pages/Work.tsx`, `react/src/plan.css`, `orbit-bridge/bridge.mjs` | DESIGN §3.4–§3.9 |
| Inbox attention queue (K10) | FYI rows give the title full width with meta and Copy ID as a wrapped unit; one body source (derived summary leading, authored summary plus a `Read full note` disclosure); primary ref prominent with the rest behind `Supporting files (N)`; batch summary line and read-only `Review the N items`; `Mark as read` still posts `{outcome:'read'}` only. | `react/src/pages/Inbox.tsx`, `react/src/inbox.css` | DESIGN §4.1–§4.5 |
| Responsive Markdown tables (K11) | Every rendered `<table>` is wrapped post-sanitize in a focusable scroll region (`role=region`, `aria-label="Scrollable table"`, `tabindex=0`) by the shared `Markdown` component; cells keep a 120 px floor (208 px for links), URLs wrap, inline code stays whole, type is never shrunk. | `react/src/lib.tsx`, `src/styles/global.css`, `react/src/chat.css`, `react/src/feed.css`, `react/src/react.css`, `react/src/work.css` | DESIGN §5.1–§5.2 |
| Retention messaging (K12) | One standing statement on the Files root (`RetentionModelNote`) with a collapsed mechanics disclosure; the standing pending-policy banner is gone from Files root and folders (tray-only); list chips only for actionable states (expired, <48 h, pending <7 d); the viewer keeps the full retention detail. Retention classes, TTLs, GC and the policy endpoint are untouched. | `react/src/files-common.tsx`, `react/src/pages/Files.tsx`, `react/src/pages/FolderDetail.tsx`, `react/src/pages/FileViewer.tsx`, `react/src/retrieval.tsx`, `react/src/files.css`, `react/src/viewer.css` | DESIGN §6 |
| K15 integration review | Plan revisions that omit a required prior item keep its `requires` (`normalizeActionItems(raw, {knownIds})`); a seeded plan forces `disposition: 'included'` / `status: 'pending'` regardless of plan state on the Inbox item; `closeWork` writes `(no result)` on the Inbox item; Work keeps the source link for artifact/note/folder genesis and stops calling them "Inbox"; `?item=` focus matches the external id too; the scope control is a full-row 44 px tap target on phones. | `worker/objects/inbox-items.ts`, `worker/objects/work.ts`, `react/src/pages/Work.tsx`, `react/src/pages/Inbox.tsx`, `react/src/plan.css`, `docs/objects/work-scope.md` (new), `docs/objects/inbox-items.md`, `tests/objects/k15-integration.test.mjs` (new) | this entry |

---

# CHANGES — Kongming Lantern K13: canonical agent guidance mirror

Docs only. `docs/agent-routing.md` now mirrors the canonical routing block of the `orbit`
skill shipped from `orbit-bridge` (`skills/orbit/SKILL.md`, version 2.0.0) verbatim, between
`<!-- orbit-routing:start -->` and `<!-- orbit-routing:end -->` markers. The surface table is the
K04 D8.1 contract: Files / Inbox / Work / Artifacts / Feed / Agent storage, with the
"one result, one home" rule and the Inbox single-completion-notice rule. Long worked delivery
examples live in the skill's `references/scenarios.md`, not here.

`orbit-cloud/scripts/check-bridge-parity.mjs` compares this file's block with the skill's; a
mirror edited on its own fails the check. No worker, API, UI, migration or test change.

---

# CHANGES — Kongming Lantern K05: structured inbox contract

Contract: `evidence/K04/DESIGN.md` D3/D4/D7 (§3.1–3.2, §4.2, §7.2). Core `orbit` only;
**no migration**, no new column, no API signature change, no change to `inboxSourceHash`.

## Files

| File | Change |
|---|---|
| `worker/objects/inbox-items.ts` | **new** — `ActionItem` shape, `normalizeActionItems`, `actionItemCounts`, `isActionItemId` (the one definition shared with Work plan scope) |
| `worker/objects/inbox-refs.ts` | optional `primary: true` on refs; first primary wins, later ones demoted; non-boolean ignored; stored/serialized only when true |
| `worker/objects/service.ts` | `inboxView` adds `summary_derived`, `items`, `items_count`, `items_valid`; `plainSummary` cuts at a sentence/paragraph boundary ≤ 200 chars, else word boundary at 180 + `…` |
| `react/src/api.ts` | types: `InboxActionItem`, `InboxItem.summary_derived/items/items_count/items_valid`, `InboxRefView.primary` |
| `docs/objects/inbox-items.md` | **new** — the `details.items` contract |
| `docs/objects/inbox-refs.md` | documents `primary` |
| `tests/objects/inbox-items.test.mjs` | **new** — 8 normalization/count tests |
| `tests/objects/inbox-refs.test.mjs` | primary stored/resolved/deduped/ignored, hash unaffected, PATCH |
| `tests/objects/inbox.test.mjs` | projection round-trip, legacy numeric items, garbled fallback, workspace isolation, summary cutting, hash pin |

## What changed

- `details.items` is an optional `ActionItem[]` (or `{items:[...]}`) on an Inbox item.
  `title`→`label`, `summary`→`detail`; ids must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$`;
  label ≤ 120, detail ≤ 240, group ≤ 24, requires ≤ 8 filtered to ids in the list; ids
  de-duplicate first-wins; capped at 50; unknown disposition coerces to `included`, unknown
  status is dropped. Absent/null is a valid empty list; any other non-list (including the
  legacy numeric `details.items: 9`) or a list losing more than half its entries is
  `ok:false` with no items so callers fall back to legacy behavior.
- Stored `details` is verbatim (unknown/obsolete keys survive). `inboxView` adds `items`,
  `items_count` (array length, else legacy numeric, else 0), `items_valid` (true only for a
  valid structured list) and `summary_derived` (true when no authored summary).
- `plainSummary` changes only for rows created after this change; stored summaries are
  never recomputed, so existing content hashes and feedback bindings are untouched
  (`inboxSourceHash` unchanged; a pin test asserts the legacy payload hash).
- `refs[].primary` is stored only when literally `true`; refs without it keep the exact
  `{kind,id,label}` stored shape and the resolved view omits the key. `primary` is not
  part of the content hash.

## Not in this card (per K04 ownership map)

Plan `items`/dispositions/accepted scope and enforcement (K09A), planner prompt blocks (K09B),
default-execution plan fields (K08), `genesis.origin` handoff (K07A), UI (K07–K12), CLI flags
(K06). No hosted (`orbit-cloud`) change: D7 explicitly adds no D1 migration or config.

---

# CHANGES — card t_a31bff10 (C+D): one chat for Artifacts, Explore and Guided Work; plans that skim

Branch `feat/chat-plan-quality`, commit `ee82d56` plus the scroll-placement follow-up below.
Scope: `orbit/react` only (chat / plan / work UI). No backend, no inbox, no catalog copy, no new
dependencies.

## Files

| File | Change |
|---|---|
| `react/src/chat-ui.tsx` | **new** — the Artifact chat's primitives extracted: `ChatList`, `ChatTurn` (`.bubble.me/.them`), `ChatNote`, `ChatComposer` (`.convo-input`), `ChatStatus` |
| `react/src/chat.css` | **new** — the turn/typography/composer rules moved out of `react.css`; unchanged values, so the Artifact reference does not move |
| `react/src/pages/ArtifactDetail.tsx` | uses the shared components; markup and class names preserved (rendered tests assert on `.bubble.me/.them/.failed`, `.convo-input textarea`, `.convo-input .send`) |
| `react/src/pages/Work.tsx` | Explore + Guided Work threads render through the same components; plan rewritten as a document (`PlanCard`, `planVerdict`); plan landing/scroll placement |
| `react/src/plan.css` | **new** — plan document rules (heading, status chip, goal, meta, blocked section, numbered steps, approval block, disclosures) |
| `react/src/react.css` | removed the duplicated `.wmsg*` / `.wplan*` / composer rules the shared files replaced |
| `react/src/main.tsx` | imports `chat.css` and `plan.css` |

## What changed in the chat (C)

- Agent turns are chat turns, not reading-view prose: 15.5px sans in a neutral block, left, max 97 %,
  instead of 1.02rem serif full-bleed. Person turns are lavender on the right. 8px rhythm.
- System lines (queue notices, session meta) are 12.5px sentence-case grey with a dot, not 0.58rem
  uppercase mono.
- One composer: pill field (18px radius, 16px type so iOS does not zoom), optional `+`, circular
  violet send, quiet status rail under it. Before: 12px radius, ink-black send, no rail.
- Functionality preserved: workflow picker, Explore/Guided switching, history, artifact links,
  approvals, results, retry/queue notices, stop/close, scroll-to-latest, keyboard behaviour.
- `WorkflowGuide.tsx` is a static setup document with no chat surface (out of scope); `Workflows.tsx`
  catalog copy belongs to card A and was not touched.

## What changed in the plan (D)

- A plan is a document, not one bordered card: `PLAN` kicker + one status chip
  (**Proposed / Approved / In progress / Completed / Blocked**) + revision.
- Goal as a compact heading; one meta line: `12 steps · 5 done · 1 blocked · Now: <step>`.
- A blocked section that names the blocked steps once, instead of a badge per row.
- Economical numbered steps, one line each. Detail is disclosed for the active and blocked step only,
  with `Step details` to show all and `Why this plan` for the rationale.
- Approval block appears only when approval is possible and says what it starts:
  “Approving starts this plan. **Nothing runs until you do.** First: <step>. You can redirect after
  any step, and Stop ends it.” Buttons: *Sounds good — start it* / *Change approach*.
- A plan awaiting approval now opens at the plan, not at the last line of the thread.

## Measured density (same fixture, same stack, same viewports, `evidence/ui/tools/capture.mjs`)

Scroll-container fold, not `window.innerHeight`. Viewport 1440×900 and 390×844; document height is
the viewport in both builds (fixed app shell), so the honest scroll measure is the container:
`scrollHeight` vs `clientHeight`.

**Long plan (12 steps, in progress):**

| Metric | 1440 before → after | 390 before → after |
|---|---|---|
| Plan height | 741 px → **555 px** (−25.1 %) | 940 px → **610 px** (−35.1 %) |
| Plan visible before scrolling | 93.3 % → **100 %** | 70.6 % → **100 %** |
| Steps fully in view | 11/12 → **12/12** | 8/12 → **12/12** |
| Average step height | 41.4 px → **30.4 px** (−26.6 %) | 52.7 px → **33.3 px** (−36.8 %) |
| Thread scroll height | 1088 px → **966 px** (−11.2 %) | 1351 px → **1088 px** (−19.5 %) |
| Container client height | 691 px → 666 px | 664 px → 634 px |
| Document height | 900 px → 900 px | 844 px → 844 px |
| Blocked section | absent → present (`1 blocked`, named) | absent → present |
| Next action | absent → `Now: Write the smallest fix` | absent → same |

**Short plan (4 steps, proposed — the approval case):**

| Metric | 1440 before → after | 390 before → after |
|---|---|---|
| Plan height | 408 px → 404 px (−1.0 %) | 510 px → 480 px (−5.9 %) |
| Average step height | 41.4 px → 32.2 px (−22.2 %) | 55.7 px → 36.5 px (−34.5 %) |
| Status word | none → **Proposed** | none → **Proposed** |
| "What you are approving" | absent → present and actionable | absent → present and actionable |
| Thread scroll height | 713 px → 772 px (+8.3 %) | 851 px → 887 px (+4.2 %) |

Not hidden: the short plan's thread is **taller** after (+59 px at 1440, +36 px at 390). The extra
height is the approval block that now says what approving starts, plus the status rail under the
composer (client height drops 25–30 px). That is content the person needs before they can approve;
deduct it and the remaining four steps are 22–35 % shorter.

## Evidence

`$EV/evidence/ui/` (vault sprint folder):

- `CHAT-DELTAS.md` — the deltas recorded before any code changed, plus the after numbers.
- `before/`, `after/` — matched shots at both viewports: `artifact-chat`, `explore-chat`,
  `guided-work-chat` (where the product lands), `guided-work-thread` (same fixture, scroller at top,
  so the turns are visible), `plan-short`, `plan-long`, `plan-long-full`; plus `density.json` and
  `capture-log.json` from each run.
- `tools/` — `stack.mjs` (synthetic workspace over the real object handler),
  `capture.mjs` (shots + plan measurement), `capture-thread.mjs`, `seeded.json`.

Both `before/` and `after/` runs were re-executed from clean builds for this handoff: `before` from
`fd6d0e7`, `after` from the working tree, and each reproduced its stored `density.json` exactly.

## Tests (exact commands, run in `orbit/` on this tree)

```
npm run test:objects                              # 302 pass / 0 fail
node --test tests/browser/artifact-chat.test.mjs  # 6 pass / 0 fail
node --test tests/browser/mobile-acceptance.test.mjs  # 12 pass / 0 fail
node --test tests/browser/workflow-discovery.test.mjs tests/browser/feedback-quiet.test.mjs
                                                  # 10 pass / 0 fail
npm --prefix react run build                      # built, no errors
```
