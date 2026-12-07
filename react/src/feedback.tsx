import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import {
  EMPTY_STATE, REASONS, VERDICTS, buildRatingBody, liveRatings, sameJudgement, targetKey,
} from './feedback-model.js';
import './feedback.css';

// One-tap feedback on the exact revision a card is showing. Reading is one request for
// the whole page; writing is one POST per reaction. Nothing here opens a dialog: a
// reaction lands immediately, and reasons/notes are an optional expansion for people
// who want to say why.
//
// Two densities render from the same state machine and the same POST bodies:
//
//   * `full` — the deliberate control on a dispatch's own page, where a reader has
//     finished the piece and grading is the point of the moment.
//   * `quiet` — the ordinary reading surfaces (Feed list, Inbox). Small muted icons
//     with no bordered pills, so reading does not feel like grading; the reasons and
//     note stay one tap away rather than permanently on screen. Nothing is hover-only
//     and nothing is hidden behind an extra screen.

type Target = {
  objectId?: string | null;
  revisionId?: string | null;
  contentHash?: string | null;
};

type Variant = 'full' | 'quiet';

// Deliberately tiny: the mark is a footnote to the writing, not a button block.
function Thumb({ down = false }: { down?: boolean }) {
  return (
    <svg
      className="fb-qicon"
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={down ? { transform: 'rotate(180deg)' } : undefined}
    >
      <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3z" />
      <path d="M7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
    </svg>
  );
}

const QUERY_KEY = ['feedback-ratings'];
const CATALOG = '/feedback/ratings?limit=500&order=desc';

function useRatingIndex() {
  const q = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api(CATALOG),
    staleTime: 30_000,
    retry: false,
  });
  return React.useMemo(() => liveRatings(q.data?.ratings || []), [q.data]);
}

function newKey() {
  const c: any = typeof crypto !== 'undefined' ? crypto : null;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function FeedbackControl({ target, className = '', label = 'Feedback on this item', variant = 'full' }: {
  target: Target | null;
  className?: string;
  label?: string;
  variant?: Variant;
}) {
  const qc = useQueryClient();
  const index = useRatingIndex();
  const key = targetKey(target);
  const stored = key ? (index.get(key) || EMPTY_STATE) : EMPTY_STATE;

  // Shown between the POST and the refetch, so a tap feels instant without inventing
  // a rating id. Cleared once the server's record is in the cache.
  const [pending, setPending] = React.useState<any>(null);
  const state = pending || stored;

  const [open, setOpen] = React.useState(false);
  const [reasons, setReasons] = React.useState<string[]>(stored.reasons);
  const [comment, setComment] = React.useState(stored.comment);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const timer = React.useRef<any>(null);

  React.useEffect(() => {
    if (!open) { setReasons(stored.reasons); setComment(stored.comment); }
  }, [stored.reasons.join(','), stored.comment, stored.id, open]);

  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  if (!target || !key) return null;

  const flash = (text: string) => {
    setNotice(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(''), 2600);
  };

  async function send(body: any, optimistic: any) {
    if (!body) return;
    setBusy(true); setError('');
    setPending({ ...(optimistic || {}), id: optimistic?.id || 'pending' });
    try {
      await api('/feedback/ratings', { method: 'POST', body: JSON.stringify(body) });
      await qc.invalidateQueries({ queryKey: QUERY_KEY });
      flash(body.withdrawn ? 'Feedback removed' : 'Feedback saved');
      setPending(null);
      setOpen(false);
    } catch (e: any) {
      setPending(null);
      setError(e?.status === 401 || e?.status === 403
        ? 'Sign in to keep feedback.'
        : 'Couldn’t save. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const react = (verdict: 'useful' | 'not_useful') => {
    if (busy) return;
    const live = stored.id && !stored.withdrawn ? stored : null;
    if (live && live.verdict === verdict) {
      // Second tap on the current reaction withdraws it. Nothing else to confirm:
      // the record keeps the history, so undoing is safe.
      send(
        buildRatingBody({ target, previousId: live.id, withdrawn: true, idempotencyKey: newKey() }),
        { ...EMPTY_STATE, withdrawn: true },
      );
      return;
    }
    const body = buildRatingBody({
      target,
      verdict,
      reasons: live && live.verdict === verdict ? live.reasons : [],
      comment: live ? live.comment : '',
      previousId: live ? live.id : null,
      idempotencyKey: newKey(),
    });
    send(body, { verdict, reasons: live && live.verdict === verdict ? live.reasons : [], comment: live?.comment || '', withdrawn: false });
  };

  const toggleReason = (id: string) => {
    setReasons((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const openDetail = () => {
    const live = stored.id && !stored.withdrawn ? stored : null;
    setReasons(live ? live.reasons : []);
    setComment(live ? live.comment : '');
    setError('');
    setOpen((v) => !v);
  };

  const saveDetail = () => {
    if (busy) return;
    const live = stored.id && !stored.withdrawn ? stored : null;
    if (sameJudgement(live, { verdict: state.verdict, reasons, comment })) { setOpen(false); return; }
    const body = buildRatingBody({
      target,
      verdict: state.verdict,
      reasons,
      comment,
      previousId: live ? live.id : null,
      idempotencyKey: newKey(),
    });
    if (!body) { setError('Add a reason or a note first.'); return; }
    send(body, { verdict: state.verdict, reasons, comment: String(comment).trim(), withdrawn: false });
  };

  const active = Boolean(state.id && !state.withdrawn);
  const verdict = active ? state.verdict : null;
  const hasDetail = active && (state.reasons.length > 0 || Boolean(state.comment));
  const choices = verdict ? REASONS[verdict] : [];

  // Optional reasons + note. Same markup for both densities: it only ever appears
  // after the reader asks for it, and it never blocks the one-tap reaction.
  const detail = open ? (
    <div className="fb-detail">
      {choices.length ? (
        <div className="fb-reasons" role="group" aria-label="Optional reasons">
          {choices.map((r) => {
            const on = reasons.includes(r.id);
            return (
              <button
                key={r.id}
                type="button"
                className={`fb-reason${on ? ' is-on' : ''}`}
                aria-pressed={on}
                disabled={busy}
                onClick={() => toggleReason(r.id)}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      ) : (
        <p className="fb-hint">Pick Useful or Not useful to add a reason.</p>
      )}
      <label className="fb-note-label" htmlFor={`fb-note-${key}`}>Add a note (optional)</label>
      <textarea
        id={`fb-note-${key}`}
        className="fb-note"
        rows={2}
        maxLength={4000}
        value={comment}
        disabled={busy}
        placeholder="Anything the reaction doesn’t cover"
        onChange={(e) => setComment(e.target.value)}
      />
      <div className="fb-detail-actions">
        <button type="button" className="fb-save" disabled={busy} onClick={saveDetail}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" className="fb-cancel" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  ) : null;

  if (variant === 'quiet') {
    // Ordinary reading: two muted marks, no pill borders, and the reasons/note one
    // tap away. The row stays in normal flow at every width — never hover-only.
    return (
      <div
        className={`fb fb--quiet ${className}`.trim()}
        role="group"
        aria-label={label}
        data-feedback={active ? verdict : 'none'}
      >
        <div className="fb-q-row">
          {VERDICTS.map((v) => {
            const on = verdict === v.verdict;
            return (
              <button
                key={v.id}
                type="button"
                className={`fb-q-btn${on ? ' is-on' : ''}`}
                aria-pressed={on}
                aria-label={on ? `${v.label} — tap again to withdraw` : v.label}
                disabled={busy}
                onClick={() => react(v.verdict as 'useful' | 'not_useful')}
              >
                <Thumb down={v.verdict === 'not_useful'} />
                <span className="fb-q-label">{v.label}</span>
              </button>
            );
          })}
          <button
            type="button"
            className={`fb-q-more${open ? ' is-open' : ''}${hasDetail ? ' has-detail' : ''}`}
            aria-expanded={open}
            aria-label={open ? 'Hide reasons and note' : 'Add a reason or note'}
            onClick={openDetail}
          >
            {open ? 'Close' : hasDetail ? 'Detail' : 'Add detail'}
          </button>
          <span className="fb-status" role="status" aria-live="polite">{notice}</span>
        </div>
        {error ? <p className="fb-err">{error}</p> : null}
        {detail}
      </div>
    );
  }

  return (
    <div className={`fb ${className}`.trim()} role="group" aria-label={label}>
      <div className="fb-row">
        {VERDICTS.map((v) => {
          const on = verdict === v.verdict;
          return (
            <button
              key={v.id}
              type="button"
              className={`fb-chip${on ? ' is-on' : ''}`}
              aria-pressed={on}
              aria-label={on ? `${v.label} — tap again to withdraw` : v.label}
              disabled={busy}
              onClick={() => react(v.verdict as 'useful' | 'not_useful')}
            >
              {on ? <span className="fb-tick" aria-hidden="true">✓</span> : null}
              {v.label}
            </button>
          );
        })}
        <button
          type="button"
          className={`fb-more${hasDetail ? ' has-detail' : ''}`}
          aria-expanded={open}
          onClick={openDetail}
        >
          {open ? 'Hide detail' : hasDetail ? 'Detail' : 'Add detail'}
        </button>
        <span className="fb-status" role="status" aria-live="polite">{notice}</span>
      </div>
      {error ? <p className="fb-err">{error}</p> : null}
      {detail}
    </div>
  );
}
