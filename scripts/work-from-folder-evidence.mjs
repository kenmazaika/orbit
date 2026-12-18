#!/usr/bin/env node
// Card 08 evidence run — the "Done when" path against the real object handler
// and the node:sqlite D1 shim, printing the facts to stdout for the evidence file.
//
//   node scripts/work-from-folder-evidence.mjs
import { stack, mkFolder, mkText, mkBinary, uploadForm, mintAgentToken } from '../tests/objects/files-harness.mjs';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 4, 4, 4]);
const log = (label, value) => console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);

const { db, call } = await stack();
const sprints = await mkFolder(call, 'Sprints');
const folder = await mkFolder(call, 'Timely Rain', sprints.id);
const instr = await mkText(call, folder.id, 'instructions.md', '# Timely Rain\n\nShip work-from-folder.\n');
await mkText(call, folder.id, 'notes.txt', 'Working notes.\n');
await mkBinary(call, folder.id, 'mock.png', PNG, 'image/png');

const created = await call('/work', {
  method: 'POST',
  body: {
    message: 'Read the folder and propose the next step.',
    mode: 'guided', workflow: undefined,
    genesis: { type: 'folder', ref: folder.id, title: 'Timely Rain' },
    idempotencyKey: 'evidence:work-from-folder',
  },
});
if (created.status !== 201) throw new Error(JSON.stringify(created.json));
const workId = created.json.work.id;
log('1. POST /work {genesis:{type:"folder", ref:"' + folder.id + '"}}', `${created.status} work.id=${workId}`);

const recorded = (await call(`/work/${workId}`)).json;
log('2. GET /work/:id inputs.folders', recorded.inputs.folders.map((f) => `${f.path} (${f.folder_id})`));
log('   inputs.manifest', recorded.inputs.manifest.map((e) => `${e.path} | ${e.file_id} | ${e.version_id} | ${e.content_hash.slice(0, 12)}…`));
log('   inputs.manifest_hash', recorded.inputs.manifest_hash);
log('   inputs.frozen_at', String(recorded.inputs.frozen_at));

// execution start: the bridge claims the pending action
const tok = await mintAgentToken(db, ['*']);
const claimed = await call(`/agent/actions/${recorded.activeAction.id}/claim`, {
  method: 'POST', body: { worker: 'evidence-bridge' }, auth: null, headers: tok.headers,
});
if (!claimed.json.ok) throw new Error(JSON.stringify(claimed.json));
const frozen = (await call(`/work/${workId}`)).json;
log('3. claim work action (execution start)', `action=${recorded.activeAction.id} ok=${claimed.json.ok}`);
log('   inputs.frozen_at', frozen.inputs.frozen_at);
log('   inputs.frozen_by_action_id', frozen.inputs.frozen_by_action_id);
log('   inputs.live.changed', String(frozen.inputs.live.changed));

// edit the live folder while work is underway
const pin = frozen.inputs.manifest.find((e) => e.path === 'instructions.md');
const live = (await call(`/folders/${folder.id}`)).json.files.find((f) => f.id === pin.file_id);
const edited = await call(`/files/${pin.file_id}/markdown`, {
  method: 'PUT', body: { content: '# Timely Rain — edited live\n', base_version_id: live.current_version_id },
});
const added = await mkText(call, folder.id, 'added-mid-work.md', '# Added while work is underway\n');
log('4. live edit', `PUT /files/${pin.file_id}/markdown → ${edited.status} new version ${edited.json.version.id}`);
log('   live add', `POST /files added-mid-work.md → ${added.file.id}`);

const after = (await call(`/work/${workId}`)).json;
console.log('5. GET /work/:id after live edits');
log('   manifest unchanged', JSON.stringify(after.inputs.manifest) === JSON.stringify(frozen.inputs.manifest));
log('   manifest_hash unchanged', after.inputs.manifest_hash === frozen.inputs.manifest_hash);
log('   frozen_at unchanged', after.inputs.frozen_at === frozen.inputs.frozen_at);
log('   inputs.live.changed', String(after.inputs.live.changed));
log('   pinned version still readable', `${(await call(`/files/${pin.file_id}/content?version=${pin.version_id}`)).text.trim().split('\n')[0]}`);
log('   live version now', (await call(`/files/${pin.file_id}/content`)).text.trim().split('\n')[0]);
log('6. file activity queued actions', String(after.events.filter((e) => e.type === 'work.action').length - frozen.events.filter((e) => e.type === 'work.action').length) + ' new work.action events');
