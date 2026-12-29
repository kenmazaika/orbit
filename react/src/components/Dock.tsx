import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { PRIMARY_ITEMS, WorkBadge, feedActive } from './PrimaryNav';

export default function Dock({ className = '' }: { className?: string }) {
  const { pathname } = useLocation();
  return (
    <nav className={`dock dock-standard ${className}`.trim()} aria-label="Orbit">
      <div className="dock-in">
        {PRIMARY_ITEMS.map((item) => {
          // Feed owns the reading surfaces (/report*, /notes*, /archive, /saved);
          // set aria-current explicitly so the dock highlights Feed on /report.
          const current = item.to === '/'
            ? (feedActive(pathname) ? 'page' : undefined)
            : (pathname === item.to || pathname.startsWith(`${item.to}/`) ? 'page' : undefined);
          return (
            <Link key={item.to} to={item.to} aria-current={current}>
              {item.icon}
              <span>{item.label}{item.to === '/work' && <WorkBadge />}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
