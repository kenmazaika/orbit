# Inbox action items (structured `details.items`)

Contract: Kongming Lantern DESIGN D3 (§3.1–§3.2), D7 (§7.2). Implemented in
`worker/objects/inbox-items.ts`; consumers: `inboxView` (this card) and the Work
plan scope model (K09A).

One optional JSON shape, carried in two places and nowhere else:

| Carrier | What it holds | Writer |
|---|---|---|
| `obj_objects.data_json.details.items` (Inbox) | the human-facing list of what an item is about; no disposition/status | `POST /inbox`, `PATCH /inbox/:id` (`details` passes through) |
| Work plan `data_json.items` | the same list with `disposition` / `condition` / `status` | plan acceptance and agent results (K09A) |

No column, no table, no migration: the stored JSON is kept verbatim (unknown or
obsolete keys survive), and the projection is a normalized view.

## Shape

```json
{
  "id": "B1-01",
  "label": "Analytics — 3 settings",
  "detail": "conversion key events, own-domain …",
  "group": "A",
  "requires": ["B1-01"],
  "disposition": "included",
  "condition": "after B1-01 lands",
  "status": "pending",
  "status_note": ""
}
```

| field | rule |
|---|---|
| `id` | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$`, unique in the list |
| `label` | required, ≤ 120 chars; alias accepted on input: `title` |
| `detail` | optional, ≤ 240 chars; alias accepted on input: `summary` |
| `group` | optional, ≤ 24 chars |
| `requires` | optional, ≤ 8 ids that exist in the same list (dangling ids are dropped) |
| `disposition` | plan-only: `included` \| `excluded` \| `conditional` \| `blocked`. Absent = included. An unknown value coerces to `included` |
| `condition` | plan-only, ≤ 240 chars |
| `status` | plan-only: `pending` \| `active` \| `done` \| `failed` \| `skipped` \| `not_run`. Unknown values are dropped |
| `status_note` | plan-only, ≤ 240 chars |

## Normalization (`normalizeActionItems`)

Accepts `ActionItem[]` or `{items: [...]}`; `undefined`/`null` is a valid empty
list. Entries are trimmed, aliases mapped, text clamped; entries without a valid
`id` or a non-empty `label` are dropped; duplicate ids keep the first; the list
is capped at 50. If more than half the entries dropped as invalid, or the input
is any other non-list (including the legacy numeric `details.items: 9`), the
result is `{ok:false, items:[]}` so callers fall back to legacy behavior instead
of failing a write. Cap overflow past 50 does not invalidate the list.

`actionItemCounts(items)` returns `{total, included, excluded, conditional,
blocked}` with an absent disposition counted as `included`. `isActionItemId`
exposes the id grammar for validators (plan acceptance, CLI).

`normalizeActionItems(raw, {knownIds})` takes an optional second argument naming
ids that exist outside this list. A Work plan revision may restate only some
items; the omitted ones are kept from the prior revision, so a `requires` that
points at one of them stays a real prerequisite instead of being dropped (K15).
Without `knownIds`, `requires` resolves inside the list only — the rule for a
single Inbox item list.

## Projection (`GET /api/v1/inbox`, `GET /api/v1/inbox/:id`)

`inboxView` adds four fields; every existing key is unchanged:

| field | meaning |
|---|---|
| `summary_derived` | `true` when `summary` was derived from `body` (no authored summary), `false` when authored |
| `items` | normalized `details.items`; `[]` when none or invalid |
| `items_count` | `items.length` when valid, else a legacy numeric `details.items`, else `0` |
| `items_valid` | `true` only when `details.items` was a valid structured list |

Legacy shapes: `details.items: 9` (Batch 1) → `items: []`, `items_count: 9`,
`items_valid: false`. No `details.items` → `[]`, `0`, `false`.

## Readable group names and message links (K17-D1, K17-D4, K19)

`details.groups` names the groups an item list refers to by `group` id. The
Inbox and the Work plan card join the two through `react/src/action-items.js`
(`groupLabelFor`), accepting the documented `[{id, name}]` shape as well as
`[{id, label}]`, `{A: "…"}` and a plain list of names; an unknown id falls back
to the id itself, and the legacy numeric `details.groups: 5` renders nothing.

`details.links` (`[{label?, url}]`) on a message item renders behind one
collapsed `Links (N)` disclosure in the Inbox, the same field a decision shows
under Details. It stays optional and is not hashed differently from other
`details`.

## Derived summaries

`plainSummary` (the fallback when an item has no authored `summary`) cuts at a
logical boundary for rows created after this change: the first sentence inside
200 chars, else the first paragraph inside 200 chars, else a word boundary at
180 chars plus `…`. Never mid-word. Stored summaries are not recomputed, so
existing items and their feedback hashes keep the text they were shown;
`inboxSourceHash` is unchanged (`details` — and so `details.items` — is already
hashed; refs hash `{kind,id,label}` only, not `primary`).
