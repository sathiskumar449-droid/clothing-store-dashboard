import { useState } from 'react';
import { Menu, MessageSquare } from 'lucide-react';
import NavList from './NavList';

export default function Sidebar() {
  const [expanded, setExpanded] = useState(false);

  return (
    <aside
      className={`hidden md:flex flex-col h-screen shrink-0 bg-white text-slate-800 border-r border-slate-200 z-30 transition-all duration-200 select-none ${
        expanded ? 'w-56' : 'w-[76px]'
      }`}
    >
      {/* Top Hamburger / Brand */}
      <div
        className={`flex items-center border-b border-slate-100 px-3 py-3.5 ${
          expanded ? 'justify-between' : 'justify-center'
        }`}
      >
        {expanded && (
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-[#00a884] flex items-center justify-center shrink-0 shadow-xs">
              <MessageSquare size={16} className="text-white" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-900 truncate">Super Collections</p>
              <p className="text-[10px] font-semibold text-[#00a884]">Chat Bot</p>
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? 'Collapse navigation' : 'Expand navigation'}
          className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors"
        >
          <Menu size={20} />
        </button>
      </div>

      <NavList expanded={expanded} />

      {/* Bottom Avatar & Online Status matching Chat Box App */}
      <div className="px-2 py-3 border-t border-slate-100 flex flex-col items-center gap-1.5">
        <div
          className={`flex items-center ${
            expanded ? 'w-full px-2 gap-2.5' : 'flex-col gap-1'
          }`}
        >
          <div className="w-9 h-9 rounded-full bg-[#00a884] text-white flex items-center justify-center text-sm font-bold shrink-0 shadow-xs">
            S
          </div>
          <div className={expanded ? 'min-w-0' : 'text-center'}>
            {expanded && (
              <p className="text-xs font-semibold text-slate-800 truncate">Super Collections</p>
            )}
            <div className="flex items-center justify-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block" />
              <span className="text-[10px] font-semibold text-emerald-600">Online</span>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
