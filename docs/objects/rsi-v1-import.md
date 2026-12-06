# Importing the RSI v1 experiment

The closed `orbit-rsi-v1` board contains the only real human-graded material this
product has: three optimized loops, their frozen baselines, and a pre-registered blind
exercise that was never answered. This page describes how that archive becomes blind
grading batches in one workspace, what is deliberately left out, and how a completed
label comes back out.

The importer lives in `scripts/rsi-v1-archive.mjs` (read + verify), `scripts/rsi-v1-import.mjs`
(write), `scripts/rsi-v1-patch.mjs` (deploy-time SQL replay) and
`scripts/rsi-v1-anchor-answers.mjs` (labels back to the frozen scoring sheet).

## What counts as evaluation data

Two sources, and nothing else:

| Source | What it is | Pairs |
| --- | --- | --- |
| `rsi-v1-anchor` | The exact pending blind exercise from task `t_46831b23`: 10 pairs, 4 proxy (2 research, 2 strategist) and 6 real-label. | 10 |
| `rsi-v1-corpus` | Baseline/candidate pairs the study actually judged, per loop and generation. | 41 |

Both are imported as **paired** examples only. A pair is one grading target; the two
outputs behind it are never also queued as individual examples, which would double the
work for the same judgment.

## Anchor fidelity

The packet is parsed from `workspaces/t_46831b23/ANCHOR-PACKET.md` (the later revision
whose `SHA256SUMS.txt` matches; the earlier attachment revision leaked the judge's side
in `SAMPLE-TABLE.md`). Each option is required to match the sealed key's `A_sha256` /
`A_len` (and B) before it is accepted, so a changed packet fails the import instead of
silently importing different text. The frozen packet prints proxy-pair text with the
canonical trailing newline stripped; the importer restores the byte form the sealed
hash was taken over.

Display order is preserved: `submitEvaluationPair` derives left/right from
`sha256("orbit.order/v1|seed|a|b")`, so the importer searches for an `orderSeed` that
places packet Option A on the left. Ken therefore sees the same A/B layout
`SEALED-KEY.json` describes, and `prefer_left` means "picked packet A".

The sealed key itself is never imported. Nor are the judge's verdicts: they stay in the
archive, so there is nothing in Orbit to leak during grading.

## What is excluded, and why

The archive is a working directory, not a dataset. Excluded by rule:

| Category | Examples | Why |
| --- | --- | --- |
| Control arms | `control-identity-*`, `control-degraded-*`, `control-patina-*` | Planted identity/degradation probes, not real candidates. |
| Probes | `probe-saturation`, `probe-thin-day`, `*-abstain`, `*-duplicate-probe` | Deliberate abstention/duplication scenarios. |
| Stability reps | `seed20261206`, `seed20261207` | Repeated generations of the same arm, not new comparisons. |
| Harness reproductions | `t_dbe237b0`, `t_a1a05def`, `t_4775c395/harness` | Baseline reproduction / judge repair runs of the same cases. |
| Duplicate captures | 200 byte-identical copies across workspaces and extracted tarballs | Same output, different directory. |
| Failed executions | records with `parse_error_first_attempt`, empty `rendered`, or a hash mismatch | Nothing meaningful to grade. |
| Study-excluded cases | `research-2026-11-28` (abstention), `research-2026-12-01/02` gen2 screen discards | The study itself excluded them. |

The corpus importer only takes the exact generation file the study judged (seed
`20261205`), looks it up by an explicit path per loop/generation/case, and aborts the
pair if either file is missing. It never substitutes a lookalike.

## Idempotency

Every entity has a stable key:

- output object: `external_id = rsi_v1_output_<first 32 hex of content sha256>`;
- revision: `rev_rsi_v1_<first 24 hex of content sha256>` (a repeat returns the stored row);
- batch / item / pair: the `client_*_id`, answered by the model layer with `duplicate: true`.

`scripts/rsi-v1-import.mjs` runs the whole manifest twice in one invocation and reports
`idempotent: true` only when the second pass creates nothing. Output content is deduped
by hash, so a frozen baseline reused by three generations is stored once and referenced
by three pairs.

## Writing to production

The worker is the only thing that may write: the importer either speaks the HTTP API
with a human session, or runs the real model functions over a D1-shaped SQLite file.
It never constructs evaluation rows by hand.

At the time of this import, production is at schema `0021` and the deployed worker has
no `/evaluation` route, so the write cannot land until the deployment gate applies
migration `0022` and deploys the worker. The supported sequence is:

```sh
# 1. a read-only copy of production, at the schema the deployment will run
npx wrangler d1 export orbit-cloud --remote --out prod.sql
sqlite3 replica.db < prod.sql
sqlite3 replica.db < orbit/migrations/objects/0022_workflow_provenance.sql

# 2. import through the real model layer
node orbit/scripts/rsi-v1-import.mjs \
  --archive ~/.hermes/kanban/boards/orbit-rsi-v1 \
  --batch all --db replica.db \
  --workspace ws_ken_cloud --expect-owner kmazaika@gmail.com \
  --out import-report.json

# 3. replay the validated writes as an additive patch, and verify it first
node orbit/scripts/rsi-v1-patch.mjs --baseline pristine.db --imported replica.db \
  --out rsi-v1-import.sql --verify
npx wrangler d1 execute orbit-cloud --remote --file rsi-v1-import.sql
```

Or, once the worker is live, over HTTP with a **human** session token (batch creation
is human-only by design):

```sh
node orbit/scripts/rsi-v1-import.mjs --batch all \
  --base-url https://orbit.notesfromtheloop.com --token "$ORBIT_SESSION_TOKEN" \
  --workspace ws_ken_cloud
```

## Getting labels back

The workspace gate is off by default. The owner turns it on in **Settings → Evaluation**;
that is the explicit authorization, and merely having imported data grants nothing.
Grading then lives inside **Inbox** as an `Evaluation` filter — it is not a navigation
destination and does not change unread counts.

Export (human-only, `evaluation:export`):

```sh
orbit eval export --batch <batch-id> --split unassigned --dataset diagnostic \
  --format jsonl --out labels.jsonl
```

`dataset=diagnostic` is required for these items: their provenance is truthfully
partial (an RSI loop run is not an Orbit workflow installation, so installation and
execution ids do not exist), and a `human-preference` export excludes partial
provenance on purpose. The labels are complete; the *eligibility* classification says
"not training evidence yet". An owner can promote individual items later with the
documented eligibility override, which requires a recorded reason.

For the anchor, the frozen pre-registration can be applied directly:

```sh
node orbit/scripts/rsi-v1-anchor-answers.mjs --export labels.jsonl \
  --map import-report.json --out anchor-answers.csv
python3 score_anchor.py --apply   # from the archive's workspace copy
```

`equal` and `neither` map to `Tie`; `unsure` and `skipped` map to an unanswered row.
That mapping is printed by the converter rather than applied silently.

## Blindness guarantees

The grading projection (`listPendingEvaluation`) returns only target ids, output text
and the presentation order token. The importer audits the payload it just produced and
fails if it finds `variant_id`, `item_a_id`, `item_b_id`, `order_seed`, `execution_id`
or `model`. `scripts/rsi-v1-import-screenshots.mjs` additionally asserts in a real
browser that the page chrome names no arm, model, experiment or generation, and that
the paired vocabulary is exactly the six answers.
