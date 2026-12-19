# Agent routing — where output goes

Canonical delivery-routing guide for agents connected to Orbit. The copy every connected agent
loads is `skills/orbit/SKILL.md` in the `orbit-bridge` bundle (installed into Hermes and OpenClaw
by onboarding STEP 6). This file mirrors the same text for the core docs; the CLI (`orbit --help`,
`orbit-cli/README.md`) and the onboarding instruction carry the same rules.

## Where output goes

Use the lightest-weight Orbit surface that fits the task. Ordinary requests are answered
directly in chat unless the person asks for another destination, and one result becomes one
Orbit object — never the same result in two places, and never a long report pasted inside a
short notification. These rules describe Orbit in general; a person's personal delivery
habits are preferences, not policy.

| Surface | Use it for | Examples |
| --- | --- | --- |
| **Dispatches** | Substantial asynchronous material meant mainly to be read | scheduled daily report, weekly strategic review, recurring research briefing, periodic operational summary — what a scheduled email would have carried |
| **Inbox** | Something that needs the person's attention; concise, linking to the material | actionable recommendation, approval request, decision, important notification, completed work to review, notification that a file is ready |
| **Artifacts** | Collaborative, evolving written deliverables | blog post, newsletter, long-form document, proposal — anything revised over time; supporting research, images and PDFs live in Files |
| **Work** | Interactive exploration, planning and execution | exploring an idea, refining a rough dictation, developing an editorial approach, planning an engineering project, executing a defined task |
| **Files** | Transfer, staging, organization and reuse of supporting material; a bridge between Orbit and the agent's local environment | preparing sprint instructions, queuing files for an agent, moving a document between phone and server, receiving an agent-generated PDF, organizing screenshots and research, reusable attachments for an artifact |

- Do not create a dispatch for every answer: most ad hoc questions and research requests get
  their answer directly in the conversation.
- An Inbox item is short — say what it is and why it matters, and link to the underlying file
  or artifact instead of duplicating a long report inside it. When a file is ready, upload it to
  Files and send one Inbox notification that links it with `--ref`:
  `orbit inbox send --title "Sprint complete" --text "The report is ready." --ref file:file_…="View sprint report"`.
  `--ref <kind>:<id>[=<label>]` is repeatable (max 10; kind `file`, `folder`, `artifact`, `work`);
  the person opens it read-only in Orbit and can download it — never paste a raw frontend URL.
- Use Files for the supporting material, not a new artifact or dispatch per attachment.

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
