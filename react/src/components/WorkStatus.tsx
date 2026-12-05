import React from 'react';
import { Link } from 'react-router-dom';
import { plainSummary } from '../lib';
import {
  BUCKET_LABEL, BUCKET_ORDER,
  bucketOf, resultArtifactId, returnDetail, useWorkIndex, workStateLabel,
  type WorkBucket, type WorkIndexRow,
} from '../work-index';

// The return question, answered from state the Work list already owns:
// what finished, what needs me, what is running, what failed, and where an
// artifact changed. No new fields, no notification centre, no per-completion
// Inbox item. Each session appears at most once, in exactly one bucket.

const ORDER = BUCKET_ORDER;

function relative(iso?: string): string {
  const at = Date.parse(String(iso || ''));
  if (!Number.isFinite(at)) return '';
  const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function rowDetail(w: WorkIndexRow, bucket: WorkBucket): string {
  const detail = returnDetail(w);
  if (!detail || detail.toLowerCase() === String(w.title || '').toLowerCase()) return '';
  if (bucket === 'needs') return '';
  return plainSummary(detail, 150);
}

function chipLabel(w: WorkIndexRow, bucket: WorkBucket): string {
  // A waiting-on-a-person row says what is actually being waited on; a delivered
  // result says "Ready to review" rather than borrowing "Needs your input".
  if (bucket === 'needs' || bucket === 'review') return workStateLabel(w);
  return BUCKET_LABEL[bucket];
}

export default function WorkStatus() {
  const { data, isError } = useWorkIndex();
  if (isError) return null;
  const rows = (data?.work || [])
    .map((w) => ({ w, bucket: bucketOf(w) }))
    .filter((r): r is { w: WorkIndexRow; bucket: WorkBucket } => r.bucket !== null)
    .sort((a, b) => ORDER[a.bucket] - ORDER[b.bucket]
      || Date.parse(String(b.w.lastActivity || b.w.updatedAt || '')) - Date.parse(String(a.w.lastActivity || a.w.updatedAt || '')));
  if (!rows.length) return null;

  const shown = rows.slice(0, 4);
  const more = rows.length - shown.length;
  const counts: Record<WorkBucket, number> = { stalled: 0, needs: 0, review: 0, running: 0, finished: 0 };
  for (const r of rows) counts[r.bucket] += 1;
  const needYou = counts.stalled + counts.needs;
  const summary = [
    needYou ? `${needYou} need you` : '',
    counts.review ? `${counts.review} ready for review` : '',
    counts.running ? `${counts.running} running` : '',
    counts.finished ? `${counts.finished} finished` : '',
  ].filter(Boolean).join(' · ');

  return <section className="fd-work" aria-label="Work status">
    <div className="fd-work-head">
      <h2>Work</h2>
      <Link to="/work">View all</Link>
    </div>
    {summary && <p className="fd-work-counts">{summary}</p>}
    <ul className="fd-work-list">
      {shown.map(({ w, bucket }) => {
        const artifact = resultArtifactId(w);
        const detail = rowDetail(w, bucket);
        return <li className={`fd-work-row ${bucket}`} key={w.id}>
          <Link className="fd-work-main" to={`/work/${w.id}`}>
            <span className="fd-work-state">{chipLabel(w, bucket)}</span>
            <span className="fd-work-title">{w.title}</span>
            {detail && <span className="fd-work-detail">{detail}</span>}
          </Link>
          <span className="fd-work-time">{relative(w.lastActivity || w.updatedAt)}</span>
          {artifact && <Link className="fd-work-art" to={`/artifacts/${artifact}`}>Artifact</Link>}
        </li>;
      })}
    </ul>
    {more > 0 && <Link className="fd-work-more" to="/work">{more} more in Work</Link>}
  </section>;
}
