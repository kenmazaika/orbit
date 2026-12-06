// Versioned provenance (PV-1 `orbit.provenance/v1`).
//
// Provenance answers "which workflow, installation, execution and skill produced
// this exact content, from which sources" without uploading private context. It is
// attached to a revision (authoritative) and denormalized onto the object (current
// revision only).
//
// Non-negotiable rules enforced here:
//   - unknown is explicit `null`; nothing is guessed or filled in later;
//   - a provenance record is immutable once written;
//   - local replay context is referenced by an opaque `local:` id + hash, never by
//     a filesystem path, conversation text, agent memory or credential;
//   - unknown fields produce `provenance_completeness`, never a plausible default.

import { first, run, type Db } from './repo.ts';
import { nowIso, json } from './types.ts';
import { classify } from './dataset.ts';

export const PROVENANCE_SCHEMA = 'orbit.provenance/v1';
export const COMPLETENESS = Object.freeze(['full', 'partial', 'unknown']);
export const RUNTIME_KINDS = Object.freeze(['openclaw', 'hermes', 'other']);
export const SOURCE_REF_KINDS = Object.freeze(['object', 'revision', 'dispatch', 'inbox', 'execution', 'url', 'local']);

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const LOCAL_REF_RE = /^local:[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const WORKFLOW_DEF_RE = /^wfdef_[a-z0-9._-]{1,120}$/;
const INSTALLATION_RE = /^wfinst_[0-9a-f]{32}$/;
const EXECUTION_RE = /^wfexec_[0-9a-fA-F-]{8,64}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const TOP_KEYS = Object.freeze([
  'schema', 'workflow_definition_id', 'installation_id', 'execution_id', 'skill_version',
  'skill_content_hash', 'runtime', 'generated_at', 'origin_object_id', 'origin_revision_id',
  'source_refs', 'local_context', 'experiment_id', 'variant_id', 'dataset_classification',
  'provenance_completeness',
]);
const RUNTIME_KEYS = Object.freeze(['kind', 'adapter_version', 'model', 'provider']);
const CONTEXT_KEYS = Object.freeze(['ref', 'hash', 'bytes', 'redacted']);
const SOURCE_KEYS = Object.freeze(['kind', 'ref', 'hash']);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(value, allowed) {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

/** A value must not be usable as a path, a URL, or free-form conversation text. */
export function isSafeRef(value) {
  if (typeof value !== 'string') return false;
  if (!value || value.length > 500) return false;
  if (/[\s\r\n\t]/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('~') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  if (value.includes('://')) return false;
  return true;
}

export function isLocalRef(value) {
  return typeof value === 'string' && LOCAL_REF_RE.test(value);
}

/** An identifier must not be usable as a relative path either. */
export function isSafeId(value) {
  return isSafeRef(value) && !value.includes('/');
}

function nullable(value, field, validate) {
  if (value === null || value === undefined) return { value: null };
  if (!validate(value)) return { error: 'invalid_provenance_field' as const, field };
  return { value };
}

function httpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function computeCompleteness(record: any, classification: any) {
  const anyIdentity = Boolean(
    record.workflow_definition_id || record.installation_id || record.execution_id
    || record.generated_at || record.runtime || (record.source_refs && record.source_refs.length)
    || record.local_context,
  );
  if (!anyIdentity) return 'unknown';
  const full = record.workflow_definition_id
    && record.installation_id
    && record.execution_id
    && record.runtime
    && record.runtime.kind
    && record.generated_at
    && Array.isArray(record.source_refs)
    && classification.origin !== 'unknown';
  return full ? 'full' : 'partial';
}

/**
 * Validate and normalize an untrusted provenance payload.
 * Returns `{ provenance }` or `{ error, field? }`.
 */
export function normalizeProvenance(input: any) {
  if (!isObject(input)) return { error: 'invalid_provenance' as const };
  const extra = unknownKeys(input, TOP_KEYS);
  if (extra.length) return { error: 'unexpected_provenance_field' as const, field: extra[0] };
  if (input.schema !== undefined && input.schema !== PROVENANCE_SCHEMA) {
    return { error: 'unsupported_provenance_schema' as const, field: 'schema' };
  }

  const record: any = {
    schema: PROVENANCE_SCHEMA,
    workflow_definition_id: null,
    installation_id: null,
    execution_id: null,
    skill_version: null,
    skill_content_hash: null,
    runtime: null,
    generated_at: null,
    origin_object_id: null,
    origin_revision_id: null,
    source_refs: null,
    local_context: null,
    experiment_id: null,
    variant_id: null,
  };

  const identityRules: Array<[string, (v: any) => boolean]> = [
    ['workflow_definition_id', (v) => typeof v === 'string' && WORKFLOW_DEF_RE.test(v)],
    ['installation_id', (v) => typeof v === 'string' && INSTALLATION_RE.test(v)],
    ['execution_id', (v) => typeof v === 'string' && EXECUTION_RE.test(v)],
    ['skill_version', (v) => typeof v === 'string' && VERSION_RE.test(v)],
    ['skill_content_hash', (v) => typeof v === 'string' && SHA256_RE.test(v)],
    ['origin_object_id', isSafeId],
    ['origin_revision_id', isSafeId],
    ['experiment_id', isSafeId],
    ['variant_id', isSafeId],
  ];
  for (const [field, validate] of identityRules) {
    const result = nullable(input[field], field, validate);
    if ('error' in result) return result;
    record[field] = result.value;
  }

  if (input.generated_at !== null && input.generated_at !== undefined) {
    if (typeof input.generated_at !== 'string' || Number.isNaN(Date.parse(input.generated_at))) {
      return { error: 'invalid_provenance_field' as const, field: 'generated_at' };
    }
    record.generated_at = input.generated_at;
  }

  if (input.runtime !== null && input.runtime !== undefined) {
    if (!isObject(input.runtime)) return { error: 'invalid_provenance_field' as const, field: 'runtime' };
    const runtimeExtra = unknownKeys(input.runtime, RUNTIME_KEYS);
    if (runtimeExtra.length) return { error: 'unexpected_provenance_field' as const, field: `runtime.${runtimeExtra[0]}` };
    if (!RUNTIME_KINDS.includes(input.runtime.kind)) {
      return { error: 'invalid_provenance_field' as const, field: 'runtime.kind' };
    }
    const clean: any = { kind: input.runtime.kind };
    for (const field of ['adapter_version', 'model', 'provider']) {
      const value = input.runtime[field];
      if (value === null || value === undefined) clean[field] = null;
      else if (typeof value === 'string' && value.length <= 200 && !/[\r\n]/.test(value)) clean[field] = value;
      else return { error: 'invalid_provenance_field' as const, field: `runtime.${field}` };
    }
    record.runtime = clean;
  }

  if (input.source_refs !== null && input.source_refs !== undefined) {
    if (!Array.isArray(input.source_refs) || input.source_refs.length > 100) {
      return { error: 'invalid_provenance_field' as const, field: 'source_refs' };
    }
    const refs: any[] = [];
    for (let index = 0; index < input.source_refs.length; index += 1) {
      const ref = input.source_refs[index];
      if (!isObject(ref)) return { error: 'invalid_provenance_field' as const, field: `source_refs[${index}]` };
      const refExtra = unknownKeys(ref, SOURCE_KEYS);
      if (refExtra.length) return { error: 'unexpected_provenance_field' as const, field: `source_refs[${index}].${refExtra[0]}` };
      if (!SOURCE_REF_KINDS.includes(ref.kind)) {
        return { error: 'invalid_provenance_field' as const, field: `source_refs[${index}].kind` };
      }
      const hash = ref.hash === null || ref.hash === undefined ? null : ref.hash;
      if (hash !== null && !(typeof hash === 'string' && SHA256_RE.test(hash))) {
        return { error: 'invalid_provenance_field' as const, field: `source_refs[${index}].hash` };
      }
      let value = null;
      if (ref.kind === 'url') {
        if (!httpUrl(ref.ref)) return { error: 'invalid_provenance_field' as const, field: `source_refs[${index}].ref` };
        value = String(ref.ref);
      } else if (ref.kind === 'local') {
        if (!isLocalRef(ref.ref)) return { error: 'local_ref_must_be_opaque' as const, field: `source_refs[${index}].ref` };
        value = ref.ref;
      } else {
        if (!isSafeId(ref.ref)) return { error: 'invalid_provenance_field' as const, field: `source_refs[${index}].ref` };
        value = ref.ref;
      }
      if (ref.kind !== 'url' && ref.kind !== 'local' && hash === null) {
        // Server-resolvable refs may omit a hash only if the caller genuinely does
        // not have one; the export reports the unknown rather than fabricating it.
      }
      refs.push({ kind: ref.kind, ref: value, hash });
    }
    record.source_refs = refs;
  }

  if (input.local_context !== null && input.local_context !== undefined) {
    const context = input.local_context;
    if (!isObject(context)) return { error: 'invalid_provenance_field' as const, field: 'local_context' };
    const contextExtra = unknownKeys(context, CONTEXT_KEYS);
    // Conversation text, memory dumps and paths are rejected rather than truncated.
    if (contextExtra.length) return { error: 'unexpected_provenance_field' as const, field: `local_context.${contextExtra[0]}` };
    if (!isLocalRef(context.ref)) return { error: 'local_ref_must_be_opaque' as const, field: 'local_context.ref' };
    if (typeof context.hash !== 'string' || !SHA256_RE.test(context.hash)) {
      return { error: 'invalid_provenance_field' as const, field: 'local_context.hash' };
    }
    if (!Number.isInteger(context.bytes) || context.bytes < 0) {
      return { error: 'invalid_provenance_field' as const, field: 'local_context.bytes' };
    }
    if (context.redacted !== true) return { error: 'local_context_must_be_redacted' as const, field: 'local_context.redacted' };
    record.local_context = { ref: context.ref, hash: context.hash, bytes: context.bytes, redacted: true };
  }

  const provisional = classify(input.dataset_classification, { provenanceCompleteness: 'partial' });
  let completeness;
  if (input.provenance_completeness !== undefined && input.provenance_completeness !== null) {
    if (!COMPLETENESS.includes(input.provenance_completeness)) {
      return { error: 'invalid_provenance_field' as const, field: 'provenance_completeness' };
    }
    completeness = input.provenance_completeness;
  } else {
    completeness = computeCompleteness(record, provisional);
  }
  record.dataset_classification = classify(input.dataset_classification, { provenanceCompleteness: completeness });
  record.provenance_completeness = completeness;
  return { provenance: record };
}

/** Read-side state: absent or unparseable provenance is `unknown`, never inferred. */
export function provenanceState(value: any) {
  const record = typeof value === 'string' ? json(value, null) : value;
  if (!isObject(record)) return 'unknown';
  return COMPLETENESS.includes(record.provenance_completeness) ? record.provenance_completeness : 'unknown';
}

/** Explicitly list every field whose truthful value is unknown. */
export function provenanceUnknowns(value: any) {
  const record = typeof value === 'string' ? json(value, null) : value;
  if (!isObject(record)) return ['provenance'];
  const unknowns: string[] = [];
  for (const field of [
    'workflow_definition_id', 'installation_id', 'execution_id', 'skill_version',
    'skill_content_hash', 'generated_at', 'origin_object_id', 'origin_revision_id',
    'experiment_id', 'variant_id',
  ]) {
    if (record[field] === null || record[field] === undefined) unknowns.push(field);
  }
  for (const field of ['adapter_version', 'model', 'provider']) {
    if (!record.runtime || record.runtime[field] === null || record.runtime[field] === undefined) {
      unknowns.push(`runtime.${field}`);
    }
  }
  if (!record.runtime || !record.runtime.kind) unknowns.push('runtime.kind');
  if (!Array.isArray(record.source_refs) || record.source_refs.length === 0) unknowns.push('source_refs');
  if (!record.local_context) unknowns.push('local_context');
  if (!record.dataset_classification || !record.dataset_classification.group_id) {
    unknowns.push('dataset_classification.group_id');
  }
  return unknowns;
}

/**
 * Write provenance to an existing revision. Revision provenance is authoritative.
 * The object copy is refreshed only when this revision is current, and always
 * mirrors the revision: a revision without provenance leaves the object copy NULL.
 */
export async function recordRevisionProvenance(db: Db, principal: { workspaceId: string }, input: {
  objectId?: string | null; revisionId: string; provenance: any;
}) {
  const normalized = normalizeProvenance(input.provenance);
  if ('error' in normalized) return normalized;
  const row: any = await first(db,
    `SELECT r.id, r.object_id, r.number, r.provenance_json, o.current_revision_id
       FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id
      WHERE r.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL`,
    input.revisionId, principal.workspaceId);
  if (!row) return { error: 'unknown_revision' as const };
  if (input.objectId && input.objectId !== row.object_id) return { error: 'target_mismatch' as const };

  if (row.provenance_json) {
    const existing = json(row.provenance_json, null);
    if (JSON.stringify(existing) === JSON.stringify(normalized.provenance)) {
      return { provenance: existing, duplicate: true };
    }
    return { error: 'provenance_immutable' as const };
  }

  const payload = JSON.stringify(normalized.provenance);
  await run(db, 'UPDATE obj_revisions SET provenance_json = ? WHERE id = ? AND object_id = ?',
    payload, row.id, row.object_id);
  if (row.current_revision_id === row.id) {
    await run(db, 'UPDATE obj_objects SET provenance_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      payload, nowIso(), row.object_id, principal.workspaceId);
  }
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'provenance.recorded', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    `provenance_${row.id}`, principal.workspaceId, row.object_id,
    (principal as any).id || 'system',
    JSON.stringify({
      revision_id: row.id,
      workflow_definition_id: normalized.provenance.workflow_definition_id,
      execution_id: normalized.provenance.execution_id,
      completeness: normalized.provenance.provenance_completeness,
    }), nowIso());
  return { provenance: normalized.provenance, duplicate: false };
}
