# Work input snapshot — folders and files as explicit Work inputs

Card 08. Implements ARCHITECTURE.md §4.6 / §4.6.1 / D18.

A folder (or individual files) can be an **explicit input** to a Work session.
"Start work with this folder" on a folder detail opens the existing Work
experience; the session records a **snapshot manifest** of the files it was
given, and the live folder stays editable the whole time.

## Three distinct things

| | What it is | Where it lives | Does it change? |
|---|---|---|---|
| **Live folder** | The working collection the person keeps editing | `orbit.folder` / `orbit.file` rows (Files) | Yes — edits, uploads, renames, deletes, always |
| **Input snapshot** | The versions the session was started with | `work.data.inputs` (and `GET /work/:id` → `inputs`) | Only until `frozen_at` is set; never after |
| **Produced files** | Files the agent wrote back | `work.data.outputs` + `produced` relationship | Grows with each agent turn that reports outputs |

None of these are the same row or the same list. Editing the live folder
changes nothing in the snapshot; writing an output file adds nothing to the
manifest.

## Lifecycle

1. **Creation** — `POST /api/v1/work` with
   `genesis: { type: 'folder', ref: <folder id | absolute path | name> }`
   (optionally `title`, `message`, `mode: 'guided' | 'explore'`, `workflow` from
   the workspace workflow registry). The server resolves the folder against the
   live tree (`404 folder_not_found` when it does not exist, `409
   ambiguous_folder` when a bare name matches more than one), walks it
   (`folderTree`, depth 12) and stores `data.inputs`:

   ```jsonc
   "inputs": {
     "folders": [
       { "folder_id": "fld_…", "name": "Timely Rain", "path": "/Sprints/Timely Rain",
         "folders": [ { "id": "fld_…", "path": "mockups" } ], "truncated": false }
     ],
     "file_ids": [],                       // loose files attached by id (not via a folder)
     "manifest": [
       { "path": "instructions.md", "file_id": "file_…", "version_id": "fver_…",
         "content_hash": "…", "size": 4210, "mime": "text/markdown",
         "folder_id": "fld_…" }
     ],
     "manifest_hash": "<sha256 of the canonical JSON of the sorted pinned entries>",
     "captured_at": "2026-12-18T21:20:00.000Z",
     "frozen_at": null,                    // set at execution start
     "frozen_by_action_id": null
   }
   ```

   - Paths are **folder-relative**, `/`-separated, sorted by code point. Loose
     files (attached by id) are listed by their absolute path, with
     `folder_id: null`; `file_ids` records them separately.
   - One entry per file id. `manifest_hash` covers the six pinned fields only
     (`path, file_id, version_id, content_hash, size, mime`), so it is stable
     across restarts and database copies.
   - `data.genesis` for a folder session: `type: 'folder'`, `ref` = folder id,
     `folder_id`, `folder_path`, `folder_files`, `manifest_hash`, `url` =
     `<origin>/files/<folder_id>` (from the request/deployment origin, never a
     literal), and `snapshot` = a short model-facing index (folder, subfolders,
     live-folder link, the manifest table with file id + version id, the
     `orbit files pull` / `orbit files read --version` hints, the "files are
     context, not authorization" line) capped at 8 000 chars. The existing
     bridge renders `genesis.snapshot` as `<<<SOURCE>>>`, so no bridge change
     is needed for folder sessions.
   - Starting Work **never writes to the folder**.

2. **Execution start** — `claimAction` on the first `work.*` action of the
   session calls `freezeWorkInputs` (`worker/objects/work-inputs.ts`). If the
   folder changed between creation and dispatch, the manifest is rebuilt once
   from live state (execution consumes the versions that exist when it starts);
   `frozen_at` and `frozen_by_action_id` are written, `work.inputs_frozen` is
   recorded (with `previous_hash` and `manifest_hash`), and `captured_at` keeps
   the original creation time. If the folder was deleted before dispatch, the
   creation manifest is kept and frozen as recorded. A freeze error never
   blocks the claim.

3. **After the freeze** — nothing rewrites the manifest. `GET /work/:id` →
   `inputs.live` compares the live folder with the snapshot for display only
   (`changed`, `manifest_hash`, `files`, `missing`); the UI says the live folder
   has changed while showing the recorded snapshot untouched.

4. **Additional inputs** — `POST /api/v1/work/:id/inputs` with
   `{ folder_ids?: string[], file_ids?: string[] }` (ids, paths or names) attaches
   folders/files to an existing session. Before the freeze they accumulate.
   After the freeze the call is refused with `409 inputs_frozen`. A human may
   pass `refreeze: true` (only while no action is active — otherwise `409
   action_active`; an agent principal gets `403 forbidden`): the manifest is
   rebuilt from live state and left unfrozen so the next dispatch pins the new
   versions. Every attach records a `work.inputs` event and a `work_message`
   note (kind `inputs`) — the bridge prompt includes messages, so the agent sees
   the pinned ids/versions for inputs added after creation.

5. **Produced files** — `POST /work/:id/agent-result` accepts
   `outputs: { file_ids: [...] }`. Known file ids are appended to
   `work.data.outputs` (`file_id, path, filename, version_id, content_hash,
   size, mime, action_id, at`), linked with a `produced` relationship (session →
   file) and logged as `work.outputs`. Unknown ids are ignored. Outputs are
   never added to the manifest.

## Reading recorded inputs later

- `GET /files/:id/content?version=<fver_…>` serves the exact pinned bytes even
  after the live file is moved to the trash (an explicit version is an immutable
  recorded input; without `version` a trashed file is still `404`).
- Version pruning (`pruneVersions`) never drops a version id pinned by any Work
  manifest.
- The retention GC (`runFilesGc`) keeps a trashed file whose id/version is pinned
  by a Work manifest — its tombstone row, versions, blob and storage accounting
  stay; manifest-pinned files are `retention_class='pinned'` (`expires_at NULL`),
  and the live-execution protection ends when the session is closed/cancelled
  (see `docs/objects/retention.md`).

## Safety

- Creating, uploading, editing, moving, restoring or deleting a file never
  creates an agent action: no file route touches `obj_agent_actions`, and the
  objects test asserts the action/event counts and session state are unchanged.
- A single folder may back several sessions and artifacts at once; each session
  freezes its own manifest (`frozen_at` per session), and artifact attachments
  are separate `obj_artifact_files` rows.
- Files remain context, not authorization: the genesis index says so, and the
  normal Work approval gates still apply.

## API summary

| Method | Path | Notes |
|---|---|---|
| `POST` | `/work` | `genesis.type = 'folder'` → records `inputs`; `404 folder_not_found`, `409 ambiguous_folder`, `400 folder_required` |
| `GET` | `/work/:id` | adds `inputs` (view above + `frozen`, `live`) and `outputs` |
| `POST` | `/work/:id/inputs` | `{folder_ids?, file_ids?, refreeze?}`; `409 inputs_frozen`, `409 action_active`, `403 forbidden`, `404 folder_not_found/file_not_found`, `400 inputs_required` |
| `POST` | `/work/:id/agent-result` | accepts `outputs.file_ids` |

## Code

- `worker/objects/work-inputs.ts` — `buildWorkInputs`, `manifestHash`,
  `describeWorkInputs`, `freezeWorkInputs`, `workInputsView`,
  `pinnedWorkInputVersions`.
- `worker/objects/work.ts` — `createWork` folder genesis, `postWorkInputs`,
  `getWork` inputs/outputs, `applyAgentResult` outputs, `/work/:id/inputs` route.
- `worker/objects/service.ts` — `claimAction` freezes inputs at execution start.
- `worker/objects/files.ts` — pinned versions survive pruning; `content?version=`
  reads a trashed file's pinned version.
- `worker/objects/files-retention.ts` / `files-gc.ts` — Work manifest pins + live-session protections for expiry and blob collection.
- `react/src/pages/Work.tsx` — folder input chip in the Work composer
  (`/work?folder=<id>`), workflow selector for both modes, `InputsPanel` in the
  thread; `react/src/pages/FolderDetail.tsx` — "Start work with this folder"
  opens the composer; `react/src/api.ts` — `filesApi.startWork`.
- Tests: `tests/objects/work-from-folder.test.mjs`,
  `tests/browser/work-from-folder.test.mjs`; screenshots script
  `scripts/work-from-folder-screens.mjs`; stack hook `/__claim` in
  `scripts/files-stack.mjs` (claims a pending `work.*` action the way the bridge
  does).
