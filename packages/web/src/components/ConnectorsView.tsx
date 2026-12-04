import { FolderLock, Globe, KeyRound, Loader2, Lock, Plug, Send, Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { ConnectorState } from "../types";

function Badge({ tone, children }: { tone: "green" | "zinc" | "amber"; children: React.ReactNode }) {
  const cls =
    tone === "green"
      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300"
      : tone === "amber"
        ? "bg-amber-500/10 text-amber-600 dark:text-amber-300"
        : "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400";
  return <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${cls}`}>{children}</span>;
}

function Card({ icon, title, sub, badge, children }: {
  icon: React.ReactNode;
  title: string;
  sub: string;
  badge: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/60">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">
            {icon}
          </span>
          <div>
            <p className="text-sm font-semibold">{title}</p>
            <p className="text-xs text-zinc-500">{sub}</p>
          </div>
        </div>
        {badge}
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}

const inputCls =
  "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950";
const btnCls =
  "flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium disabled:opacity-40";

export function ConnectorsView({ refreshKey }: { refreshKey: number }) {
  const [state, setState] = useState<ConnectorState | null>(null);
  const [token, setToken] = useState("");
  const [pathsText, setPathsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => void api.connectors().then(setState).catch(() => undefined);
  useEffect(refresh, [refreshKey]);
  useEffect(() => {
    if (state) setPathsText(state.localMac.allowedPaths.join("\n"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.localMac.allowedPaths]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 size={20} className="animate-spin text-zinc-400" />
      </div>
    );
  }

  const tg = state.telegram;
  const mac = state.localMac;
  const web = state.webBrowser;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl space-y-4 px-4 py-8">
        <Card
          icon={<Send size={17} />}
          title="Telegram Bridge"
          sub="Chat with your crew from your phone — long-polling, no open ports"
          badge={tg.paired && tg.running ? <Badge tone="green">Connected</Badge> : tg.enabled ? <Badge tone="amber">Pairing</Badge> : <Badge tone="zinc">Off</Badge>}
        >
          {!tg.enabled ? (
            <div className="space-y-2.5">
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Bot token from @BotFather"
                className={inputCls}
              />
              <button
                disabled={busy || !token.trim()}
                onClick={() => void act(() => api.setTelegram({ action: "connect", botToken: token.trim() }))}
                className={`${btnCls} bg-indigo-600 text-white hover:bg-indigo-500`}
              >
                <Plug size={14} /> Connect Telegram
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              {tg.pairingCode && (
                <div className="rounded-xl border border-indigo-300/60 bg-indigo-50 px-4 py-3 dark:border-indigo-500/30 dark:bg-indigo-500/10">
                  <p className="flex items-center gap-1.5 text-xs font-medium text-indigo-700 dark:text-indigo-300">
                    <KeyRound size={13} /> Pairing code
                  </p>
                  <p className="mt-1 font-mono text-2xl tracking-[0.3em]">{tg.pairingCode}</p>
                  <p className="mt-1 text-xs text-zinc-500">
                    Send <code className="font-mono">/start</code> to your bot, then this code.
                  </p>
                </div>
              )}
              {tg.paired && (
                <p className="text-xs text-zinc-500">
                  Paired to chat <code className="font-mono">{tg.chatId}</code> — message your bot from Telegram
                  and the active brain answers here.
                </p>
              )}
              <button
                disabled={busy}
                onClick={() => void act(() => api.setTelegram({ action: "disconnect" }))}
                className={`${btnCls} border border-zinc-300 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
              >
                <Unplug size={14} /> Disconnect
              </button>
            </div>
          )}
        </Card>

        <Card
          icon={<FolderLock size={17} />}
          title="Local Mac"
          sub="Let the local agent search, read and send files — inside approved folders only"
          badge={
            mac.active ? (
              <Badge tone="green">Connected</Badge>
            ) : mac.locked ? (
              <Badge tone="amber">Locked</Badge>
            ) : (
              <Badge tone="zinc">Off</Badge>
            )
          }
        >
          {mac.locked && (
            <div className="mb-3 flex items-start gap-2 rounded-xl border border-amber-300/60 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
              <Lock size={13} className="mt-0.5 shrink-0" />
              Requires a Local Model — switch your Crew Brain to an installed local GGUF model so your Mac files
              never leave your computer.
            </div>
          )}
          <label className="flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <span className="text-sm">Enable local file tools</span>
            <input
              type="checkbox"
              checked={mac.enabled}
              disabled={busy || mac.locked}
              onChange={(e) => void act(() => api.setLocalMac({ enabled: e.target.checked }))}
              className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
            />
          </label>
          <p className="mt-3 text-[11px] font-medium uppercase tracking-wider text-zinc-400">Allowed folders</p>
          <textarea
            value={pathsText}
            onChange={(e) => setPathsText(e.target.value)}
            rows={4}
            spellCheck={false}
            placeholder={"~/Desktop\n~/Documents\n~/Downloads"}
            className={`${inputCls} mt-1 resize-y font-mono text-xs`}
          />
          <button
            disabled={busy}
            onClick={() =>
              void act(() =>
                api.setLocalMac({ allowedPaths: pathsText.split("\n").map((s) => s.trim()).filter(Boolean) }),
              )
            }
            className={`${btnCls} mt-2 border border-zinc-300 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
          >
            Save folders
          </button>
          <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-600">
            The agent can only touch these directories — nothing else on this Mac. Tools are suspended
            automatically while a cloud brain is active.
          </p>
        </Card>

        <Card
          icon={<Globe size={17} />}
          title="Web Browser"
          sub="Live web & scraping — the agent fetches and reads real pages as clean markdown"
          badge={web.enabled ? <Badge tone="green">Connected</Badge> : <Badge tone="zinc">Off</Badge>}
        >
          <label className="flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <span className="text-sm">Enable web browsing &amp; page scraping</span>
            <input
              type="checkbox"
              checked={web.enabled}
              disabled={busy}
              onChange={(e) => void act(() => api.setWebBrowser({ enabled: e.target.checked }))}
              className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
            />
          </label>
          <p className="mt-3 text-[11px] font-medium uppercase tracking-wider text-zinc-400">Scraping engine</p>
          <select
            value={web.engine}
            disabled={busy || !web.enabled}
            onChange={(e) => void act(() => api.setWebBrowser({ engine: e.target.value as "auto" | "headless" }))}
            className={`${inputCls} mt-1 disabled:opacity-50`}
          >
            <option value="auto">Auto (Fast Fetch + Chrome Fallback)</option>
            <option value="headless">Headless Chrome (JS-Rendered)</option>
          </select>
          <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-600">
            Unlike Local Mac (locked to local models for file privacy), Web Browser works with both local
            GGUF models and Cloud APIs. Pages are reduced to clean markdown under a strict token cap, and
            private/local addresses are always blocked.
          </p>
        </Card>

        {error && <p className="text-sm text-red-500">{error}</p>}
      </div>
    </div>
  );
}
