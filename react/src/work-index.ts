// One shared read of the existing Work index.
//
// The nav count, the Feed return block and the Work list all answer questions
// about the same sessions. They must read the same response, or a badge can
// disagree with the list it points at. React Query already dedupes by key, so
// the source of truth is `GET /work` under the key `['work']` — no new fields,
// no parallel store.
import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export type WorkIndexRow = {
  id: string; title: string; goal?: string; state: string; attention?: boolean;
  mode?: 'guided' | 'explore'; workflow?: string | null; exploreWorkflow?: string | null;
  pendingMode?: 'guided' | 'explore' | null;
  lastActivity?: string; lastLine?: string; updatedAt?: string; createdAt?: string;
  activeActionId?: string | null; feedbackPending?: boolean;
  /** Derived server-side, never persisted: the latest turn delivered a result and
   *  nothing is asking the person a question. Delivered work, not required input. */
  awaitingReview?: boolean;
  result?: any; results?: any[];
};

export function useWorkIndex() {
  return useQuery({
    queryKey: ['work'],
    queryFn: () => api('/work') as Promise<{ work: WorkIndexRow[] }>,
    // Returning to the tab must show what changed while the person was away.
    refetchOnWindowFocus: true,
    // A light poll so a session that finishes while Feed is open appears without
    // a reload. The same query feeds the nav count, so both stay in step.
    refetchInterval: 30_000,
    staleTime: 10_000,
    retry: false,
  });
}

export const TERMINAL_WORK_STATES = ['completed', 'cancelled'];

/** One vocabulary for session states across the Feed block, the Work list and
 *  the thread. Kept here so a label can never disagree between surfaces. */
export const WORK_STATE_LABEL: Record<string, string> = {
  preparing: 'Preparing', awaiting_direction: 'Plan ready', working: 'Working', exploring: 'Exploring',
  awaiting_feedback: 'Needs your input', awaiting_authorization: 'Authorization needed',
  awaiting_manual: 'Manual step', blocked: 'Blocked', completed: 'Completed', cancelled: 'Stopped',
};

/** One label for a session, wherever it is shown. `awaiting_feedback` is the
 *  ordinary end of a turn: it means either "here is the result, read it when you
 *  can" or "I need an answer from you". The server already distinguishes them,
 *  so the delivered case must not claim a human is required. */
export function workStateLabel(w: WorkIndexRow): string {
  if (w.awaitingReview) return 'Ready for review';
  return WORK_STATE_LABEL[w.state] || w.state;
}

/** Attention means "a human is required" — the server owns it and clears it on
 *  the next real transition. Visiting a page never changes it.
 *  Counted at most once per session because the list is keyed by session id. */
export function attentionCount(rows: WorkIndexRow[]): number {
  return rows.filter((w) => w.attention === true && !TERMINAL_WORK_STATES.includes(w.state)).length;
}

export type WorkBucket = 'stalled' | 'needs' | 'review' | 'running' | 'finished';

/** Each session lands in exactly one bucket, so one session can never be shown
 *  (or counted) twice on the same surface. Priority: a failure first, then a
 *  required decision, then delivered work waiting to be read, then what is still
 *  moving, then what finished. A delivered result is not a decision: it belongs
 *  in its own bucket so the return surface does not call it "needs you". */
export function bucketOf(w: WorkIndexRow, now = Date.now()): WorkBucket | null {
  // Terminal states are settled: attention is not an action item there.
  if (w.state === 'cancelled') return null;
  if (w.state === 'completed') {
    const at = Date.parse(String(w.lastActivity || w.updatedAt || ''));
    return Number.isFinite(at) && now - at < 24 * 60 * 60 * 1000 ? 'finished' : null;
  }
  if (w.state === 'blocked') return 'stalled';
  if (w.awaitingReview) return 'review';
  if (w.attention) return 'needs';
  if (['preparing', 'working', 'exploring'].includes(w.state)) return 'running';
  return null;
}

const BUCKET_ORDER: Record<WorkBucket, number> = { stalled: 0, needs: 1, review: 2, running: 3, finished: 4 };

export const BUCKET_LABEL: Record<WorkBucket, string> = {
  stalled: 'Stalled',
  needs: 'Needs you',
  review: 'Ready for review',
  running: 'Running',
  finished: 'Finished',
};

/** The most useful line of a session for a compact row: the stored result when
 *  the session is finished, otherwise the latest turn. */
export function returnDetail(w: WorkIndexRow): string {
  const summary = typeof w.result?.summary === 'string' ? w.result.summary : '';
  const text = summary || w.lastLine || w.goal || '';
  return text.replace(/\s+/g, ' ').trim();
}

/** Artifact the finished work changed, from the stored result. Existing fields
 *  only: `artifactId` when the agent supplied one, otherwise the artifact URL
 *  the result already carries in `links` (the shape production returns). */
export function resultArtifactId(w: WorkIndexRow): string | null {
  const direct = w.result?.artifactId;
  if (typeof direct === 'string' && direct) return direct;
  const links = Array.isArray(w.result?.links) ? w.result.links : [];
  for (const link of links) {
    const url = typeof link === 'string' ? link : link?.url;
    if (typeof url !== 'string') continue;
    const hit = url.match(/\/artifacts\/([^/?#]+)/);
    if (hit) return decodeURIComponent(hit[1]);
  }
  return null;
}

export { BUCKET_ORDER };
