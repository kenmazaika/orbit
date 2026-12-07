# Durable Artifact conversation (`orbit.conversation/v1`)

Status: implemented on the day-2 release candidate line. Schema **0023**.
Code: `worker/objects/conversation.ts`, `submitFeedback` / `completeAction` / `failAction` in
`worker/objects/service.ts`, revision attribution in `worker/objects/service.ts` + `api.ts`.
Evidence: `scripts/artifact-conversation-evidence.mjs` → `docs/objects/artifact-conversation-evidence.json`.
Tests: `tests/objects/artifact-conversation.test.mjs`, `tests/objects/migration-0023.test.mjs`.

## What was wrong

The defect was in the write path, not the chat pane. Reading `submitFeedback` as a transaction showed
six distinct causes, of which five were real at HEAD (the sixth, a missing chat projection, was not):

1. **Non-atomic message + action.** `obj_agent_actions` (status `pending`, therefore claimable) was
   committed in a `batch()`, and the `orbit.message` row was appended in a *second* statement
   afterwards. Two failure modes: an agent could claim and start work before the user's text existed,
   and a crash between the two writes left a queued action whose retry short-circuited on the
   idempotency key — the message was permanently lost.
2. **Reconstructed text.** A workflow request stored `Run workflow: <workflow>` instead of the text
   the person typed, and conflated an execution instruction with a user-authored message.
3. **No conversation identity.** Messages were joined to an artifact only by
   `json_extract(data_json,'$.artifact_id')`. Nothing addressed the conversation as a thing, so
   "the same logical conversation" was a convention in the reader, not a fact in the data.
4. **No revision context or attribution on the message.** `base_revision_id` lived only inside the
   action's `input_json`; the author was only `created_by`; neither was exposed by the projection.
5. **Revision → interaction was one-directional.** `action.output_json.revisionId` pointed at the
   revision, but no revision pointed back at the request, so the edge disappeared if the action row
   was swept or superseded.
6. **Creation instruction absent** (baseline defect #4). A Work-originated artifact never got the
   session's opening request into its own record.

Execution status was also not durable in the conversation: it lived only on the action, and the UI
showed it through `lastRequest`. Once a later request displaced that row, the failure disappeared
from the timeline even though the message stayed.

## Data model

A message is an `orbit.message` row in `obj_objects` — the same rows `artifactState().events` already
returned. Migration 0023 adds nullable columns so identity is queryable instead of incidental:

| Column | Meaning |
| --- | --- |
| `conversation_id` | `conv_<artifact object id>` — one deterministic conversation per Artifact |
| `conversation_seq` | per-conversation monotonic tiebreaker for same-millisecond writes |
| `message_kind` | `user_feedback` · `workflow_request` · `genesis` · `agent_reply` · `system` |
| `request_id` | the action this message drives (user turns) or answers (agent turns) |
| `base_revision_id` | the revision the person was looking at when they wrote it |
| `author_id` | concrete human/agent identity (`created_by` is unchanged and still populated) |
| `obj_revisions.request_id` / `message_id` | the interaction that produced the revision |
| `obj_revisions.request_association` | `explicit` or `inferred` — never presented as more than it is |

`data_json` keeps the legacy keys **byte for byte** (`artifact_id`, `role`, `text`, `request_id`) so
every existing reader, including `json_extract` joins and third-party clients, keeps working. It adds
`message_kind`, `author_kind` (`human`/`agent`/`system`), `text_source`, `base_revision_number`,
`workflow`, `attachments` (asset ids), `revision_id`, `execution`, and for genesis messages
`source_message_id` / `source_session_id` / `source_session_external_id`.

Partial indexes keep the new columns cheap and enforce the invariants:

- `idx_obj_message_request_kind` — **unique** on `(workspace_id, request_id, message_kind)` where
  `kind = 'orbit.message'` and `request_id IS NOT NULL`. A retried write cannot append a second user
  message for the same request. Historical rows have a NULL column and are outside the index.
- `idx_obj_objects_conversation`, `idx_obj_objects_request`, `idx_obj_revisions_request`.

## Write path

`submitFeedback` now builds **one** D1 batch containing the action row, the `orbit.feedback` object,
the `targets` / `references` / `informed_by` relationships, and the message row. D1 batches are
transactional, so:

- the action can never be claimed before its message exists;
- a failure anywhere in the batch leaves neither row (`tests/objects/artifact-conversation.test.mjs`
  proves this with a statement that throws *inside* the batch);
- the message id is `msg_<sha256(workspace, artifact, idempotencyKey)>`, so a client retry is a no-op
  insert rather than a second copy.

The action's `input_json` also carries `message_id`, so the action → message edge does not depend on
the message's own columns. `completeAction` writes the reply (`agent_reply`, same conversation, same
`request_id`, `revision_id`) and mirrors `execution.status = completed` onto the request message.
`failAction` mirrors `failed` / `retrying` with the error, attempt count and next attempt time, which
is what keeps a failure visible after a later request displaces `lastRequest`.

A retry after a terminal failure is a **new action** (`<key>:retry:<uuid>`) but the **same message
row**: `conversation.attempts` records each action id and status, and `execution.action_id` follows the
current attempt.

## Original text, instructions and ratings stay distinct

| What | `role` | `message_kind` | `text_source` |
| --- | --- | --- | --- |
| Person typed feedback | `user` | `user_feedback` | `authored` |
| Person ran a workflow **and typed** | `user` | `workflow_request` | `authored` |
| Person ran a workflow with no text | `user` | `workflow_request` | `generated` + `workflow` |
| Agent reply | `agent` | `agent_reply` | `agent` |
| Origin of a Work or independently created artifact | `user`/`agent` | `genesis`/`system` | `authored`/`agent` |

`text_source: generated` is the honest label for the only synthetic string that remains (a bare
workflow run has no original text to preserve). Usefulness ratings are **not** messages: they stay
`orbit.feedback_rating` objects with their own semantics (mark-as-read ≠ negative feedback).

## Revision association

`POST /objects/:id/revisions` and `/artifacts/:id/revisions`:

- **explicit** — the writer sends `requestId` (and optionally `messageId`); the action must belong to
  that artifact and workspace or nothing is recorded;
- **inferred** — the writer sends neither, the revision `source` is `agent` or `workflow`, and exactly
  one action is `claimed`/`working` for the artifact. Ambiguous, human-published and foreign-id cases
  record nothing. The row says `request_association = 'inferred'` so downstream code can tell.

The bridge does not need to change for this to work; passing `requestId` from `saveWorkArtifact` would
upgrade `inferred` to `explicit` and is the recommended follow-up.

## Work-originated and independently-created artifacts

- Work → Artifact: when an artifact is created (or re-used) with `work_session_id`, the session's
  **first persisted user turn** is copied into the artifact conversation as a `genesis` message with
  `source_message_id` + `source_session_id`/`source_session_external_id`. The text is copied verbatim;
  nothing is synthesised. A session with no user turn records nothing. The Explore/Work handoff
  (`orbit.context_handoff`) still holds the full transcript by reference — this copy exists so the
  Artifact keeps its own durable origin after the session is archived.
- Independent creation: `POST /objects` accepts `origin_message` (`{text, author_kind, author_id?,
  source_message_id?}`). A bare string is treated as an **agent** instruction (`role: agent`,
  `message_kind: system`) — authorship is never assumed to be human. Omit it and no message is
  recorded, because no original was ever persisted.

## Retrieval and projection

- `GET /artifacts/:id/conversation` returns `schema`, `artifact {object_id, artifact_id, title}`,
  `conversation {id, message_count, user_message_count, started_at, last_at}`, `messages[]` (all
  identity fields above), `revisions[]` with their request edges, and an explicit `recoverable`/`note`
  pair. It is a projection of the same rows `artifactState().events` returns, not a second store.
- `artifactState().events` keeps its shape (`id`, `role`, `text`, `request_id`, `created_at`) and adds
  the new fields, so the existing chat pane is unaffected.
- `buildContextPack` gains `conversation` (role, kind, text, request/revision ids, execution) and takes
  `latestDirection` from the newest user turn. Explore→Artifact and Work→Artifact propagation are
  unchanged; the handoff block is still first.

## Historical recovery — what was and was not recoverable

| Data | Recoverable? | Why |
| --- | --- | --- |
| Feedback submitted after this change | Yes | Stored atomically with its action |
| Feedback whose action exists but whose message is missing (the old two-step crash window) | Yes | `recoverRequestMessage` rebuilds the row from the action's persisted `input_json` (`recovered: true`); it never dispatches a second action |
| Feedback submitted before this change on the same message store | Preserved, partially enriched | `text`, `request_id`, `created_at`, `role` were genuinely persisted and stay readable. `conversation_id`, `base_revision_id`, `author_id`, `message_kind` are **NULL**: there is no reliable way to derive them retroactively, and none is invented |
| The text of an old message whose action row was deleted | **No** | Not persisted anywhere; nothing is fabricated |
| Work session messages before this change | Preserved in the session; not copied retroactively | `orbit.work_message` rows still exist and are reachable through the context handoff. A backfill would have to guess which turn was "the request", so it is deliberately not attempted |
| The creation instruction of artifacts created before this change without a Work session | **No** | Never persisted; the conversation honestly reports `recoverable: false` for such an artifact |
| Workflow runs before this change | Partially | The action's `input_json` holds the workflow and any text; the old message row says `Run workflow: X`. Both are kept as they were, not rewritten |

Migration 0023 does not backfill anything. Every existing row keeps NULL in the new columns, which is
exactly what "we do not know" should look like.

## Migration and release notes

- `migrations/objects/0023_artifact_conversation.sql` is additive: nullable columns, `CREATE INDEX IF
  NOT EXISTS`, no row rewritten, nothing outside `obj_*` touched. It advances
  `obj_meta.schema_version` to `0023`.
- The test shim and `scripts/journey-stack.mjs` list migrations explicitly; both now include 0023.
- Applying 0023 to a 0022 database with existing rows is covered by `migration-0023.test.mjs`.
- **Release ordering:** the guarded deploy reads the newest migration in the checkout and refuses to
  deploy when production D1 is behind. Landing this in the core submodule therefore requires applying
  0023 to prod/staging D1 *before* the deploy, and updating the `~/orbit-cloud` copies of the
  migration list (`tests/d1-shim.mjs`) and the schema-guard expectations (newest migration name).
- Older code reading a 0023 database is unaffected: the new columns are nullable and ignored.

## Running the checks

```bash
cd ~/orbit-cloud/orbit
npm run test:objects                     # 281 tests, includes 16 conversation + 4 migration-0023
node scripts/artifact-conversation-evidence.mjs   # writes docs/objects/artifact-conversation-evidence.json
```
