import { useState } from "react";
import { api } from "../api";
import { CLOUD_SERVICES, type AppSettings, type CloudService } from "../types";

interface Props {
  settings: AppSettings;
  onClose: () => void;
  onSaved: () => void;
}

export function SettingsModal({ settings, onClose, onSaved }: Props) {
  const [apiKey, setApiKey] = useState("");
  const [service, setService] = useState<CloudService>(settings.openrouter.service);
  const [model, setModel] = useState(settings.openrouter.model);
  const [baseUrl, setBaseUrl] = useState(settings.openrouter.baseUrl);
  const [workspaceDir, setWorkspaceDir] = useState(settings.workspaceDir);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.saveSettings({
        ...(apiKey ? { openrouterApiKey: apiKey } : {}),
        openrouterService: service,
        openrouterModel: model,
        openrouterBaseUrl: baseUrl,
        ...(workspaceDir !== settings.workspaceDir ? { workspaceDir } : {}),
      });
      onSaved();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 shadow-2xl dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-lg font-semibold">Settings</h2>

        <section className="mt-5">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Cloud API</h3>
          <label className="mt-3 block text-sm text-zinc-400">Service</label>
          <select
            value={service}
            onChange={(e) => {
              const s = e.target.value as CloudService;
              setService(s);
              if (s !== "custom" && CLOUD_SERVICES[s].baseUrl) setBaseUrl(CLOUD_SERVICES[s].baseUrl);
            }}
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          >
            {(Object.keys(CLOUD_SERVICES) as CloudService[]).map((s) => (
              <option key={s} value={s}>
                {CLOUD_SERVICES[s].label}
              </option>
            ))}
          </select>
          <label className="mt-3 block text-sm text-zinc-400">
            API key {settings.openrouter.hasKey && <span className="text-zinc-500">(saved {settings.openrouter.keyPreview})</span>}
          </label>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={settings.openrouter.hasKey ? "••••••••" : "sk-or-…"}
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
          <label className="mt-3 block text-sm text-zinc-400">Model ID</label>
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="google/gemma-3-27b-it"
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
          <p className="mt-1 text-xs text-zinc-600">e.g. google/gemma-3-27b-it, anthropic/claude-sonnet-4, openai/gpt-4o</p>
          <label className="mt-3 block text-sm text-zinc-400">Base URL (OpenAI-compatible)</label>
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
        </section>

        <section className="mt-5">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Workspace folder</h3>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="text"
              value={workspaceDir}
              onChange={(e) => setWorkspaceDir(e.target.value)}
              className="flex-1 rounded-lg border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
            <button
              onClick={() => void api.revealWorkspace()}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Reveal
            </button>
          </div>
          <p className="mt-1 text-xs text-zinc-600">Chats + notes are stored here. Changing the path applies on restart.</p>
        </section>

        {error && <p className="mt-4 text-sm text-red-400">{error}</p>}

        <section className="mt-5">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Alerts</h3>
          <BossNotificationToggle />
        </section>

        <div className="mt-6 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-zinc-300 px-4 py-2 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">
            Cancel
          </button>
          <button
            onClick={() => void save()}
            disabled={saving}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium hover:bg-indigo-500 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Desktop-notification preference for Boss Alerts (browser-local setting). */
function BossNotificationToggle() {
  const [enabled, setEnabled] = useState(() => localStorage.getItem("localcrew-boss-notifications") !== "off");
  const [perm, setPerm] = useState(() => (typeof Notification !== "undefined" ? Notification.permission : "unsupported"));
  return (
    <label className="mt-2 flex cursor-pointer items-center justify-between gap-3 text-sm text-zinc-600 dark:text-zinc-300">
      <span>
        Desktop notification when a run stops abnormally
        <span className="block text-[11px] text-zinc-400">
          Boss Alert pings while the tab is in the background{perm === "denied" ? " — blocked by the browser" : ""}
        </span>
      </span>
      <input
        type="checkbox"
        checked={enabled}
        onChange={(e) => {
          const on = e.target.checked;
          setEnabled(on);
          localStorage.setItem("localcrew-boss-notifications", on ? "on" : "off");
          if (on && typeof Notification !== "undefined" && Notification.permission === "default") {
            void Notification.requestPermission().then((p) => setPerm(p));
          }
        }}
        className="h-4 w-4 accent-indigo-600"
      />
    </label>
  );
}
