// PV-1 provenance: exact revision binding, no invention, immutability, and
// refusal of paths/conversation text in replay context.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, getObject, listRevisions,
} from '../../worker/objects/service.ts';
import {
  normalizeProvenance, provenanceState, provenanceUnknowns, recordRevisionProvenance,
} from '../../worker/objects/provenance.ts';

const user = userPrincipal();
const HASH = `sha256:${'a'.repeat(64)}`;

function provenance(overrides = {}) {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_document-review',
    installation_id: `wfinst_${'b'.repeat(32)}`,
    execution_id: 'wfexec_1234abcd',
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T18:22:04.118Z',
    origin_object_id: null,
    origin_revision_id: null,
    source_refs: [],
    local_context: null,
    experiment_id: null,
    variant_id: null,
    dataset_classification: { origin: 'organic', label_kind: 'unknown' },
    ...overrides,
  };
}

async function fixture() {
  const db = makeDb();
  await ensureWorkspace(db);
  const artifact = await createObject(db, user, { kind: 'orbit.artifact', title: 'Draft', externalId: 'draft' });
  return { db, artifact };
}

test('a complete workflow provenance normalizes to full and is bound to the revision and object', async () => {
  const { db, artifact } = await fixture();
  const created = await createRevision(db, user, artifact.id, {
    content: '# One', source: 'workflow', provenance: provenance(), requireProvenance: true,
  });
  assert.equal(created.error, undefined);
  assert.equal(created.revision.provenanceState, 'full');

  const object = await getObject(db, user, artifact.id);
  assert.equal(object.provenanceState, 'full');
  assert.equal(object.provenance.schema, 'orbit.provenance/v1');
  assert.equal(object.provenance.workflow_definition_id, 'wfdef_document-review');
  assert.equal(object.provenance.execution_id, 'wfexec_1234abcd');

  const revisions = await listRevisions(db, user, artifact.id);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].provenanceState, 'full');
  assert.equal(revisions[0].provenance.origin_revision_id, null);
});

test('historical objects and revisions read as explicit unknown, never as an empty record', async () => {
  const { db, artifact } = await fixture();
  await createRevision(db, user, artifact.id, { content: '# Historical', source: 'seed' });
  const object = await getObject(db, user, artifact.id);
  assert.equal(object.provenance, null);
  assert.equal(object.provenanceState, 'unknown');
  const revisions = await listRevisions(db, user, artifact.id);
  assert.equal(revisions[0].provenance, null);
  assert.equal(revisions[0].provenanceState, 'unknown');
  assert.deepEqual(provenanceUnknowns(null), ['provenance']);
});

test('a workflow-sourced revision can be refused when provenance is required and absent', async () => {
  const { db, artifact } = await fixture();
  const result = await createRevision(db, user, artifact.id, {
    content: '# No provenance', source: 'workflow', requireProvenance: true,
  });
  assert.deepEqual(result, { error: 'provenance_required' });
  const revisions = await listRevisions(db, user, artifact.id);
  assert.equal(revisions.length, 0, 'a refused revision must not be written');
});

test('invalid provenance is refused before any write', async () => {
  const { db, artifact } = await fixture();
  const bad = provenance({
    local_context: { ref: '/home/matthew/private/context.txt', hash: HASH, bytes: 12, redacted: true },
  });
  const result = await createRevision(db, user, artifact.id, {
    content: '# Bad', source: 'workflow', provenance: bad, requireProvenance: true,
  });
  assert.equal(result.error, 'invalid_provenance');
  assert.equal(result.detail.error, 'local_ref_must_be_opaque');
  assert.equal((await listRevisions(db, user, artifact.id)).length, 0);
});

test('conversation text, memory and paths cannot hide inside local context or source refs', () => {
  assert.equal(
    normalizeProvenance(provenance({
      local_context: { ref: 'local:ctx/1', hash: HASH, bytes: 10, redacted: true, conversation: 'user: hi' },
    })).error,
    'unexpected_provenance_field',
  );
  assert.equal(
    normalizeProvenance(provenance({
      local_context: { ref: 'local:ctx/1', hash: HASH, bytes: 10, redacted: false },
    })).error,
    'local_context_must_be_redacted',
  );
  assert.equal(
    normalizeProvenance(provenance({
      source_refs: [{ kind: 'url', ref: 'file:///etc/passwd', hash: null }],
    })).error,
    'invalid_provenance_field',
  );
  assert.equal(
    normalizeProvenance(provenance({
      source_refs: [{ kind: 'local', ref: '~/secret.md', hash: HASH }],
    })).error,
    'local_ref_must_be_opaque',
  );
  assert.equal(
    normalizeProvenance(provenance({
      source_refs: [{ kind: 'object', ref: 'private/notes.md', hash: HASH }],
    })).error,
    'invalid_provenance_field',
    'an object ref must be an id, not a relative path',
  );
  assert.equal(
    normalizeProvenance(provenance({ conversation: 'full transcript' })).error,
    'unexpected_provenance_field',
  );
});

test('an opaque local reference plus hash is accepted and reported as redacted', () => {
  const normalized = normalizeProvenance(provenance({
    local_context: { ref: 'local:bridge/context/9f2c', hash: HASH, bytes: 18422, redacted: true },
    source_refs: [
      { kind: 'object', ref: 'obj_source', hash: HASH },
      { kind: 'url', ref: 'https://example.com/x', hash: null },
      { kind: 'local', ref: 'local:files/abc', hash: HASH },
    ],
  }));
  assert.equal(normalized.error, undefined);
  assert.equal(normalized.provenance.local_context.redacted, true);
  assert.equal(normalized.provenance.local_context.bytes, 18422);
  assert.equal(normalized.provenance.source_refs.length, 3);
});

test('revision provenance is immutable; a correction is a new revision, not an edit', async () => {
  const { db, artifact } = await fixture();
  const created = await createRevision(db, user, artifact.id, {
    content: '# One', source: 'workflow', provenance: provenance(), requireProvenance: true,
  });
  const first = await recordRevisionProvenance(db, user, {
    objectId: artifact.id, revisionId: created.revision.id, provenance: provenance(),
  });
  assert.equal(first.duplicate, true, 'same provenance is idempotent');

  const changed = await recordRevisionProvenance(db, user, {
    objectId: artifact.id, revisionId: created.revision.id,
    provenance: provenance({ execution_id: 'wfexec_9999abcd' }),
  });
  assert.equal(changed.error, 'provenance_immutable');

  const correction = await createRevision(db, user, artifact.id, {
    content: '# Two', source: 'workflow',
    provenance: provenance({ execution_id: 'wfexec_c0ffee01', origin_revision_id: created.revision.id }),
    requireProvenance: true,
  });
  assert.equal(correction.error, undefined);
  const revisions = await listRevisions(db, user, artifact.id);
  assert.equal(revisions.length, 2);
  assert.equal(revisions[0].provenance.execution_id, 'wfexec_1234abcd');
  assert.equal(revisions[1].provenance.origin_revision_id, created.revision.id);
  const object = await getObject(db, user, artifact.id);
  assert.equal(object.provenance.execution_id, 'wfexec_c0ffee01');
});

test('a later revision without provenance clears the object copy but keeps revision history', async () => {
  const { db, artifact } = await fixture();
  const workflow = await createRevision(db, user, artifact.id, {
    content: '# One', source: 'workflow', provenance: provenance(), requireProvenance: true,
  });
  assert.equal((await getObject(db, user, artifact.id)).provenanceState, 'full');
  await createRevision(db, user, artifact.id, { content: '# Two', source: 'feedback' });
  const object = await getObject(db, user, artifact.id);
  assert.equal(object.provenance, null, 'object copy mirrors the current revision');
  const revisions = await listRevisions(db, user, artifact.id);
  assert.equal(revisions[0].provenanceState, 'full', 'the historical workflow revision keeps its provenance');
  assert.equal(revisions[1].provenanceState, 'unknown');
  assert.equal(workflow.revision.provenanceState, 'full');
});

test('incomplete identity is partial, an explicitly unknown record stays unknown', () => {
  const partial = normalizeProvenance(provenance({ installation_id: null, runtime: null }));
  assert.equal(partial.provenance.provenance_completeness, 'partial');
  const unknown = normalizeProvenance({ provenance_completeness: 'unknown' });
  assert.equal(unknown.provenance.provenance_completeness, 'unknown');
  assert.equal(provenanceState(null), 'unknown');
  assert.equal(provenanceState('{}'), 'unknown');
  const unknowns = provenanceUnknowns(partial.provenance);
  assert.ok(unknowns.includes('installation_id'));
  assert.ok(unknowns.includes('runtime.kind'));
  assert.ok(unknowns.includes('source_refs'));
});
