import {
  FileText,
  MessageSquare,
  Moon,
  Plug,
  Plus,
  Settings,
  Sun,
  Trash2,
} from "lucide-react";
import type { ChatSessionMeta } from "../types";

export type NavView = "chat" | "notes" | "connectors";

interface Props {
  collapsed: boolean;
  view: NavView;
  sessions: ChatSessionMeta[];
  activeSessionId: string | null;
  dark: boolean;
  connectorsActive: boolean;
  onToggleDark: () => void;
  onNav: (v: NavView) => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onOpenSettings: () => void;
}

/** LibreChat-style left navigation rail. */
export function Rail(props: Props) {
  const { collapsed, view, sessions, activeSessionId } = props;
  if (collapsed) return null;

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold tracking-tight">localcrew</span>
      </div>

      <div className="px-3">
        <button
          onClick={props.onNewChat}
          className="flex w-full items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium shadow-sm hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        >
          <Plus size={15} /> New chat
        </button>
      </div>

      <nav className="mt-3 space-y-0.5 px-3">
        <NavItem
          icon={<MessageSquare size={15} />}
          label="Chats"
          active={view === "chat"}
          onClick={() => props.onNav("chat")}
        />
        <NavItem
          icon={<FileText size={15} />}
          label="Notes"
          active={view === "notes"}
          onClick={() => props.onNav("notes")}
        />
        <NavItem
          icon={<Plug size={15} />}
          label="Connectors"
          active={view === "connectors"}
          onClick={() => props.onNav("connectors")}
          badge={props.connectorsActive ? "on" : undefined}
        />
      </nav>

      {view === "chat" && (
        <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-3 pb-2">
          <p className="px-1 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
            Recent
          </p>
          {sessions.length === 0 ? (
            <p className="px-1 text-xs text-zinc-400 dark:text-zinc-600">No conversations yet.</p>
          ) : (
            <ul className="space-y-0.5">
              {sessions.map((s) => (
                <li key={s.id} className="group relative">
                  <button
                    onClick={() => props.onSelectSession(s.id)}
                    className={`w-full truncate rounded-lg px-2.5 py-2 text-left text-sm ${
                      s.id === activeSessionId
                        ? "bg-zinc-200/80 font-medium dark:bg-zinc-800"
                        : "text-zinc-600 hover:bg-zinc-200/50 dark:text-zinc-400 dark:hover:bg-zinc-800/60"
                    }`}
                    title={s.title}
                  >
                    {s.title}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onDeleteSession(s.id);
                    }}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-400 opacity-0 hover:text-red-500 group-hover:opacity-100"
                    title="Delete chat"
                  >
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {view !== "chat" && <div className="flex-1" />}

      <div className="flex items-center gap-1 border-t border-zinc-200 p-2 dark:border-zinc-800">
        <button
          onClick={props.onToggleDark}
          className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
          title={props.dark ? "Light mode" : "Dark mode"}
        >
          {props.dark ? <Sun size={16} /> : <Moon size={16} />}
        </button>
        <button
          onClick={props.onOpenSettings}
          className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
          title="Settings"
        >
          <Settings size={16} />
        </button>
      </div>
    </aside>
  );
}

function NavItem({ icon, label, active, onClick, badge }: { icon: React.ReactNode; label: string; active: boolean; onClick: () => void; badge?: string }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm ${
        active
          ? "bg-zinc-200/80 font-medium dark:bg-zinc-800"
          : "text-zinc-600 hover:bg-zinc-200/50 dark:text-zinc-400 dark:hover:bg-zinc-800/60"
      }`}
    >
      {icon}
      <span className="flex-1 text-left">{label}</span>
      {badge === "on" && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
    </button>
  );
}
