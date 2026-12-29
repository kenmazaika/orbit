import React from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { attentionCount, useWorkIndex } from '../work-index';

// The four primary destinations. This list is the single source used by the
// mobile dock and the desktop masthead nav, so the two cannot drift apart —
// the regression that hid the desktop nav was a second, hand-written copy that
// stopped rendering while the CSS still expected it.
export type PrimaryItem = { to: string; label: string; icon: React.ReactNode };

export const PRIMARY_ITEMS: PrimaryItem[] = [
  {
    to: '/', label: 'Feed',
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/></svg>,
  },
  {
    to: '/inbox', label: 'Inbox',
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 6.5h16v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><path d="M4 13h4l1.5 2h5L16 13h4"/></svg>,
  },
  {
    to: '/artifacts', label: 'Artifacts',
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>,
  },
  {
    to: '/work', label: 'Work',
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M5 7h14M5 12h9M5 17h11"/><circle cx="3" cy="7" r=".8"/><circle cx="3" cy="12" r=".8"/><circle cx="3" cy="17" r=".8"/></svg>,
  },
];

// Feed also owns the reading surfaces that hang off it.
export function feedActive(pathname: string) {
  return pathname === '/' || pathname.startsWith('/report') || pathname.startsWith('/notes')
    || pathname.startsWith('/archive') || pathname.startsWith('/saved');
}

/** Sessions that need a human, from the shared Work index. One count, one
 *  source: the same sessions the Work list shows, never a second store. */
export function useWorkBadge(): number {
  const { data } = useWorkIndex();
  return attentionCount(data?.work || []);
}

/** Count of sessions waiting on a person. Rendered next to "Work" in the nav;
 *  the visually hidden text keeps the link's accessible name honest. */
export function WorkBadge() {
  const count = useWorkBadge();
  if (!count) return null;
  return <span className="nav-count" data-count={count}>
    <span aria-hidden="true">{count}</span>
    <span className="visually-hidden">{count === 1 ? ' session needs your attention' : ' sessions need your attention'}</span>
  </span>;
}

/** Desktop primary navigation. `.masthead-nav` is hidden below 760px and shown
 *  above it by the existing stylesheet; the dock covers the widths below. */
export function MastheadNav({ className = '' }: { className?: string }) {
  const { pathname } = useLocation();
  return <nav className={`masthead-nav ${className}`.trim()} aria-label="Orbit">
    {PRIMARY_ITEMS.map((item) => {
      const current = item.to === '/'
        ? (feedActive(pathname) ? 'page' : undefined)
        : (pathname === item.to || pathname.startsWith(`${item.to}/`) ? 'page' : undefined);
      return (
        <Link key={item.to} to={item.to} aria-current={current}>
          {item.label}
          {item.to === '/work' && <WorkBadge />}
        </Link>
      );
    })}
  </nav>;
}

/** Files is a fifth destination that is deliberately NOT a fifth dock tab: the
 *  four bottom tabs stay Feed / Inbox / Artifacts / Work, and Files lives in the
 *  global masthead as a folder icon on every major surface. The active state is
 *  the purple accent (aria-current="page" from NavLink + the .filesnav-btn CSS). */
export function FilesNavButton({ className = '' }: { className?: string }) {
  return (
    <NavLink to="/files" className={`filesnav-btn ${className}`.trim()} aria-label="Files" title="Files">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M3.5 7.2A1.7 1.7 0 0 1 5.2 5.5h4.1l2 2.2h7.5a1.7 1.7 0 0 1 1.7 1.7v8.4a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7z" />
      </svg>
      <span className="visually-hidden">Files</span>
    </NavLink>
  );
}
