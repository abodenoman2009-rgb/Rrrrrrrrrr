import React, { useState } from 'react';
import { Brain, Database, LogIn, LogOut, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import type { ConversationSummary, UserMemoryItem } from '../shared/types.ts';

interface HistoryMemoryDrawerProps {
  open: boolean;
  onClose: () => void;
  user: { uid: string; email: string; displayName: string | null } | null;
  saveConversations: boolean;
  onToggleSaveConsent: (next: boolean) => void;
  onSignIn: () => void;
  onSignOut: () => void;
  conversations: ConversationSummary[];
  memories: UserMemoryItem[];
  onSelectConversation: (conv: ConversationSummary) => void;
  onDeleteConversation: (id: number) => void;
  onClearAllConversations: () => void;
  onAddMemory: (fact: string) => void;
  onDeleteMemory: (id: number) => void;
  onClearAllMemories: () => void;
}

export const HistoryMemoryDrawer: React.FC<HistoryMemoryDrawerProps> = ({
  open,
  onClose,
  user,
  saveConversations,
  onToggleSaveConsent,
  onSignIn,
  onSignOut,
  conversations,
  memories,
  onSelectConversation,
  onDeleteConversation,
  onClearAllConversations,
  onAddMemory,
  onDeleteMemory,
  onClearAllMemories,
}) => {
  const [newMemory, setNewMemory] = useState('');

  if (!open) return null;

  const handleMemorySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemory.trim()) return;
    onAddMemory(newMemory.trim());
    setNewMemory('');
  };

  return (
    <aside
      aria-label="سجل المحادثات والذاكرة"
      className="fixed inset-y-0 left-0 z-50 w-full max-w-md border-r border-slate-800 bg-[#0b1120] text-slate-100 shadow-2xl flex flex-col"
    >
      <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <Database className="w-5 h-5 text-cyan-400" />
          <h2 className="text-base font-bold text-white">السجل والذاكرة</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="إغلاق لوحة السجل والذاكرة"
          className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-white transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-6">
        {/* Account & Consent Control */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
          {user ? (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">
                  {user.displayName || user.email}
                </p>
                <p className="text-xs text-slate-400 truncate">{user.email}</p>
              </div>
              <button
                type="button"
                onClick={onSignOut}
                className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>خروج</span>
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-xs text-slate-300 leading-relaxed">
                سجّل الدخول بحساب Google لمزامنة محادثاتك وإعداداتك بأمان في قاعدة البيانات السحابية.
              </p>
              <button
                type="button"
                onClick={onSignIn}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-cyan-500 px-4 py-2.5 text-xs font-bold text-slate-950 hover:bg-cyan-400 transition-colors"
              >
                <LogIn className="w-4 h-4" />
                <span>تسجيل الدخول عبر Google</span>
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => onToggleSaveConsent(!saveConversations)}
            className="w-full flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
          >
            <span className="flex items-center gap-2 text-slate-200">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>موافقة حفظ المحادثات</span>
            </span>
            <span className={saveConversations ? 'text-emerald-400 font-semibold' : 'text-slate-400'}>
              {saveConversations ? 'مسموح' : 'متوقف'}
            </span>
          </button>
        </section>

        {/* Saved Conversations */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-200">المحادثات المحفوظة</h3>
            {conversations.length > 0 && (
              <button
                type="button"
                onClick={onClearAllConversations}
                className="text-xs text-rose-400 hover:text-rose-300 transition-colors"
              >
                مسح الكل
              </button>
            )}
          </div>

          {conversations.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
              لا توجد محادثات محفوظة حتى الآن.
            </p>
          ) : (
            <div className="space-y-2">
              {conversations.map((conv) => (
                <div
                  key={conv.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/60 px-3.5 py-2.5"
                >
                  <button
                    type="button"
                    onClick={() => onSelectConversation(conv)}
                    className="flex-1 min-w-0 text-right"
                  >
                    <p className="text-xs font-semibold text-slate-100 truncate">{conv.title}</p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {conv.messages?.length ?? 0} رسالة · {new Date(conv.updatedAt).toLocaleDateString('ar-SA')}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteConversation(conv.id)}
                    aria-label={`حذف محادثة ${conv.title}`}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 transition-colors shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Long-Term Memory */}
        <section className="space-y-3 border-t border-slate-800/80 pt-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
              <Brain className="w-4 h-4 text-cyan-400" />
              <h3>ذاكرة الروبوت عنك</h3>
            </div>
            {memories.length > 0 && (
              <button
                type="button"
                onClick={onClearAllMemories}
                className="text-xs text-rose-400 hover:text-rose-300 transition-colors"
              >
                مسح الذاكرة
              </button>
            )}
          </div>

          <form onSubmit={handleMemorySubmit} className="flex gap-2">
            <input
              type="text"
              value={newMemory}
              onChange={(e) => setNewMemory(e.target.value)}
              placeholder="أضف معلومة يتذكرها الروبوت (مثال: اسمي أحمد)..."
              className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
            />
            <button
              type="submit"
              aria-label="إضافة معلومة للذاكرة"
              className="rounded-xl bg-cyan-500/20 border border-cyan-500/40 px-3 py-2 text-cyan-200 hover:bg-cyan-500/30 transition-colors"
            >
              <Plus className="w-4 h-4" />
            </button>
          </form>

          {memories.length === 0 ? (
            <p className="text-xs text-slate-400">
              لا توجد ذكريات مخزنة حالياً.
            </p>
          ) : (
            <div className="space-y-2">
              {memories.map((mem) => (
                <div
                  key={mem.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-200"
                >
                  <span className="flex-1">{mem.fact}</span>
                  <button
                    type="button"
                    onClick={() => onDeleteMemory(mem.id)}
                    aria-label={`حذف ذاكرة ${mem.fact}`}
                    className="rounded-lg p-1 text-slate-400 hover:text-rose-400 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
};
