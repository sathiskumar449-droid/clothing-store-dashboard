import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { navItems } from './navItems';

export default function NavList({ expanded = false, onItemClick }) {
  const [bounceMap, setBounceMap] = useState({});

  const handleClick = (to) => {
    setBounceMap((prev) => ({ ...prev, [to]: (prev[to] || 0) + 1 }));
    onItemClick?.();
  };

  return (
    <nav className="flex-1 py-2 space-y-1.5 overflow-y-auto px-2">
      {navItems.map(({ to, icon: Icon, label }) => (
        <NavLink
          key={to}
          to={to}
          onClick={() => handleClick(to)}
          title={label}
          className={({ isActive }) =>
            expanded
              ? `flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 group ${
                  isActive
                    ? 'bg-[#00a884] text-white shadow-sm'
                    : 'text-slate-600 hover:bg-emerald-50 hover:text-[#008069]'
                }`
              : `flex flex-col items-center justify-center py-2 px-1 rounded-xl transition-all duration-200 group ${
                  isActive
                    ? 'bg-[#00a884] text-white shadow-sm'
                    : 'text-slate-600 hover:bg-emerald-50 hover:text-[#008069]'
                }`
          }
        >
          {({ isActive }) => (
            <>
              <Icon
                key={bounceMap[to] || 0}
                size={expanded ? 19 : 20}
                strokeWidth={isActive ? 2.2 : 1.8}
                className={`transition-transform duration-200 group-hover:scale-105 ${
                  isActive ? 'text-white animate-nav-pop' : ''
                }`}
              />
              <span className={expanded ? 'text-sm' : 'text-[10px] font-medium mt-1 leading-tight'}>
                {label}
              </span>
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
