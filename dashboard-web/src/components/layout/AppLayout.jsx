import { Outlet } from 'react-router-dom';
import Sidebar from './Sidebar';
import BottomNav from './BottomNav';

export default function AppLayout() {
  return (
    <div className="flex h-screen w-full overflow-hidden bg-[#f6f7f9]">
      {/* Desktop Chat Box App style icon rail */}
      <Sidebar />

      {/* Main content */}
      <main className="flex-1 min-w-0 h-full overflow-y-auto pb-16 md:pb-0">
        <Outlet />
      </main>

      {/* Mobile bottom nav */}
      <BottomNav />
    </div>
  );
}
