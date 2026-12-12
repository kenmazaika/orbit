import React from 'react';

/** Formatting helpers shared by the workflow pages. Every value comes from the
 *  API response; nothing here computes a schedule or a next-run time. */

/** A restrained mark for a workflow row or detail header. Decoration only: the
 *  definition's name and copy carry the meaning, so no per-workflow metadata is
 *  duplicated in the client. */
export function WorkflowMark({ className = '' }: { className?: string }) {
  return <span className={`wf-mark ${className}`.trim()} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <ellipse cx="12" cy="12" rx="9.2" ry="4.1" transform="rotate(-18 12 12)" />
      <circle cx="12" cy="12" r="2.4" />
    </svg>
  </span>;
}

export function fmtWhen(iso?: string | null): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (!Number.isFinite(t.valueOf())) return '';
  return t.toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

export function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (!Number.isFinite(t.valueOf())) return '';
  return t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function ago(iso?: string | null): string {
  if (!iso) return '';
  const t = new Date(iso).valueOf();
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function StatusChip({ status, label }: { status: string; label?: string }) {
  const text = label || ({ active: 'Active', paused: 'Paused', pending: 'Setting up', diverged: 'Needs attention', failed: 'Needs attention', removed: 'Removed' } as Record<string, string>)[status] || status;
  return <span className={`wf-chip ${status}`}>{text}</span>;
}

export function scheduleLine(schedule: any): string {
  if (!schedule?.label) return '';
  return `${schedule.label} · ${schedule.timezone}`;
}

/** 24-hour storage time to the editorial 12-hour form used in summaries. */
export function displayTime(value?: string): string {
  const m = String(value || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return value || '';
  const h = Number(m[1]);
  const suffix = h < 12 ? 'AM' : 'PM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${m[2]} ${suffix}`;
}

export function lastRunLine(inst: any): string {
  if (!inst?.lastRunAt) return 'No runs yet.';
  const when = fmtWhen(inst.lastRunAt);
  if (inst.lastStatus === 'error') return `Last run failed · ${when}`;
  if (inst.lastResult === 'published') return `Last run published · ${when}`;
  if (inst.lastResult === 'abstained') return `Last run found nothing worth sending · ${when}`;
  if (inst.lastDelivery === 'failed') return `Last run produced output, delivery failed · ${when}`;
  if (inst.lastStatus === 'ok') return `Last run completed · ${when}`;
  return `Last run · ${when}`;
}

export function destinationLabel(d?: string): string {
  return d === 'inbox' ? 'Inbox → Work' : 'Feed';
}

/** A stable, human-readable timezone list for the setup form. `Intl` supplies
 *  the full IANA set in modern browsers; the fallback is deliberately short. */
export function timezoneOptions(current?: string): string[] {
  let zones: string[] = [];
  try {
    const anyIntl = Intl as any;
    if (typeof anyIntl.supportedValuesOf === 'function') zones = anyIntl.supportedValuesOf('timeZone');
  } catch { /* fall through */ }
  if (!zones.length) {
    zones = ['UTC', 'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York',
      'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney'];
  }
  if (current && !zones.includes(current)) zones = [current, ...zones];
  return zones;
}

export function browserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export function useCopy(): [boolean, (text: string) => Promise<void>] {
  const [copied, setCopied] = React.useState(false);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard unavailable */ }
  };
  return [copied, copy];
}
