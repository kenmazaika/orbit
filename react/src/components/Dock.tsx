import React from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { PRIMARY_ITEMS, WorkBadge, feedActive } from './PrimaryNav';

export default function Dock({ className = '' }: { className?: string }) {
  const { pathname } = useLocation();
  return (
    <nav className={`dock dock-standard ${className}`.trim()} aria-label="Orbit">
      <div className="dock-in">
        {PRIMARY_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            aria-current={item.to === '/' ? (feedActive(pathname) ? 'page' : undefined) : undefined}
          >
            {item.icon}
            <span>{item.label}{item.to === '/work' && <WorkBadge />}</span>
          </NavLink>
        ))}
      </div>
    </nav>
  );
}
