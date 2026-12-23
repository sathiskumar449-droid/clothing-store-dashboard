import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import {
  Send, Bot, BotOff, Trash2, ArrowLeft, RefreshCw, MessageSquare,
  CheckCheck, ChevronDown, Pencil, X, Check, Search, Plus, Smile, ShoppingBag
} from 'lucide-react';
import {
  getAllChats, getChatHistory, sendMessage, toggleBot, deleteChat,
  editMessage, deleteMessage
} from '../api/chatsApi';
import { useAutoRefresh } from '../hooks/useAutoRefresh';
import Loader from '../components/ui/Loader';
import EmptyState from '../components/ui/EmptyState';

const QUICK_REPLIES = [
  'Thank you for shopping with Super Collections! 🙏',
  'Your order has been dispatched. Tracking details will be shared shortly! 🚚',
  'Please share your size & delivery address so we can assist you.',
  'Checking your order details, please wait a moment.'
];

function formatTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
  } catch {
    return '';
  }
}

function getDateDividerLabel(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return 'TODAY';
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'YESTERDAY';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
  } catch {
    return '';
  }
}

function formatChatListTimestamp(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const timeStr = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
    if (d.toDateString() === now.toDateString()) return `Today, ${timeStr}`;

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${timeStr}`;

    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${d.getFullYear()}`;
  } catch {
    return '';
  }
}

function isTodayTimestamp(ts) {
  if (!ts) return false;
  try {
    const d = new Date(ts);
    return !isNaN(d.getTime()) && d.toDateString() === new Date().toDateString();
  } catch {
    return false;
  }
}

export default function ChatsPage() {
  const { phone: phoneParam } = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  const [chats, setChats] = useState([]);
  const [activeChat, setActiveChat] = useState(null);
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingChats, setLoadingChats] = useState(true);
  const [refreshingChats, setRefreshingChats] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [search, setSearch] = useState('');
  const [chatFilter, setChatFilter] = useState('all'); // 'all' | 'paused' | 'today'
  const [showQuickReplies, setShowQuickReplies] = useState(false);

  // Edit / Delete states
  const [activeMenuIndex, setActiveMenuIndex] = useState(null);
  const [editingIndex, setEditingIndex] = useState(null);
  const [editingText, setEditingText] = useState('');
  const [editingSubmit, setEditingSubmit] = useState(false);

  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const fetchChats = useCallback(async () => {
    setRefreshingChats(true);
    try {
      const res = await getAllChats();
      setChats(res.data?.chats || []);
    } catch {/* silent */} finally {
      setLoadingChats(false);
      setRefreshingChats(false);
    }
  }, []);

  useAutoRefresh(fetchChats, 20000);

  const loadChat = useCallback(async (phone) => {
    setLoadingMsgs(true);
    setEditingIndex(null);
    setActiveMenuIndex(null);
    setShowQuickReplies(false);
    try {
      const res = await getChatHistory(phone);
      const chat = res.data?.chat || {};
      setActiveChat(chat);
      setMessages(chat.messages || []);
      setTimeout(scrollToBottom, 100);
    } catch {/* silent */} finally {
      setLoadingMsgs(false);
    }
  }, []);

  const openChat = useCallback((phone) => {
    if (phone === phoneParam) {
      loadChat(phone);
      return;
    }
    navigate(`/chats/${phone}`, { state: { fromList: true } });
  }, [navigate, phoneParam, loadChat]);

  const handleMobileBack = useCallback(() => {
    if (location.state?.fromList) {
      navigate(-1);
    } else {
      navigate('/chats', { replace: true });
    }
  }, [location.state, navigate]);

  const refreshActiveChat = useCallback(async () => {
    if (!activeChat?.customerPhone) return;
    try {
      const res = await getChatHistory(activeChat.customerPhone);
      const chat = res.data?.chat || {};
      setMessages(chat.messages || []);
      setActiveChat(chat);
    } catch {/* silent */}
  }, [activeChat?.customerPhone]);

  useAutoRefresh(refreshActiveChat, 15000, [], { immediate: false });

  useEffect(() => {
    if (phoneParam) {
      loadChat(phoneParam);
    } else {
      setActiveChat(null);
      setMessages([]);
    }
  }, [phoneParam, loadChat]);

  const handleSend = async () => {
    if (!text.trim() || !activeChat || sending) return;
    const msgText = text.trim();
    setText('');
    setShowQuickReplies(false);
    setSending(true);

    const tempMsg = {
      sender: 'owner',
      text: msgText,
      type: 'text',
      timestamp: new Date().toISOString(),
    };
    setMessages(prev => [...prev, tempMsg]);
    setTimeout(scrollToBottom, 50);

    try {
      await sendMessage(activeChat.customerPhone, { text: msgText });
      await refreshActiveChat();
    } catch (err) {
      console.error('❌ Failed to send chat message:', err);
      setMessages(prev => prev.filter(m => m !== tempMsg));
      alert(err?.response?.data?.message || err?.message || 'Failed to send message to customer');
    } finally {
      setSending(false);
    }
  };

  const handleToggleBot = async () => {
    if (!activeChat) return;
    const newStatus = !activeChat.botPaused;
    setActiveChat(prev => ({ ...prev, botPaused: newStatus }));
    setChats(prev => prev.map(c => c.customerPhone === activeChat.customerPhone ? { ...c, botPaused: newStatus } : c));
    try {
      await toggleBot(activeChat.customerPhone, newStatus);
    } catch {
      setActiveChat(prev => ({ ...prev, botPaused: !newStatus }));
    }
  };

  const handleDelete = async (phone) => {
    if (!confirm('Are you sure you want to delete this conversation?')) return;
    try {
      await deleteChat(phone);
      setChats(prev => prev.filter(c => c.customerPhone !== phone));
      if (activeChat?.customerPhone === phone) {
        setActiveChat(null);
        setMessages([]);
        navigate('/chats', { replace: true });
      }
    } catch {
      alert('Failed to delete chat.');
    }
  };

  const handleEditInit = (index, currentText) => {
    setEditingIndex(index);
    setEditingText(currentText);
    setActiveMenuIndex(null);
  };

  const handleEditSave = async (index) => {
    if (!editingText.trim() || editingSubmit || !activeChat) return;
    setEditingSubmit(true);
    try {
      const newText = editingText.trim();
      await editMessage(activeChat.customerPhone, index, newText);
      setMessages(prev => prev.map((m, i) => i === index ? { ...m, text: newText, edited: true } : m));
      setEditingIndex(null);
    } catch {
      alert('Failed to edit message.');
    } finally {
      setEditingSubmit(false);
    }
  };

  const handleDeleteMessage = async (index) => {
    if (!confirm('Are you sure you want to delete this message?') || !activeChat) return;
    setActiveMenuIndex(null);
    try {
      await deleteMessage(activeChat.customerPhone, index);
      setMessages(prev => prev.filter((_, i) => i !== index));
    } catch {
      alert('Failed to delete message.');
    }
  };

  useEffect(() => {
    const handleOutsideClick = () => {
      setActiveMenuIndex(null);
      setShowQuickReplies(false);
    };
    window.addEventListener('click', handleOutsideClick);
    return () => window.removeEventListener('click', handleOutsideClick);
  }, []);

  const pausedCount = useMemo(() => (chats || []).filter(c => c?.botPaused).length, [chats]);
  const todayCount = useMemo(() => (chats || []).filter(c => isTodayTimestamp(c?.lastUpdated)).length, [chats]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (chats || []).filter(c => {
      if (chatFilter === 'paused' && !c?.botPaused) return false;
      if (chatFilter === 'today' && !isTodayTimestamp(c?.lastUpdated)) return false;
      if (!q) return true;
      return (
        String(c?.customerName || '').toLowerCase().includes(q) ||
        String(c?.customerPhone || '').includes(q) ||
        String(c?.lastMessage || '').toLowerCase().includes(q)
      );
    });
  }, [chats, search, chatFilter]);

  return (
    <div className="flex h-full w-full overflow-hidden bg-white">
      {/* Left Chat List Panel (Chat Box App style) */}
      <div
        className={`
          ${activeChat ? 'hidden md:flex' : 'flex'}
          flex-col w-full md:w-[340px] lg:w-[370px] bg-white border-r border-slate-200 shrink-0 h-full overflow-hidden
        `}
      >
        {/* Top App Brand Header */}
        <div className="px-4 pt-3.5 pb-2.5 bg-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#00a884] flex items-center justify-center text-white shrink-0 shadow-xs">
              <MessageSquare size={18} />
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-[17px] font-bold text-slate-900 truncate">Chat Box</h1>
              <span className="px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold shrink-0">
                Customer Chats
              </span>
            </div>
          </div>
          <button
            onClick={fetchChats}
            title="Refresh chats"
            className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-slate-100 text-slate-500 transition-colors active:scale-95"
          >
            <RefreshCw size={16} className={refreshingChats ? 'animate-spin text-[#00a884]' : ''} />
          </button>
        </div>

        {/* Rounded Search Input */}
        <div className="px-3.5 pb-2.5 bg-white shrink-0">
          <div className="relative flex items-center bg-slate-100 rounded-xl px-3 focus-within:bg-white focus-within:ring-2 focus-within:ring-[#00a884]/30 border border-transparent focus-within:border-[#00a884] transition-all">
            <Search size={15} className="text-slate-400 shrink-0" />
            <input
              type="text"
              placeholder="Search by customer or message..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full pl-2.5 pr-2 py-2 text-[13px] bg-transparent text-slate-800 placeholder-slate-400 focus:outline-none"
            />
            {search && (
              <button onClick={() => setSearch('')} className="text-slate-400 hover:text-slate-600 p-0.5">
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Filter Pills (All / Bot Off / Today) matching Chat Box App */}
        <div className="px-3.5 pb-3 border-b border-slate-100 flex items-center gap-2 shrink-0 overflow-x-auto">
          <button
            onClick={() => setChatFilter('all')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-colors shrink-0 ${
              chatFilter === 'all'
                ? 'border-[#00a884] bg-emerald-50 text-[#008069]'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span>All</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                chatFilter === 'all' ? 'bg-[#00a884] text-white' : 'bg-slate-100 text-slate-600'
              }`}
            >
              {chats.length}
            </span>
          </button>

          <button
            onClick={() => setChatFilter('paused')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-colors shrink-0 ${
              chatFilter === 'paused'
                ? 'border-[#00a884] bg-emerald-50 text-[#008069]'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span>Bot Off</span>
            {pausedCount > 0 && (
              <span className="px-1.5 rounded-full text-[10px] font-bold bg-rose-500 text-white">
                {pausedCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setChatFilter('today')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-colors shrink-0 ${
              chatFilter === 'today'
                ? 'border-[#00a884] bg-emerald-50 text-[#008069]'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span>Today</span>
            <span className="px-1.5 rounded-full text-[10px] font-bold bg-blue-600 text-white">
              {todayCount}
            </span>
          </button>
        </div>

        {/* Chat Items */}
        <div className="flex-1 overflow-y-auto bg-white divide-y divide-slate-100">
          {loadingChats ? (
            <Loader size="sm" text="Loading chats..." />
          ) : filtered.length === 0 ? (
            <EmptyState icon={MessageSquare} title="No chats found" />
          ) : (
            filtered.map(chat => {
              const isChatActive = activeChat?.customerPhone === chat.customerPhone;
              const avatarInitial = String(chat.customerName || chat.customerPhone || 'C')[0].toUpperCase();
              return (
                <div
                  key={chat.customerPhone}
                  onClick={() => openChat(chat.customerPhone)}
                  className={`flex items-center gap-3 px-4 py-3 cursor-pointer transition-colors relative group ${
                    isChatActive ? 'bg-[#e7f8ef]' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="w-11 h-11 rounded-full bg-[#00a884] text-white flex items-center justify-center text-sm font-bold shrink-0 shadow-2xs">
                    {avatarInitial}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[13.5px] font-semibold text-slate-900 truncate">
                        {chat.customerName || chat.customerPhone}
                      </p>
                      <span
                        className={`text-[11px] shrink-0 font-medium ${
                          isChatActive ? 'text-[#008069]' : 'text-slate-400'
                        }`}
                      >
                        {formatChatListTimestamp(chat.lastUpdated)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <p className="text-xs text-slate-500 truncate">
                        {chat.lastMessage || 'No messages'}
                      </p>
                      <div className="flex items-center gap-1 shrink-0">
                        {chat.botPaused && (
                          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800">
                            Paused
                          </span>
                        )}
                        <button
                          onClick={e => { e.stopPropagation(); handleDelete(chat.customerPhone); }}
                          title="Delete chat"
                          className="opacity-0 group-hover:opacity-100 p-1 rounded-full hover:bg-rose-50 text-slate-400 hover:text-rose-600 transition-all"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Chat Conversation Panel */}
      <div className={`flex-1 flex flex-col ${activeChat ? 'flex' : 'hidden md:flex'} bg-[#efeae2] relative h-full overflow-hidden`}>
        {/* Subtle WhatsApp Doodle Pattern Overlay */}
        <div
          className="absolute inset-0 opacity-[0.05] pointer-events-none"
          style={{
            backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='80' viewBox='0 0 80 80'%3E%3Cg fill='%23000000' fill-opacity='0.45'%3E%3Cpath d='M50 50c0-5.523 4.477-10 10-10s10 4.477 10 10-4.477 10-10 10zM10 10c0-5.523 4.477-10 10-10s10 4.477 10 10-4.477 10-10 10c0 5.523-4.477 10-10 10S0 25.523 0 20s4.477-10 10-10zm10 8c4.418 0 8-3.582 8-8s-3.582-8-8-8-8 3.582-8 8 3.582 8 8 8zm40 40c4.418 0 8-3.582 8-8s-3.582-8-8-8-8 3.582-8 8 3.582 8 8 8z'/%3E%3C/g%3E%3C/svg%3E")`
          }}
        />

        {!activeChat ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-8 bg-[#f8fafc] z-10">
            <div className="w-20 h-20 rounded-2xl bg-[#00a884]/10 flex items-center justify-center mb-5">
              <MessageSquare size={40} className="text-[#00a884]" />
            </div>
            <h3 className="text-xl font-bold text-slate-900">Super Collections Chat Box</h3>
            <p className="text-sm text-slate-500 mt-2 max-w-sm">
              Select a customer conversation on the left to read messages, pause/resume the bot, or reply directly.
            </p>
          </div>
        ) : (
          <>
            {/* Crisp White Chat Header (matching Chat Box App + WhatsApp Mobile) */}
            <div className="flex items-center justify-between gap-2 px-2.5 sm:px-4 md:px-5 py-2.5 md:py-3 bg-white border-b border-slate-200 shrink-0 z-10">
              <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                <button
                  type="button"
                  onClick={handleMobileBack}
                  aria-label="Back to chats"
                  className="md:hidden w-9 h-9 flex items-center justify-center rounded-full hover:bg-slate-100 active:bg-slate-200 text-slate-700 shrink-0"
                >
                  <ArrowLeft size={20} />
                </button>
                <div className="w-9 h-9 md:w-10 md:h-10 rounded-full bg-[#00a884] text-white flex items-center justify-center text-sm font-bold shrink-0">
                  {String(activeChat.customerName || activeChat.customerPhone || 'C')[0].toUpperCase()}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-bold text-slate-900 truncate">
                      {activeChat.customerName || activeChat.customerPhone}
                    </p>
                    {activeChat.lastUpdated && (
                      <span className="hidden sm:inline-block px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 text-[10px] font-medium shrink-0">
                        {formatChatListTimestamp(activeChat.lastUpdated)}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] md:text-xs text-slate-500 mt-0.5">
                    <span className="truncate">{activeChat.customerPhone}</span>
                    <span className="inline-flex items-center gap-1 text-[#00a884] font-medium shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#00a884]" />
                      WhatsApp
                    </span>
                  </div>
                </div>
              </div>

              {/* Right Pill Actions */}
              <div className="flex items-center gap-1.5 md:gap-2 shrink-0">
                <button
                  onClick={handleToggleBot}
                  className={`flex items-center gap-1 md:gap-1.5 px-2.5 md:px-3 py-1.5 rounded-lg text-[11px] md:text-xs font-semibold border transition-all active:scale-95 ${
                    activeChat.botPaused
                      ? 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-emerald-50 hover:border-emerald-200 hover:text-[#008069]'
                      : 'bg-emerald-50 border-emerald-200 text-[#008069] hover:bg-amber-50 hover:border-amber-200 hover:text-amber-800'
                  }`}
                >
                  {activeChat.botPaused ? <BotOff size={14} /> : <Bot size={14} />}
                  <span>{activeChat.botPaused ? 'Bot Paused' : 'Bot Active'}</span>
                </button>
                <button
                  onClick={() => navigate('/orders')}
                  className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 transition-colors"
                >
                  <ShoppingBag size={14} className="text-[#00a884]" />
                  <span>Orders</span>
                </button>
              </div>
            </div>

            {/* Messages Thread */}
            <div className="flex-1 overflow-y-auto px-3 sm:px-4 md:px-7 py-3 md:py-4 space-y-2.5 z-10">
              {loadingMsgs ? (
                <Loader size="sm" text="Loading messages..." />
              ) : messages.length === 0 ? (
                <EmptyState icon={MessageSquare} title="No messages yet" />
              ) : (
                messages.map((msg, i) => {
                  const isSentByUs = msg.sender === 'owner' || msg.sender === 'bot';
                  const isEditing = editingIndex === i;
                  const currentDay = getDateDividerLabel(msg.timestamp);
                  const prevDay = i > 0 ? getDateDividerLabel(messages[i - 1].timestamp) : '';
                  const showDateDivider = currentDay && currentDay !== prevDay;

                  return (
                    <div key={i}>
                      {showDateDivider && (
                        <div className="flex justify-center my-3">
                          <span className="px-3.5 py-1 rounded-full bg-white/95 text-slate-500 text-[11px] font-semibold tracking-wide shadow-2xs border border-black/5">
                            {currentDay}
                          </span>
                        </div>
                      )}
                      <div className={`flex ${isSentByUs ? 'justify-end' : 'justify-start'} msg-animate`}>
                        <div
                          className={`max-w-[85%] md:max-w-[65%] rounded-2xl px-3.5 py-2 shadow-xs relative group ${
                            isSentByUs
                              ? 'bg-[#008069] text-white rounded-tr-xs'
                              : 'bg-white text-slate-900 rounded-tl-xs border border-black/5'
                          }`}
                        >
                          {/* Action Menu Button */}
                          <div className="absolute right-1.5 top-1 opacity-0 group-hover:opacity-100 transition-opacity z-20">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveMenuIndex(activeMenuIndex === i ? null : i);
                              }}
                              className={`p-0.5 rounded-full ${
                                isSentByUs ? 'hover:bg-white/15 text-white/80' : 'hover:bg-black/5 text-slate-500'
                              }`}
                            >
                              <ChevronDown size={14} />
                            </button>

                            {activeMenuIndex === i && (
                              <div className="absolute right-0 mt-1 w-32 bg-white rounded-xl shadow-lg border border-slate-100 py-1 z-30">
                                {isSentByUs && msg.type === 'text' && (
                                  <button
                                    onClick={() => handleEditInit(i, msg.text)}
                                    className="w-full text-left px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5"
                                  >
                                    <Pencil size={12} /> Edit
                                  </button>
                                )}
                                <button
                                  onClick={() => handleDeleteMessage(i)}
                                  className="w-full text-left px-3 py-1.5 text-xs text-rose-600 hover:bg-rose-50 flex items-center gap-1.5"
                                >
                                  <Trash2 size={12} /> Delete
                                </button>
                              </div>
                            )}
                          </div>

                          {msg.imageUrl && (
                            <img
                              src={msg.imageUrl}
                              alt="shared"
                              className="rounded-xl mb-1.5 max-w-full border border-black/10"
                            />
                          )}

                          {isEditing ? (
                            <div className="flex flex-col gap-1.5 mt-0.5">
                              <textarea
                                rows={2}
                                value={editingText}
                                onChange={(e) => setEditingText(e.target.value)}
                                className="w-full px-2.5 py-1.5 text-xs border border-[#00a884] rounded-lg focus:outline-none resize-none bg-white text-slate-900"
                              />
                              <div className="flex justify-end gap-1.5">
                                <button
                                  onClick={() => setEditingIndex(null)}
                                  className="p-1 rounded bg-white/90 text-slate-600 hover:bg-white"
                                  title="Cancel"
                                  disabled={editingSubmit}
                                >
                                  <X size={14} />
                                </button>
                                <button
                                  onClick={() => handleEditSave(i)}
                                  className="p-1 rounded bg-white text-[#008069] hover:bg-emerald-50"
                                  title="Save"
                                  disabled={editingSubmit || !editingText.trim()}
                                >
                                  <Check size={14} />
                                </button>
                              </div>
                            </div>
                          ) : (
                            msg.text && (
                              <p className="text-[13.5px] leading-relaxed break-words pr-3 whitespace-pre-wrap">
                                {msg.text}
                              </p>
                            )
                          )}

                          {!isEditing && (
                            <div className="flex items-center justify-end gap-1 mt-1 select-none">
                              {msg.edited && (
                                <span className={`text-[9px] italic ${isSentByUs ? 'text-white/70' : 'text-slate-400'}`}>
                                  edited
                                </span>
                              )}
                              <span className={`text-[10px] ${isSentByUs ? 'text-white/80' : 'text-slate-400'}`}>
                                {formatTime(msg.timestamp)}
                              </span>
                              {isSentByUs && (
                                <span
                                  className={msg.sender === 'owner' ? 'text-[#a5f3fc]' : 'text-white/80'}
                                  title={msg.sender === 'owner' ? 'Sent by Owner' : 'Sent by Bot'}
                                >
                                  <CheckCheck size={14} className="stroke-[2.2]" />
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Bottom White Message Bar (matching Chat Box App) */}
            <div className="px-3 md:px-4 py-2.5 bg-white border-t border-slate-200 shrink-0 z-20 relative">
              {showQuickReplies && (
                <div
                  onClick={e => e.stopPropagation()}
                  className="absolute bottom-16 left-4 w-80 max-w-[calc(100vw-2rem)] bg-white rounded-2xl shadow-xl border border-slate-200 py-2 z-30"
                >
                  <p className="px-3.5 py-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Quick Replies
                  </p>
                  {QUICK_REPLIES.map((qr, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setText(qr);
                        setShowQuickReplies(false);
                        inputRef.current?.focus();
                      }}
                      className="w-full text-left px-3.5 py-2 text-xs text-slate-700 hover:bg-emerald-50 hover:text-[#008069] transition-colors"
                    >
                      {qr}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowQuickReplies(v => !v);
                  }}
                  title="Quick replies"
                  className="w-9 h-9 rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-[#008069] transition-colors shrink-0"
                >
                  <Plus size={20} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setText(prev => prev + (prev && !prev.endsWith(' ') ? ' 😊' : '😊'));
                    inputRef.current?.focus();
                  }}
                  title="Insert smile emoji"
                  className="hidden sm:flex w-9 h-9 rounded-full items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-[#008069] transition-colors shrink-0"
                >
                  <Smile size={19} />
                </button>
                <input
                  ref={inputRef}
                  type="text"
                  value={text}
                  onChange={e => setText(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && !e.shiftKey && handleSend()}
                  placeholder="Type a message..."
                  className="flex-1 px-4 py-2.5 text-sm rounded-full bg-slate-100 text-slate-900 placeholder-slate-400 border border-transparent focus:bg-white focus:border-[#00a884] focus:outline-none focus:ring-2 focus:ring-[#00a884]/20 transition-all"
                />
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={sending || !text.trim()}
                  title="Send message"
                  className="w-10 h-10 rounded-full bg-[#00a884] hover:bg-[#008069] active:scale-95 disabled:opacity-50 flex items-center justify-center text-white transition-all shrink-0 shadow-sm"
                >
                  <Send size={16} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
