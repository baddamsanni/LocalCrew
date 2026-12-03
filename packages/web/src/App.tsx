import { useCallback, useEffect, useState } from "react";
import { api, onServerEvent } from "./api";
import { Onboarding } from "./components/Onboarding";
import { Workspace } from "./components/Workspace";
import type {
  AgentMessage,
  DownloadProgress,
  EngineStatus,
  HardwareResponse,
  Task,
} from "./types";

export function App() {
  const [hw, setHw] = useState<HardwareResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("idle");
  const [entered, setEntered] = useState(false);

  const refreshModels = useCallback(async () => {
    const res = await api.models();
    setHw((prev) => (prev ? { ...prev, selection: res.selection, cards: res.cards } : prev));
  }, []);

  useEffect(() => {
    api.hardware().then(setHw).catch((e) => setLoadError(String(e)));
    api.tasks().then((r) => setTasks(r.tasks)).catch(() => undefined);
    api.messages().then((r) => setMessages(r.messages)).catch(() => undefined);

    return onServerEvent((evt) => {
      switch (evt.type) {
        case "download:progress":
          setProgress((p) => ({
            ...p,
            [evt.modelId]: {
              modelId: evt.modelId,
              percent: evt.percent,
              bytesPerSecond: evt.bytesPerSecond,
              downloadedBytes: evt.downloadedBytes,
              totalBytes: evt.totalBytes,
            },
          }));
          break;
        case "download:done":
        case "download:error":
          setProgress((p) => {
            const next = { ...p };
            delete next[evt.modelId];
            return next;
          });
          void refreshModels();
          break;
        case "engine:status":
          setEngineStatus(evt.status);
          if (evt.status === "ready") void refreshModels();
          break;
        case "agent:message":
          setMessages((m) => [...m, evt.message]);
          break;
        case "task:updated":
          setTasks((ts) => {
            const i = ts.findIndex((t) => t.id === evt.task.id);
            if (i === -1) return [evt.task, ...ts];
            const next = [...ts];
            next[i] = evt.task;
            return next;
          });
          break;
      }
    });
  }, [refreshModels]);

  // Auto-transition into the workspace once a model is active.
  const hasActiveModel = hw?.cards.some((c) => c.active) ?? false;
  useEffect(() => {
    if (hasActiveModel) setEntered(true);
  }, [hasActiveModel]);

  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-red-400">Failed to reach localcrew backend: {loadError}</p>
      </div>
    );
  }

  if (!hw) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="animate-pulse text-zinc-400">Detecting hardware…</div>
      </div>
    );
  }

  if (!entered) {
    return (
      <Onboarding
        hw={hw}
        progress={progress}
        activating={engineStatus === "loading" || engineStatus === "preparing"}
        onDownload={(id) => void api.downloadModel(id)}
        onActivate={(id) => void api.switchModel(id)}
        onEnter={() => setEntered(true)}
      />
    );
  }

  return (
    <Workspace
      hw={hw}
      tasks={tasks}
      messages={messages}
      progress={progress}
      engineStatus={engineStatus}
      onSend={(prompt) => void api.chat(prompt)}
      onDownload={(id) => void api.downloadModel(id)}
      onSwitch={(id) => void api.switchModel(id)}
      onUnload={() => void api.unloadModel()}
      onBackToOnboarding={() => setEntered(false)}
    />
  );
}
