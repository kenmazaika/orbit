# Work plan scope (structured multi-item decisions)

Contract: Kongming Lantern DESIGN D3 (§3.4–§3.9). Implemented in
`worker/objects/work-scope.ts` (pure helpers) and `worker/objects/work.ts`
(`saveProposedPlan`, `planView`, `acceptWorkPlan`, `applyAgentResult`). The item
shape itself is documented in `inbox-items.md`.

Everything is optional JSON inside the existing plan / session rows: **no
migration, no new table, no new column**. A plan without `items` behaves exactly
as it did before this contract existed (`legacy_variants.json` pins that).

## Where the data lives

| Carrier | Holds | Written by |
|---|---|---|
| `plan.data_json.items` | `ActionItem[]` with `disposition` / `condition` / `status` / `status_note` | `saveProposedPlan` |
| `plan.data_json.items_source` | `'plan'` (agent returned items) or `'inbox'` (seeded from `session.data.source_items`) | `saveProposedPlan` |
| `plan.data_json.accepted_scope` | `{plan_id, items:[{id,disposition,status}], counts, hash}` — accepted plans only | `acceptWorkPlan` |
| `session.data.source_items` | normalized copy of the Inbox item's `details.items` taken at handoff | `moveInboxToWork` |
| `session.data.item_results` | `{[id]: {status:'done'|'failed'|'skipped'|'violation', note?, at, actionId}}` | `applyAgentResult` |
| `action.input.scope` | `{items, counts, hash}` of the accepted scope — belt-and-braces for dispatch | `acceptWorkPlan` |

## Seeding and revision rules (`saveProposedPlan`)

- An incoming `plan.items` is normalized (`normalizeActionItems`); an item with no
  disposition is `included`; `conditional` without `condition` and without
  `requires` is coerced to `included`.
- No `plan.items` and a non-empty `session.data.source_items` → the plan is seeded
  from the Inbox list with `disposition: 'included'`, `status: 'pending'`,
  `items_source: 'inbox'`. Plan state on the Inbox item itself is ignored: an
  agent can propose a `condition` or `requires`, never an exclusion or a `done`.
- An item present in the prior revision but omitted by the incoming revision is
  kept with its prior disposition; `requires` pointing at such an item stays
  intact (K15).
- A restated item that omits a field does not erase it (K19): `condition`,
  `requires`, `group` and `detail` carry over from the prior revision — or, on
  a first revision, from the Inbox source items. A restatement that repeats only
  `id` and `label` therefore keeps its gate and its grouping.
- `planView` adds `items`, `counts` (`actionItemCounts`), `source` and, once
  accepted, `acceptedScope`.

## Acceptance (`acceptWorkPlan`)

`dispositions` (optional, `{id: 'included'|'excluded'|'conditional'}`) is applied
on top of the plan's own dispositions. Errors are HTTP 400 with a stable code:

| code | when |
|---|---|
| `invalid_disposition` | key is not an item id in this plan, or the value is not one of the three |
| `conditional_requires_condition` | `conditional` on an item with no `condition` and no `requires` |
| `empty_scope` | every item would be excluded |

Accepted statuses are `included → pending`, `excluded → skipped`, `conditional →
not_run`. The accepted scope hash is `sha256(JSON.stringify([[id,disposition],…].sort()))`.
Acceptance is idempotent on `accept:<planId>`; a second accept returns
`{ok:true, duplicate:true}` and creates no second action; a stale `planId` is
`stale_plan`.

## Enforcement (`applyAgentResult`)

`result.items` (`[{id, status:'done'|'failed'|'skipped', note?}]`) is validated
against the accepted scope:

| situation | outcome |
|---|---|
| id not in scope | ignored, `work.scope_violation {id, reason:'unknown_item'}` |
| `excluded`/`blocked` item reported `done` | not recorded; `excluded_executed` / `blocked_executed`; ledger `violation` |
| `conditional` item reported `done` while a `requires` id is not `done` | not recorded; `prerequisite_unmet` (with `missing`) |
| `included` item | ledgered; plan item status updated |

`done` is sticky: a later turn cannot un-finish an item or downgrade it. A
`conditional` item with only a free-text `condition` (no `requires`) is never
self-certifying — it needs a revised plan the person approves (§3.7).

When an accepted plan is in progress and an incoming plan revision changes the
included set, the conditional set or any `requires` map, the revision is saved as
a **proposed** plan, the session goes to `awaiting_direction`, a system message
says `Scope changed — review needed before this runs.`, and a
`work.scope_change {from, to, added, removed, changed}` event is written. Progress
is not applied to the accepted plan and nothing auto-accepts.

## Honest limits

Orbit enforces scope in the prompt contract and in what it can see on the server;
it cannot intercept an external side effect. Channel-specific dedupe (an email
sent log, a per-destination record) stays the agent's responsibility.
