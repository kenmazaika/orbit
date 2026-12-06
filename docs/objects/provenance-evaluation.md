# Provenance, feedback identity, dataset classification and evaluation (Day 2, workstream C1)

Status: **data layer implemented and tested with an in-memory D1 shim.** No production
migration or deploy is implied by this document. The migration is `0022`.

Contracts implemented:

| Contract | Module | Storage |
| --- | --- | --- |
| `orbit.provenance/v1` (PV-1) | `worker/objects/provenance.ts` | `obj_objects.provenance_json`, `obj_revisions.provenance_json` |
| `orbit.dataset/v1` (DS-1) | `worker/objects/dataset.ts` | inside `provenance_json.dataset_classification` and evaluation item data |
| `orbit.feedback/v1` (FB-1) | `worker/objects/feedback.ts` | `orbit.feedback_rating` objects |
| `orbit.feedback/v1` behavioral observations | `worker/objects/behavior.ts` | `obj_events` rows typed `behavior.*` |
| `orbit.workflow_identity/v1` (WF-1) | `worker/objects/workflow-installations.ts` (workstream B) | `obj_workflow_installations`, `obj_workflows.version/content_hash` |
| `orbit.evaluation/v1` (EV-1) data model | `worker/objects/evaluation.ts` | `orbit.evaluation_batch/item/pair/label` objects |

Evaluation is **not** a parallel database. Every new entity is an `obj_objects` row.
The only new table is the WF-1 installation record, which cannot be expressed as a
unique `obj_objects` invariant.

## Provenance

A revision's provenance is authoritative. The object copy mirrors the **current**
revision and is `NULL` when that revision has no provenance. Reading an object or
revision created before `0022` returns:

```json
{ "provenance": null, "provenanceState": "unknown" }
```

Nothing is backfilled. A workflow-generated revision may be required to carry
provenance (`createRevision({ source: 'workflow', requireProvenance: true })`; the
HTTP route sets this when `source: "workflow"`). Historical in-flight actions that
predate the producer change are not rewritten; their revisions stay `unknown`.

Rejected rather than truncated:

- `local_context` keys other than `ref`, `hash`, `bytes`, `redacted`;
- `ref` values that look like paths, `~`, drive letters, UNC paths or contain `..`;
- `redacted: false`;
- `source_refs` with a non-http(s) `url`, a non-`local:` local ref, or unknown kind;
- any unexpected top-level key (for example `conversation` or `memory`);
- an attempt to overwrite provenance already written to a revision
  (`provenance_immutable`). A correction is a new revision.

`provenance_completeness` is `full`, `partial` or `unknown`. Unknown values are
listed by `provenanceUnknowns()` and appear in exports as `unknowns`.

## Feedback ratings

- `orbit.feedback` (request feedback) is unchanged. `orbit.feedback_rating` is the
  immutable judgment.
- A rating binds `target_revision_id`, `target_revision_number` and `content_hash`.
  It is never retargeted when the object advances.
- `feedback_kind: "rating"` is an independent rating and never sets `corrects`.
- `feedback_kind: "correction"` requires `corrects`, links the original with a
  `corrects` relation, stamps the original's `superseded_by`, and writes a
  `feedback.corrected` audit event. The original row is never edited or deleted.
- Revision-less projections (for example an inbox row) can be rated only against
  an explicit `content_hash` that matches the stored projection.
- `fb.usefulness.*` and `fb.correctness.*` are separate dimensions. No aggregate
  score exists.
- Ratings are human-only in the model layer (`human_only` for agent principals).

## Dataset classification

`origin`, `label_kind`, `eligibility` and `split` are four separate fields.

`classify()` computes **human-preference dataset** eligibility, the strict reading:
synthetic fixtures, planted degradations, onboarding demos, duplicate retries,
unlabeled/model-judged items, missing provenance and holdout items are ineligible.
This is intentionally stricter than the illustrative PV-1 example in `CONTRACTS.md`
§7.2, which shows an unlabeled organic item as `eligible`; the normative DS-1 table
(§9.2) makes an item without an explicit human label ineligible, and that is the
rule implemented.

`group_id` is deterministic from the replay source (origin object, revision, local
context hash, or a declared replay input). Splits are planned **group-wise**:

- `explicit`, `chronological` and `unassigned` are always available;
- `percentage` is refused below 100 items or 30 groups
  (`small_dataset_percentage_split`);
- holdout membership cannot be moved out of holdout and cannot be added after an
  initial assignment (`holdout_immutable`, `holdout_late_assignment`).

## Behavioral observations

`obj_events` rows typed `behavior.<signal>` carry
`label_kind: "behavioral-observation"`, `is_preference_label: false`, the exact
revision/content hash, and the signal's `meaning` / `does_not_mean`. They never
create a rating or evaluation label.

| Signal | Does not mean |
| --- | --- |
| `marked_read` | negative |
| `clicked` | useful |
| `moved_to_work` | the recommendation was good |
| `completed_work` | the originating recommendation was good |
| `dismissed` | wrong or useless (ambiguous) |
| `feedback_given` | the event itself is the label |
| `follow_up_requested` | the original was incomplete |
| `revisited` | endorsement |

No interaction is not negative, and an unread item may never have been seen. Raw
events are kept so future systems can reinterpret them.

## Evaluation data model

Object kinds: `orbit.evaluation_batch`, `_item`, `_pair`, `_label`. The API/UI card
builds on these functions:

- `createEvaluationBatch`, `submitEvaluationItem`, `submitEvaluationPair`,
  `submitEvaluationLabel`;
- `listPendingEvaluation` — blind projection with no variant, execution, model,
  baseline/candidate identity or stored left/right mapping; holdout is excluded;
- `applyEvaluationSplits` — group-wise, small-data refusal, holdout protection;
- `exportEvaluation` — separates explicit human labels, behavioral observations,
  synthetic records and unknowns; refuses to mix splits; requires a recorded
  justification for `split=holdout`;
- `selectWorkflowFeedbackContext` — the SQL predicate that makes synthetic,
  planted, demo, duplicate, unlabeled, model-judged and holdout items **structurally
  unable** to become ordinary workflow feedback context. This is covered by
  `tests/objects/evaluation-model.test.mjs`.
- `evaluationEnabled` / `setEvaluationEnabled` — workspace feature gate, default off.

Text-only evaluation items must declare `origin: "synthetic-fixture"` or
`"planted-degradation"` (`fixture_origin_required`); invented text cannot pose as an
organic output.

## HTTP surface added here

- `GET /api/v1/feedback/tags`
- `POST /api/v1/feedback/ratings`, `GET /api/v1/feedback/ratings`
- `POST /api/v1/objects/:id/behavior`, `GET /api/v1/objects/:id/behavior`
- `GET /api/v1/objects/:id/provenance`
- `POST /api/v1/objects/:id/revisions` accepts `provenance` and requires it for
  `source: "workflow"`.

`GET /api/v1/objects/:id` and `/revisions` include `provenance` and
`provenanceState`.

## Evaluation HTTP contract (`orbit.evaluation/v1`)

The evaluation surface is additive and feature-gated. It is registered before the
generic object routes (`worker/objects/api.ts` → `handleEvaluationApi`), so no
evaluation request falls through to `/objects`. Every route takes the workspace from
the authenticated principal, never from the request body.

| Route | Method | Who | Purpose |
| --- | --- | --- | --- |
| `/evaluation/status` | GET | human | Gate state + per-batch pending/completed counts, in declared queue order (head flagged `start_here`). Works while the gate is off (returns `enabled:false`). |
| `/evaluation/enabled` | PUT/POST | human with `evaluation:admin` | Turn the workspace gate on or off. |
| `/evaluation/tags` | GET | human | Stable machine tag ids for the optional tag picker. |
| `/evaluation/batches` | POST | ingest | Create a batch (`client_batch_id` is idempotent). |
| `/evaluation/batches/:id` | GET | human | Batch counts. |
| `/evaluation/batches/:id/items` | POST | ingest | Submit one output (`client_item_id` is idempotent). |
| `/evaluation/batches/:id/pairs` | POST | ingest | Submit a paired comparison (`client_pair_id` is idempotent). |
| `/evaluation/batches/:id/splits` | POST | human | Group-wise split assignment, with holdout protection. |
| `/evaluation/batches/:id/resume` | GET | ingest | Counts + stored client ids for a duplicate-free resume. |
| `/evaluation/pending?batch_id=` | GET | human | Blind grading queue (no variant/model/execution/AB mapping; holdout excluded). |
| `/evaluation/completed?batch_id=` | GET | human | Completed judgments, still blind. |
| `/evaluation/items/:id/labels` | POST | human | Individual label: `useful`, `not_useful`, `unsure`, `skipped` (+ optional tags/comment). |
| `/evaluation/pairs/:id/labels` | POST | human | Paired label: `prefer_left`/`prefer_right` (server resolves to the secret A/B side), `equal`, `neither`, `unsure`, `skipped`. |
| `/evaluation/export?batch_id=` | GET | human with `evaluation:export` | Machine-readable export (`format=json|jsonl|csv`). |

**Authorization.** `canIngest` accepts a human or an `evaluation:ingest` token;
`canGrade` accepts only a human; `canExport` requires a human with
`evaluation:export` (or `*`). A generic `/objects` read or create of an evaluation
kind is refused, so an ordinary agent credential cannot reach labels, batches, items
or pairs by falling back to the generic surface. Cross-workspace reads return `404`
from the model layer, not an empty page.

**Idempotent resume.** `external_id` is `batch:<client_batch_id>` and
`item:<batch>:<client_item_id>`; a repeated submit returns `duplicate: true` with the
stored row. `resume` returns the stored `client_item_id`/`client_pair_id` lists, so an
importer that lost its local bookkeeping can skip exactly what is already there.

**Blind presentation.** `listPendingEvaluation` returns only `item_id`, `batch_id`,
`output` and the presentation order token; a pair returns `pair_id` and the two
`{item_id, output}` sides in *display order*. The stored `item_a_id`/`item_b_id`
mapping and `order_token` never leave the server for the grading projection. Display
order is persisted when the pair is submitted, so reloading/refetching cannot
re-randomize it. `pending` and `completed` are both human-only.

**Queue order.** `evaluationSummary` presents batches in a declared order, not by
insertion time (it used to be `created_at DESC`, which made the head of the queue
whichever batch was imported last):

1. a batch with work left ranks before a batch that is finished — a completed set is
   history and sits at the back, never in the middle of the outstanding work;
2. a batch whose data carries `presentation.priority` (a number, lower first) ranks
   before one without, so an importer can pin a set at the head explicitly;
3. an undeclared batch falls back to its own size, smallest first. Size is fixed at
   import, so the head cannot move while a person is grading; a *remaining* count
   would re-sort the queue underfoot with every judgment;
4. `created_at DESC`, then `id` keep the remaining ties deterministic.

The head is returned with `start_here: true` and the grading UI marks it "Start here"
with its pending count (and offers it as a one-click jump when the person is on a
different set). Every input to the ordering is a number or a timestamp, and the
summary carries no batch name, experiment id or arm identity at all.

**Held-out protection.** Items with `split = holdout` are excluded from `pending`
and from a default (human-preference) export. Moving a group out of holdout is refused
(`holdout_immutable`), and a holdout export requires a persisted `justification`
(`holdout_justification_required`), written as an audit event.

## Evaluation grading UI

`react/src/evaluation-ui.tsx` + `react/src/evaluation.css` render inside **Inbox** as a
filtered view (`/inbox?view=evaluation`), gated by `/evaluation/status`. There is no
Evaluation entry in the primary navigation and no forced session: the default inbox is
unchanged, evaluation examples are not inbox rows, they do not change unread counts, and
they do not enter workflow context. The filter shows only a quiet pending count.

The workspace gate is **off by default**. Settings → Evaluation (owner-only) is the
explicit authorization that turns it on; that one action is what enables it for Ken's
personal workspace or any other workspace an owner deliberately authorizes. Merely
existing in a workspace grants nothing.

The component deliberately renders *positions* (A/B) and output text, and never:
baseline/candidate identity, `variant_id`, generation number, model, execution id,
prior judge verdict, expected answer, experiment config, or the stored A/B mapping.
Choices are exactly the brief's vocabularies; Skip is sent as `skipped` and stays
distinct from `not_useful` in storage and export. Tags and comments live behind an
optional disclosure. Every answer POSTs immediately, so stopping and returning loses
nothing.

**Verification in a real browser.** `node scripts/evaluation-preview.mjs --port 4191`
serves the built app over the real handler with one seeded batch (three individual
examples and one pair, whose variants are deliberately labelled `candidate`/`baseline`
and whose runtime names a fake `preview/model-SECRET`). Then:

```
node scripts/evaluation-screenshots.mjs --base http://127.0.0.1:4191 --out <dir>
```

drives it and asserts 46 things: the ordinary inbox is unchanged and Evaluation is not
in the nav menu; the individual card offers exactly the four answers; the rendered text
contains none of `variant`, `candidate`, `baseline`, the model, the experiment id or the
execution id; a reload shows the same example; a grade persists across reload and
advances; the paired card appears with A/B positions and the paired vocabulary; its
display order is identical after reload; the last judgment leaves "Nothing pending";
and at 390px the page does not scroll sideways. It writes six screenshots, which are
captured output, not fixtures.

## Export

`GET /evaluation/export` returns `orbit.evaluation_export/v1` records. `record_kind`
distinguishes `explicit-human-evaluation`, `behavioral-observation` (only with
`include_behavioral=1`), and any model/synthetic/unknown records present in a
diagnostic export. The human-preference dataset excludes synthetic fixtures, planted
degradations, unlabeled/model-judged items and unknowns; `--dataset diagnostic`
includes them. Splits are never mixed: once a batch has more than one split,
`split` is required. `unknowns[]` names exactly which provenance fields are missing
rather than silently asserting completeness.

A sanitized, code-generated sample lives at
`docs/objects/examples/evaluation-export.sample.jsonl` (regenerate with
`node scripts/evaluation-export-sample.mjs`). It contains one individual and one paired
record and is checked by `tests/objects/evaluation-e2e.test.mjs`-style shape, never
used as evidence.

## CLI

`~/orbit-cli` exposes the same surface as `orbit eval ...`. See its README for the full
command list. Ingest commands use an `evaluation:ingest` token; grading, `pending`,
`completed` and `export` require a human session. `orbit eval item add` takes exactly
one output source (`--revision`, `--object`, or free text marked
`--origin synthetic-fixture|planted-degradation`). `orbit eval export --format jsonl
--out <file>` writes the machine-readable payload; holdout export still needs
`--justification`.

## Feed and Inbox surfaces (feedback controls)

The controls live in `react/src/feedback.tsx` + `react/src/feedback-model.js`; the
semantics that must not drift are in the model module and covered by
`tests/objects/feedback-ui.test.mjs`.

**Placement.** On the Feed a reaction sits under the excerpt of each row. On the Inbox
it sits *below* Move to Work / Mark as Read and below the Details disclosure: it is
smaller in type and height than the primary action, is never filled purple, and never
replaces or disables a queue action. `scripts/feedback-screenshots.mjs` asserts this
numerically (chip height and font-size below the primary button, DOM order, geometric
order, primary action still enabled) at 1280px and 390px.

**One tap.** A reaction POSTs immediately: `feedbackKind: "rating"` in one request, no
dialog, no navigation, no required fields. Tapping the same reaction again sends
`feedbackKind: "withdrawal"` with `corrects: <live rating id>` — the judgement
disappears, the history does not. Tapping the other reaction sends a
`feedbackKind: "correction"` that supersedes the live rating.

**Optional detail.** "Add detail" expands inline (never a modal) with the reason tags
for the chosen verdict plus a free-text note. Reasons are polarity-scoped: the positive
vocabulary cannot ride along on a "Not useful" judgement, and vice versa. Saving detail
is the same correction path, so the note and reasons are part of one immutable row.

**Exact revision shown.**
- A dispatch row sends `targetRevisionId` (its `currentRevisionId`) plus
  `targetObjectId` and `contentHash`.
- An inbox row has no revisions. `createInboxItem`/`updateInboxItem` store
  `source_hash = inboxSourceHash(title, projection)` covering title, summary, body,
  instruction, label, choices and details; `inboxView` exposes it as `content_hash`.
  The control sends `targetObjectId` + `contentHash`, and `POST /feedback/ratings`
  refuses a mismatch (`content_hash_mismatch`) or an unverifiable projection
  (`content_hash_unverified`). Editing an inbox item therefore produces a new
  identity: earlier feedback keeps pointing at the content it was given for.
  Legacy projections with no declared hash expose `content_hash: null` and get no
  control rather than a guess.

**Read path.** Each surface issues one `GET /api/v1/feedback/ratings?limit=500&order=desc`
and collapses it client-side: rows carrying `superseded_by` are skipped, the newest
remaining row is the live judgement, and a live withdrawal renders as "no current
reaction". `order=desc` is additive; the default remains oldest-first history.

**Reason vocabulary.** The eight negative / six positive reasons from the product
brief use the catalogue ids from this card. `fb.scope.too_generic` ("Too generic") was
added beside `fb.scope.too_broad`: the brief distinguishes a generic claim from a broad
one, and no rating had been stored under the old vocabulary.

**Behavioral observations.** Moving an item to Work and marking it read also append
`behavior.moved_to_work` / `behavior.marked_read` with `source: "orbit-inbox"`. These
are fire-and-forget: the triage action succeeds even if the observation does not, and
they never create or change a rating.

**Retired on this surface.** The previous `NoteFeedback` strip (localStorage + the
legacy `POST /dispatches/:slug/feedback`) is gone from the React note page; that
endpoint remains for other clients but is no longer what the product UI writes.

**Verification.** `node --test tests/objects/feedback-ui.test.mjs
tests/objects/inbox-feedback.test.mjs` (19 tests) and the full object suite
(`npm run test:objects`, 0 failures). `node scripts/feedback-preview.mjs --port 4321` plus
`node scripts/feedback-screenshots.mjs --base http://127.0.0.1:4321 --out <dir>` renders
the built app against the real handler and passes 67 assertions while writing 15
screenshots (desktop and 390px, Feed and Inbox, default / reacted / detail-open /
reloaded states). Screenshots are captured output, not fixtures.

## Migration 0022 rollback

Additive only. SQLite cannot drop a column without a table rewrite, so a safe
rollback leaves the nullable columns and reverts the pointer:

```sql
DROP INDEX IF EXISTS idx_obj_objects_provenance;
DROP INDEX IF EXISTS idx_obj_objects_kind_created;
DROP INDEX IF EXISTS idx_obj_events_type;
DROP INDEX IF EXISTS idx_obj_workflow_installations_ws;
DROP INDEX IF EXISTS idx_obj_workflow_installations_runner;
DROP TABLE IF EXISTS obj_workflow_installations;
UPDATE obj_meta SET v = '0021' WHERE k = 'schema_version';
```

The full object-model rollback (`scripts/objects-rollback.sh`) drops all `obj_*`
tables and now includes `obj_workflow_installations`.

## Migration 0022 review (discipline, compatibility, authorization)

Checklist used before writing `0022_workflow_provenance.sql`:

- **Numbering.** The next globally free number was `0022` across
  `orbit/migrations/objects` and `migrations/cloud`. `scripts/lib/schema-guard.mjs`
  rejects duplicates across the union; `localMigrations()` returns 22 ordered
  migrations and the newest is `0022_workflow_provenance.sql`.
- **Additive only.** Four nullable `ALTER TABLE ... ADD COLUMN`s, one
  `CREATE TABLE IF NOT EXISTS`, five `CREATE INDEX IF NOT EXISTS`, and the schema
  pointer. No `DROP`, `DELETE`, backfill, or rewrite of a live table.
- **Backward compatibility.** Historical objects/revisions have
  `provenance_json = NULL` and are read as `provenanceState: "unknown"`. Absent
  classification is `origin: "unknown"`, `eligibility: "ineligible"` with
  `missing_provenance`; it is never defaulted to `organic`. Existing
  `orbit.feedback` requests, reviews and inbox projections are unchanged; the
  existing 186-test orbit suite and 221-test cloud suite pass.
- **Authorization boundaries.** `obj_workflow_installations` carries
  `workspace_id` and every read filters by it. Evaluation and feedback model
  functions receive the authenticated `Principal`; the workspace is never taken
  from a request body. Ratings are human-only; evaluation ingest requires
  `evaluation:ingest`; grading and export are human-only (and export additionally
  requires `evaluation:export`). Provenance is written by the producing revision
  path, not by an arbitrary client `PATCH`.
- **Feature gate.** `obj_workspaces.settings_json.evaluation.enabled` defaults to
  absent/false. `evaluationEnabled()` / `setEvaluationEnabled()` are the only
  accessors; the evaluation route layer (next card) must call the gate.
- **Deploy guard state.** Live read-only check against production:
  `orbit-cloud at 0021; this checkout ships 0022; pending (1):
  0022_workflow_provenance.sql` and the guard refuses to deploy ahead of the
  database. That is the expected pre-migration state; applying `0022` belongs to
  the deployment gate, not this card. Nothing was written.

## Verification

- `cd orbit && npm run test:objects` — 186 tests at the time of writing, including
  `provenance.test.mjs`, `dataset.test.mjs`, `feedback.test.mjs`,
  `evaluation-model.test.mjs`, `migration-0022.test.mjs` and
  `provenance-feedback-api.test.mjs`.
- `cd orbit-cloud && npm test` — 221 tests, including the updated schema-guard
  expectations (release 0022; pending from 0021 is exactly
  `0022_workflow_provenance.sql`).

All tests are fixture-driven against `node:sqlite`. No VM or Incus evidence is
claimed; VM-dependent acceptance remains blocked on `incus-admin` access (RISKS B1).
