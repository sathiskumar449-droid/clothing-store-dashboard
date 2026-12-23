import { Outlet, useMatch } from 'react-router-dom';
import Sidebar from './Sidebar';
import BottomNav from './BottomNav';

export default function AppLayout() {
  const inMobileChat = Boolean(useMatch('/chats/:phone'));

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[#f6f7f9]">
      {/* Desktop Chat Box App style icon rail */}
      <Sidebar />

      {/* Main content */}
      <main className={`flex-1 min-w-0 h-full overflow-y-auto ${inMobileChat ? 'pb-0' : 'pb-16 md:pb-0'}`}>
        <Outlet />
      </main>

      {/* Mobile bottom nav (hidden while viewing a chat thread, like WhatsApp) */}
      {!inMobileChat && <BottomNav />}
    </div>
  );
}
