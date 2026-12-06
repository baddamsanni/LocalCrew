import { Brain, Copy, FolderLock, Globe, KeyRound, Loader2, Lock, Plug, Plus, RefreshCw, Search, Send, Smartphone, Trash2, Unplug, Workflow } from "lucide-react";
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
  const [searchKey, setSearchKey] = useState("");
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpLocalOnly, setMcpLocalOnly] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mbPublicUrl, setMbPublicUrl] = useState("");
  const [mbTunnelToken, setMbTunnelToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [rag, setRag] = useState<import("../types").RagStatus | null>(null);

  const refresh = () => void api.connectors().then(setState).catch(() => undefined);
  useEffect(refresh, [refreshKey]);
  // Live Second Brain status — poll faster while an index run is in flight.
  useEffect(() => {
    const tick = () => void api.ragStatus().then(setRag).catch(() => undefined);
    tick();
    const t = setInterval(tick, rag?.indexing ? 1500 : 8000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);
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
  const mb = state.mobileBridge;
  const web = state.webBrowser;
  const mcp = state.mcp?.servers ?? [];

  const copyMcpConfig = async () => {
    const cfg = JSON.stringify(
      {
        mcpServers: {
          localcrew: {
            url: mb.mcpUrl,
            headers: { Authorization: `Bearer ${mb.apiToken}` },
          },
        },
      },
      null,
      2,
    );
    try {
      await navigator.clipboard.writeText(cfg);
    } catch {
      /* clipboard denied — user can copy the fields manually */
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const addMcpServer = () =>
    act(() =>
      api.upsertMcpServer({
        name: mcpName.trim(),
        transport: mcpTransport,
        ...(mcpTransport === "stdio"
          ? { command: mcpCommand.trim(), args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/) : [] }
          : { url: mcpUrl.trim() }),
        enabled: true,
        localOnly: mcpLocalOnly,
      }),
    ).then(() => {
      setMcpOpen(false);
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
    });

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
          <label className="mt-3 flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <span className="text-sm">
              Auto-approve local edits
              <span className="block text-[10.5px] font-normal text-zinc-400">
                Skip Approve/Deny cards for .docx edits &amp; Telegram sends
              </span>
            </span>
            <input
              type="checkbox"
              checked={mac.autoApprove}
              disabled={busy}
              onChange={(e) => void act(() => api.setLocalMac({ autoApprove: e.target.checked }))}
              className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
            />
          </label>
          <label className="mt-3 flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <span className="text-sm">
              Allow remote handoff to local Devin
              <span className="block text-[10.5px] font-normal text-zinc-400">
                Let the agent attach files + prompts into the running Devin window
              </span>
            </span>
            <input
              type="checkbox"
              checked={mac.devinHandoff}
              disabled={busy}
              onChange={(e) => void act(() => api.setLocalMac({ devinHandoff: e.target.checked }))}
              className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
            />
          </label>
          <div className="mt-3 rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 text-sm">
                <Search size={14} className="text-indigo-500" />
                Second Brain index
                {rag?.embedder === "ready" && <Badge tone="green">semantic</Badge>}
              </span>
              <label className="flex items-center gap-1.5 text-xs text-zinc-500">
                <input
                  type="checkbox"
                  checked={mac.secondBrain?.enabled ?? true}
                  disabled={busy}
                  onChange={(e) => void act(() => api.setLocalMac({ secondBrain: e.target.checked }))}
                  className="h-3.5 w-3.5 accent-indigo-600 disabled:opacity-40"
                />
                Enabled
              </label>
            </div>
            <p className="mt-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              {rag?.indexing ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 size={11} className="animate-spin" />
                  Indexing {rag.progress?.filesDone ?? 0}/{rag.progress?.filesTotal ?? "?"} files
                  {rag.progress?.currentFile ? ` — ${rag.progress.currentFile.split("/").pop()}` : ""}
                </span>
              ) : rag ? (
                `Indexed ${rag.files} docs · ${rag.chunks} chunks${rag.lastIndexedAt ? ` · last ${new Date(rag.lastIndexedAt).toLocaleDateString()}` : " · never indexed"}${rag.embedder === "ready" ? " · semantic search on" : ""}`
              ) : (
                "Local FTS5 index over your approved folders — powers semantic_search_files"
              )}
            </p>
            <button
              disabled={busy || !(mac.secondBrain?.enabled ?? true)}
              onClick={() => void act(() => api.reindexRag())}
              className={`${btnCls} mt-2 border border-zinc-300 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
            >
              <RefreshCw size={12} className={rag?.indexing ? "animate-spin" : ""} />
              {rag?.indexing ? "Indexing…" : "Re-index Now"}
            </button>
          </div>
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
          <p className="mt-3 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Search API key <span className="normal-case text-zinc-400">(optional — Brave; otherwise free DuckDuckGo)</span>
          </p>
          <div className="mt-1 flex gap-2">
            <input
              type="password"
              value={searchKey}
              onChange={(e) => setSearchKey(e.target.value)}
              placeholder={web.hasSearchApiKey ? "••••••••  (key saved — type to replace)" : "Brave Search API key"}
              className={`${inputCls} flex-1 font-mono text-xs`}
            />
            {web.hasSearchApiKey && (
              <button
                disabled={busy}
                onClick={() => void act(() => api.setWebBrowser({ searchApiKey: null }))}
                className={`${btnCls} border border-zinc-300 px-2.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800`}
              >
                Clear
              </button>
            )}
            <button
              disabled={busy || !searchKey.trim()}
              onClick={() =>
                void act(() => api.setWebBrowser({ searchApiKey: searchKey.trim() })).then(() => setSearchKey(""))
              }
              className={`${btnCls} border border-zinc-300 px-2.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
            >
              Save
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-600">
            Unlike Local Mac (locked to local models for file privacy), Web Browser works with both local
            GGUF models and Cloud APIs. Pages are reduced to clean markdown under a strict token cap, and
            private/local addresses are always blocked.
          </p>
        </Card>

        <Card
          icon={<Smartphone size={17} />}
          title="Mobile MCP Bridge"
          sub="Let your phone's AI client (Gemini, MCP apps) reach this Mac — files, notes and Devin handoff"
          badge={
            mb.enabled && mb.locked ? (
              <Badge tone="amber">Locked — cloud brain</Badge>
            ) : mb.enabled ? (
              <Badge tone="green">Online while laptop is awake</Badge>
            ) : (
              <Badge tone="zinc">Off</Badge>
            )
          }
        >
          <label className="flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
            <span className="text-sm">Enable Remote MCP</span>
            <input
              type="checkbox"
              checked={mb.enabled}
              disabled={busy}
              onChange={(e) => void act(() => api.setMobileBridge({ enabled: e.target.checked }))}
              className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
            />
          </label>
          {mb.enabled && (
            <div className="mt-3 space-y-2.5">
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">MCP server URL</p>
              <input readOnly value={mb.mcpUrl} className={`${inputCls} font-mono text-xs`} onFocus={(e) => e.target.select()} />
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">Bearer token</p>
              <input readOnly value={mb.apiToken} className={`${inputCls} font-mono text-xs`} onFocus={(e) => e.target.select()} />
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">Signed link TTL</p>
              <select
                value={mb.linkTtlSec}
                disabled={busy}
                onChange={(e) => void act(() => api.setMobileBridge({ linkTtlSec: Number(e.target.value) }))}
                className={`${inputCls} disabled:opacity-50`}
              >
                <option value={300}>5 minutes</option>
                <option value={900}>15 minutes</option>
                <option value={3600}>1 hour</option>
                <option value={86400}>24 hours</option>
              </select>
              <button
                disabled={busy}
                onClick={() => void copyMcpConfig()}
                className={`${btnCls} w-full bg-indigo-600 text-white hover:bg-indigo-500`}
              >
                <Copy size={14} /> {copied ? "Copied!" : "Copy MCP JSON Config"}
              </button>

              <p className="pt-1 text-[11px] font-medium uppercase tracking-wider text-zinc-400">Public tunnel</p>
              <p className="text-xs text-zinc-500">
                {mb.publicUrl
                  ? `Live: ${mb.publicUrl} (${mb.tunnelMode === "custom" ? "your URL" : "cloudflared quick tunnel"})`
                  : mb.tunnelError
                    ? mb.tunnelError
                    : "Not reachable outside this Mac yet — pick one below."}
              </p>
              <label className="flex items-center justify-between rounded-xl border border-zinc-200 px-3.5 py-2.5 text-sm dark:border-zinc-700">
                cloudflared quick tunnel
                <input
                  type="checkbox"
                  checked={mb.tunnelRunning && mb.tunnelMode === "cloudflared"}
                  disabled={busy}
                  onChange={(e) => void act(() => api.setMobileBridge({ useTunnel: e.target.checked }))}
                  className="h-4 w-4 accent-indigo-600 disabled:opacity-40"
                />
              </label>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={mbTunnelToken}
                  onChange={(e) => setMbTunnelToken(e.target.value)}
                  placeholder="Cloudflare Tunnel Token (named tunnel)"
                  className={`${inputCls} flex-1 font-mono text-xs`}
                />
                <button
                  disabled={busy || !mbTunnelToken.trim()}
                  onClick={() => void act(() => api.setMobileBridge({ tunnelToken: mbTunnelToken.trim() })).then(() => setMbTunnelToken(""))}
                  className={`${btnCls} border border-zinc-300 px-2.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
                >
                  Save
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  value={mbPublicUrl}
                  onChange={(e) => setMbPublicUrl(e.target.value)}
                  placeholder="https://… (Tailscale Funnel / your tunnel URL)"
                  className={`${inputCls} flex-1 font-mono text-xs`}
                />
                <button
                  disabled={busy || !mbPublicUrl.trim()}
                  onClick={() => void act(() => api.setMobileBridge({ publicUrl: mbPublicUrl.trim() })).then(() => setMbPublicUrl(""))}
                  className={`${btnCls} border border-zinc-300 px-2.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
                >
                  Save
                </button>
              </div>
            </div>
          )}
          <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-600">
            Exposes <code className="font-mono">ask_local_crew</code>,{" "}
            <code className="font-mono">get_desktop_file</code>,{" "}
            <code className="font-mono">list_workspace_notes</code> and{" "}
            <code className="font-mono">send_to_local_devin</code> over <code className="font-mono">POST /mcp</code>.
            File/Devin tools suspend automatically on a cloud brain.
          </p>
        </Card>

        <Card
          icon={<Workflow size={17} />}
          title="MCP Servers"
          sub="Plug in any stdio or HTTP Model Context Protocol server — tools join the shared registry"
          badge={mcp.length ? <Badge tone={mcp.some((s) => s.connected) ? "green" : "zinc"}>{mcp.length} server{mcp.length === 1 ? "" : "s"}</Badge> : <Badge tone="zinc">Off</Badge>}
        >
          {mcp.length > 0 && (
            <div className="mb-3 space-y-2">
              {mcp.map((s) => (
                <div key={s.id} className="rounded-xl border border-zinc-200 px-3.5 py-2.5 dark:border-zinc-700">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {s.name}
                        <span className="ml-2 font-mono text-[10px] text-zinc-400">{s.transport}</span>
                      </p>
                      <p className="text-[11px] text-zinc-400">
                        {s.enabled
                          ? s.connected
                            ? `${s.toolCount} tool${s.toolCount === 1 ? "" : "s"} registered`
                            : s.error
                              ? `error: ${s.error}`
                              : "connecting…"
                          : "disabled"}
                      </p>
                    </div>
                    <button
                      disabled={busy}
                      onClick={() => void act(() => api.deleteMcpServer(s.id))}
                      title="Remove MCP server"
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-rose-500 dark:hover:bg-zinc-800"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <div className="mt-2 flex items-center gap-3 text-[11px]">
                    <label className="flex items-center gap-1.5 text-zinc-500">
                      <input
                        type="checkbox"
                        checked={s.enabled}
                        disabled={busy}
                        onChange={(e) => void act(() => api.upsertMcpServer({ id: s.id, enabled: e.target.checked }))}
                        className="h-3 w-3 accent-indigo-600"
                      />
                      Enabled
                    </label>
                    <label className="flex items-center gap-1.5 text-zinc-500" title="Suspend all of this server's tools while a cloud brain is active">
                      <input
                        type="checkbox"
                        checked={s.localOnly}
                        disabled={busy}
                        onChange={(e) => void act(() => api.upsertMcpServer({ id: s.id, localOnly: e.target.checked }))}
                        className="h-3 w-3 accent-indigo-600"
                      />
                      Local-Only Privacy Lock
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}
          {!mcpOpen ? (
            <button
              disabled={busy}
              onClick={() => setMcpOpen(true)}
              className={`${btnCls} border border-zinc-300 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
            >
              <Plus size={14} /> Add MCP Server
            </button>
          ) : (
            <div className="space-y-2.5 rounded-xl border border-zinc-200 p-3 dark:border-zinc-700">
              <input value={mcpName} onChange={(e) => setMcpName(e.target.value)} placeholder="Name (e.g. Filesystem)" className={inputCls} />
              <select
                value={mcpTransport}
                onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}
                className={inputCls}
              >
                <option value="stdio">stdio (local process)</option>
                <option value="http">HTTP / SSE endpoint</option>
              </select>
              {mcpTransport === "stdio" ? (
                <>
                  <input
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="Command (e.g. npx)"
                    className={`${inputCls} font-mono text-xs`}
                  />
                  <input
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                    placeholder="Args (e.g. -y @modelcontextprotocol/server-filesystem ~/Documents)"
                    className={`${inputCls} font-mono text-xs`}
                  />
                </>
              ) : (
                <input
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="https://server.example.com/mcp"
                  className={`${inputCls} font-mono text-xs`}
                />
              )}
              <label className="flex items-center gap-2 text-xs text-zinc-500" title="Suspend all of this server's tools while a cloud brain is active">
                <input
                  type="checkbox"
                  checked={mcpLocalOnly}
                  onChange={(e) => setMcpLocalOnly(e.target.checked)}
                  className="h-3.5 w-3.5 accent-indigo-600"
                />
                Local-Only Privacy Lock {mcpTransport === "stdio" ? "(recommended for local servers)" : ""}
              </label>
              <div className="flex gap-2">
                <button
                  disabled={busy || !mcpName.trim() || (mcpTransport === "stdio" ? !mcpCommand.trim() : !mcpUrl.trim())}
                  onClick={() => void addMcpServer()}
                  className={`${btnCls} bg-indigo-600 text-white hover:bg-indigo-500`}
                >
                  <Plus size={14} /> Add server
                </button>
                <button onClick={() => setMcpOpen(false)} className={`${btnCls} text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800`}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          <p className="mt-2 text-xs text-zinc-400 dark:text-zinc-600">
            Discovered tools appear as <code className="font-mono">mcp_*</code> in every mode. Servers marked
            Local-Only suspend automatically on a cloud brain — like Local Mac.
          </p>
        </Card>

        {error && <p className="text-sm text-red-500">{error}</p>}
      </div>
    </div>
  );
}
