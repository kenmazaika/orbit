export const API = '/api/v1';

export async function api(path: string, opts: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    credentials: 'same-origin',
  });
  if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
  if (!res.ok) {
    let body: any = null;
    try { body = await res.json(); } catch {}
    throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status, body });
  }
  return res.json();
}

export type Asset = {
  id: string; filename: string; mime: string; size: number; role: string;
  state: string; provider?: string | null; include_flag?: number; instruction?: string | null;
  request_id?: string | null;
  created_at?: string;
};
export type Action = {
  id: string; article_id: string; kind?: string; workflow?: string | null; result_kind?: string;
  text?: string; status: string; reply?: string; error?: string | null; worker?: string;
  created_at?: string; claimed_at?: string | null; completed_at?: string | null;
  attempts?: number; max_attempts?: number; revision_id?: string | null; asset_id?: string | null;
  idempotency_key?: string | null; base_revision_id?: string | null;
};
export type Revision = { id: string; number: number; sha256?: string; source?: string; created_at: string };
export type ReviewFinding = { id: string; category?: string; summary?: string; explanation?: string; anchors?: any[] };
export type Review = {
  id: string; workflow?: string; targetRevisionId?: string; targetRevisionNumber?: number;
  findingCount?: number; summary?: string; findings?: ReviewFinding[]; notes?: Record<string, string>;
  overallNote?: string; createdAt?: string;
};
export type ArtifactState = {
  article: { id: string; title: string; canonical_path?: string; created_at?: string; closed_at?: string | null };
  currentRevisionId: string; currentNumber: number; revisions: Revision[];
  events: { id: string; role: string; text: string; created_at: string; request_id?: string | null }[];
  activeRequest?: Action | null; lastRequest?: Action | null;
  reviews: Review[]; workflowResultKinds: Record<string, string>;
  masthead?: Asset | null; mastheadCandidates?: Asset[]; publication?: any;
  images: Asset[];
};
export type ArtifactRow = {
  id: string; title: string; current_number?: number; updated_at?: string; closed_at?: string | null;
};
export type InboxOutcomeName = 'read' | 'work' | 'execute';
export type InboxOutcomeChoice = { outcome: InboxOutcomeName; label: string; short: string };
export type InboxExecution = {
  id: string; outcome: string; status: string; attempt: number; max_attempts: number;
  error?: string | null; result?: any; policy?: any; action_id?: string | null;
  created_at?: string; updated_at?: string; started_at?: string | null;
  completed_at?: string | null; retryable?: boolean;
};
export type InboxItem = {
  id: string; orbit_id: string; object_id?: string; type: 'message' | 'decision'; title: string; body: string;
  summary?: string; choices: any[]; actions: any[]; instruction?: string | null;
  actionable?: boolean;
  selections?: any[]; selected_instruction?: string; status: string; folder?: string; outbox?: boolean;
  created_at?: string; submitted_at?: string | null; processed_at?: string | null;
  /** Content identity of the projection as shown; feedback attaches to this hash. */
  content_hash?: string | null;
  /** Supporting context behind the card's Details disclosure. */
  details?: any;
  label?: string;
  /** The three-outcome contract, resolved server-side. */
  outcome?: InboxOutcomeName | null;
  outcomes?: InboxOutcomeChoice[];
  read_only?: boolean;
  declared_outcome?: string | null;
  execution_proposal?: { kind?: string | null; label?: string | null; description?: string | null; reversible?: boolean; external?: boolean } | null;
  execution?: InboxExecution | null;
  work_id?: string | null;
  /** Work modes and enabled workflows this item may start, read from the registry (card 10). */
  work_options?: InboxWorkOption[];
};
export type ContentNote = {
  slug: string; title: string; description?: string; category: string; pubDate: string;
  body: string; minutes: number;
};
export type ContentReport = ContentNote & { summary?: string };

// --- inbox workflow choice (card 10) ----------------------------------------
// An item's `work_options` come from the server: the Work modes plus this
// workspace's enabled workflow registry entries. The browser renders them and
// never invents one.
export type InboxWorkModeName = 'execute' | 'guided' | 'explore';
export type InboxWorkOption = {
  id: string;
  kind: 'mode' | 'workflow';
  mode: InboxWorkModeName;
  label: string;
  workflow?: 'artifact' | 'explore';
  skill?: string;
};
