// One shared read of the existing Work index.
//
// The nav count and the Work list answer questions about the same sessions.
// They must read the same response, or a badge can disagree with the list it
// points at. React Query already dedupes by key, so the source of truth is
// `GET /work` under the key `['work']` — no new fields, no parallel store.
//
// Feed deliberately does not read this index: a Work session is not a Feed
// item. Only intentionally published dispatches appear there.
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
    // A light poll so a session that finishes while the Work tab is open appears
    // without a reload. The same query feeds the nav count, so both stay in step.
    refetchInterval: 30_000,
    staleTime: 10_000,
    retry: false,
  });
}

export const TERMINAL_WORK_STATES = ['completed', 'cancelled'];

/** One vocabulary for session states across the Work list and the thread. Kept
 *  here so a label can never disagree between surfaces. */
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
