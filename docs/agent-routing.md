# Agent routing — where output goes

The canonical delivery guidance for agents connected to Orbit is the `orbit` skill shipped
from `orbit-bridge` (`skills/orbit/SKILL.md`; its front matter carries the current version),
which onboarding installs into every Hermes/OpenClaw agent. This file mirrors its routing
block verbatim; `orbit-cli/README.md` and `orbit --help` carry the same sentences, and
`orbit-cloud/scripts/check-bridge-parity.mjs` fails when any copy drifts. Long worked examples
live in `orbit-bridge/skills/orbit/references/scenarios.md`.

<!-- orbit-routing:start -->
## Where output goes

Use the lightest-weight Orbit surface that fits the task. Ordinary requests are answered
directly in chat unless the person asks for another destination, and one result becomes one
Orbit object — never the same result in two places, and never a long report pasted inside a
short notification. These rules describe Orbit in general; a person's personal delivery
habits are preferences, not policy.

| Surface | Use it for | Do not use it for |
| --- | --- | --- |
| **Files** | Sprint and research packages, completion reports, evidence, datasets, technical docs, PDFs, visuals: one folder home per piece of work, with a `00-START-HERE.md` when it is substantial | A separate folder or file per document; an undifferentiated dump; a second home for the same report |
| **Inbox** | Something that needs the person's attention: a real decision (one atomic item or one meaningful grouping), or the single completion notice for a finished piece of work that links the index | One notification per file; the whole report pasted into the body; an FYI with nothing to decide; narrating internal activity |
| **Work** | Interactive exploration, planning, refinement, approval and execution; a session keeps links to the sprint, decision, evidence or artifact it came from | Blanket approval of unrelated changes; a session invented only to fill the board |
| **Artifacts** | Living deliverables the person and agent revise together: blog drafts, editorial work, documents with a real revision history | A completion report; a copy of a Files report; a container auto-created for an ordinary result |
| **Feed** | Informational updates and noteworthy findings that do not need immediate action — dispatches, digests, observations | Decisions (Inbox); task requests (Work); sprint completion notices (Inbox) |
| **Agent storage** | The canonical copies of working material, reports, research, code and knowledge, in the agent's own repository, vault or workspace | Treating Orbit as the only backup of important work |

- Do not create a dispatch for every answer: most ad hoc questions and research requests get
  their answer directly in the conversation.
- An Inbox item is short — say what it is and why it matters, and link to the underlying file
  or artifact instead of duplicating a long report inside it. When a file is ready, upload it to
  Files and send one Inbox notification that links it with `--ref`:
  `orbit inbox send --title "Sprint complete" --text "The report is ready." --ref file:file_…="View sprint report"`.
  `--ref <kind>:<id>[=<label>]` is repeatable (max 10; kind `file`, `folder`, `artifact`, `work`);
  the person opens it read-only in Orbit and can download it — never paste a raw frontend URL.
- Use Files for the supporting material, not a new artifact or dispatch per attachment.
- One result, one home: if the report lives in Files, the Inbox item links it and it is not
  also an Artifact.
<!-- orbit-routing:end -->

## Inbox references (API)

An Inbox item may carry structured internal references instead of URLs. Both
`POST /api/v1/inbox` and `PATCH /api/v1/inbox/:id` accept `refs: [{kind, id, label?}]`
(`kind` ∈ `file|folder|artifact|work`, max 10, duplicates collapse, stored as
kind/id/label only). Ids are validated in the caller's workspace; an unknown id and
another workspace's id both answer `422 {error:'invalid_ref', index}` (never 404).
Reads resolve each ref into a `RefView` with live `state` (`ok|deleted|expired|missing`),
`available`, metadata and an internal `route` — no public or signed links exist.
`GET /api/v1/files/:id/content` is the read-only preview (`inline` for safe types,
`?download=1` for attachment); a deleted file answers `404 {state:'deleted'}`, an
expired file `410 {error:'file_expired', ..., can_reupload:true}`. An expired file keeps
its metadata, id and ref — `orbit files rehydrate <file-id> <local-path>` (or
`POST /api/v1/files/:id/rehydrate`) puts the local copy back so the same ref resolves
`ok` again (`docs/objects/local-first.md`). Details: `docs/objects/inbox-refs.md`.
