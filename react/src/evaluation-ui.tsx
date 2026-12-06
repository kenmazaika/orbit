import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import './evaluation.css';

// Blind grading surface (EV-1). It renders inside Inbox as a filtered view — there
// is no Evaluation tab in the primary navigation.
//
// What this component deliberately never shows: baseline/candidate identity,
// variant, generation number, model, execution id, prior judge verdict, expected
// answer, experiment name or the stored A/B mapping. Position is all it knows.
// Every answer is persisted immediately, so leaving mid-session loses nothing.

export type EvaluationBatchSummary = {
  batch_id: string;
  start_here?: boolean;
  pending: number;
  completed: number;
  total: number;
};

type Output = { text?: string; content?: string; title?: string } | null;

const DISPLAY_LIMIT = 6000;

function outputText(output: Output, truncatedNote: (n: number) => React.ReactNode) {
  if (!output) return truncatedNote(0);
  const text = String(output.text ?? output.content ?? output.title ?? '').trim();
  if (!text) return <em className="ev-empty-output">This example has no displayable text.</em>;
  if (text.length <= DISPLAY_LIMIT) return text;
  return (
    <>
      {text.slice(0, DISPLAY_LIMIT)}
      {'\n\n'}
      {truncatedNote(text.length - DISPLAY_LIMIT)}
    </>
  );
}

const INDIVIDUAL_CHOICES = [
  { label: 'Useful', value: 'useful', className: 'primary' },
  { label: 'Not useful', value: 'not_useful' },
  { label: 'Unsure', value: 'unsure' },
  { label: 'Skip', value: 'skip', className: 'skip' },
];

const PAIRED_CHOICES = [
  { label: 'Prefer A', value: 'prefer_left', className: 'primary' },
  { label: 'Prefer B', value: 'prefer_right', className: 'primary' },
  { label: 'Equally useful', value: 'equal' },
  { label: 'Neither useful', value: 'neither' },
  { label: 'Unsure', value: 'unsure' },
  { label: 'Skip', value: 'skip', className: 'skip' },
];

function TagPicker({ tags, picked, onToggle }: {
  tags: Array<{ id: string; label: string; dimension: string; polarity: string }>;
  picked: string[];
  onToggle: (id: string) => void;
}) {
  const byDimension = tags.reduce<Record<string, typeof tags>>((acc, tag) => {
    (acc[tag.dimension] ||= []).push(tag);
    return acc;
  }, {});
  return (
    <div className="ev-tags">
      {Object.entries(byDimension).map(([dimension, list]) => (
        <div className="ev-tag-row" key={dimension}>
          <span className="ev-tag-dim">{dimension}</span>
          {list.map((tag) => (
            <label key={tag.id} className={`ev-tag${picked.includes(tag.id) ? ' on' : ''} pos-${tag.polarity}`}>
              <input type="checkbox" checked={picked.includes(tag.id)} onChange={() => onToggle(tag.id)} />
              <span>{tag.label}</span>
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}

export function EvaluationView({ batches, completed, onGraded }: {
  batches: EvaluationBatchSummary[];
  completed: number;
  onGraded: () => void;
}) {
  const qc = useQueryClient();
  const [batchId, setBatchId] = React.useState<string>(batches[0]?.batch_id || '');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);
  const [comment, setComment] = React.useState('');
  const [pickedTags, setPickedTags] = React.useState<string[]>([]);

  // A batch may disappear from the summary between loads; keep a valid selection.
  React.useEffect(() => {
    if (!batches.length) { setBatchId(''); return; }
    if (!batches.some((batch) => batch.batch_id === batchId)) setBatchId(batches[0].batch_id);
  }, [batches, batchId]);

  const pending = useQuery({
    queryKey: ['eval-pending', batchId],
    queryFn: () => api(`/evaluation/pending?batch_id=${encodeURIComponent(batchId)}&limit=10`),
    enabled: Boolean(batchId),
  });
  const tagCatalog = useQuery({
    queryKey: ['eval-tags'],
    queryFn: () => api('/evaluation/tags'),
    staleTime: 10 * 60 * 1000,
  });

  const resetDraft = () => {
    setComment('');
    setPickedTags([]);
    setError(null);
  };

  const flashSaved = () => {
    setSaved(true);
    window.setTimeout(() => setSaved(false), 4000);
  };

  const grade = async (path: string, label: string) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    try {
      await api(path, {
        method: 'POST',
        body: JSON.stringify({
          label,
          comment: comment.trim() || undefined,
          tags: pickedTags.length ? pickedTags : undefined,
        }),
      });
      resetDraft();
      flashSaved();
      await qc.invalidateQueries({ queryKey: ['eval-pending', batchId] });
      onGraded();
    } catch (e: any) {
      setError(e?.message === 'human_only'
        ? 'Grading needs a signed-in human session.'
        : e?.message === 'already_labeled'
          ? 'That example was already graded in another tab. Loading the next one.'
          : 'Could not save that answer. Nothing was recorded — try again.');
      if (e?.message === 'already_labeled') {
        await qc.invalidateQueries({ queryKey: ['eval-pending', batchId] });
        onGraded();
      }
    } finally {
      setBusy(null);
    }
  };

  const items = pending.data?.items || [];
  const pairs = pending.data?.pairs || [];
  const totalPending = items.length + pairs.length;
  const selected = batches.find((batch) => batch.batch_id === batchId);
  // The server declares the head of the queue (`start_here`); fall back to the first
  // batch only for an older payload that predates the flag.
  const head = batches.find((batch) => batch.start_here) || batches[0];
  const target = items[0] || pairs[0];

  const truncatedNote = (omitted: number) => (
    <span className="ev-truncated">
      {omitted > 0
        ? `[${omitted.toLocaleString()} more characters preserved but not shown]`
        : '[No text available]'}
    </span>
  );

  const draftControls = (
    <details className="ev-detail">
      <summary>Add a note or tags (optional)</summary>
      <textarea
        className="ev-comment"
        rows={3}
        value={comment}
        placeholder="Anything worth remembering about this judgment"
        onChange={(e) => setComment(e.target.value)}
      />
      {tagCatalog.data?.tags?.length ? (
        <TagPicker
          tags={tagCatalog.data.tags}
          picked={pickedTags}
          onToggle={(id) => setPickedTags((current) => (
            current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
          ))}
        />
      ) : null}
    </details>
  );

  return (
    <section className="ev-wrap" aria-label="Evaluation">
      <header className="ev-head">
        <div>
          <h2>Evaluation</h2>
          <p className="ev-sub">
            Judge examples on their own merits. Answers save as you go — you can stop and come back.
            {' '}
            <span className="ev-progress">
              {selected ? `${selected.pending} pending · ${selected.completed} completed` : `${completed} completed`}
            </span>
          </p>
        </div>
        <div className="ev-head-actions">
          {head && head.pending > 0 ? (
            head.batch_id === batchId ? (
              <span className="ev-start">Start here · {head.pending} pending</span>
            ) : (
              <button
                type="button"
                className="ev-start ev-start-go"
                onClick={() => { setBatchId(head.batch_id); resetDraft(); }}
              >
                {`Start here · ${head.pending} pending`}
              </button>
            )
          ) : null}
          {batches.length > 1 ? (
            <label className="ev-batch">
              <span>Set</span>
              <select value={batchId} onChange={(e) => { setBatchId(e.target.value); resetDraft(); }}>
                {batches.map((batch, index) => (
                  <option key={batch.batch_id} value={batch.batch_id}>
                    {`Set ${index + 1} · ${batch.pending} pending${batch.start_here && batch.pending > 0 ? ' · Start here' : ''}`}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      </header>

      {saved ? <p className="ev-saved" role="status">Saved.</p> : null}
      {error ? <p className="ev-error">{error}</p> : null}

      {pending.isLoading ? <p className="ev-empty">Loading…</p> : null}
      {pending.error ? <p className="ev-empty">Could not load evaluation examples.</p> : null}

      {!pending.isLoading && !pending.error && !target ? (
        <p className="ev-empty">
          {selected && selected.total === 0
            ? 'Nothing has been imported into this evaluation set yet.'
            : 'Nothing pending. Every example in this set has been judged.'}
        </p>
      ) : null}

      {items[0] ? (
        <article className="ev-card" key={items[0].item_id}>
          <p className="ev-meta">Individual example</p>
          <pre className="ev-output">{outputText(items[0].output, truncatedNote)}</pre>
          {draftControls}
          <div className="ev-choices">
            {INDIVIDUAL_CHOICES.map((choice) => (
              <button
                key={choice.value}
                type="button"
                className={`ev-btn${choice.className ? ` ${choice.className}` : ''}`}
                disabled={Boolean(busy)}
                onClick={() => grade(`/evaluation/items/${encodeURIComponent(items[0].item_id)}/labels`, choice.value)}
              >
                {busy === choice.value ? 'Saving…' : choice.label}
              </button>
            ))}
          </div>
        </article>
      ) : null}

      {!items[0] && pairs[0] ? (
        <article className="ev-card" key={pairs[0].pair_id}>
          <p className="ev-meta">Paired comparison</p>
          <div className="ev-pair">
            <div className="ev-side">
              <h3>A</h3>
              <pre className="ev-output">{outputText(pairs[0].left?.output, truncatedNote)}</pre>
            </div>
            <div className="ev-side">
              <h3>B</h3>
              <pre className="ev-output">{outputText(pairs[0].right?.output, truncatedNote)}</pre>
            </div>
          </div>
          {draftControls}
          <div className="ev-choices">
            {PAIRED_CHOICES.map((choice) => (
              <button
                key={choice.value}
                type="button"
                className={`ev-btn${choice.className ? ` ${choice.className}` : ''}`}
                disabled={Boolean(busy)}
                onClick={() => grade(`/evaluation/pairs/${encodeURIComponent(pairs[0].pair_id)}/labels`, choice.value)}
              >
                {busy === choice.value ? 'Saving…' : choice.label}
              </button>
            ))}
          </div>
        </article>
      ) : null}

      {target ? (
        <p className="ev-remaining">
          {totalPending > 1 ? `${totalPending - 1} more waiting after this one.` : 'Last one in this page.'}
        </p>
      ) : null}
    </section>
  );
}
