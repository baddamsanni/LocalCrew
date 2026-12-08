import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import fs from "node:fs";
import { CLOUD_SERVICES, ConfigStore, type AppConfig, type ModelSettings, type ProviderId } from "./config.js";
import { compactNow, estimateTokens, needsCompaction, prepareContext } from "./context.js";
import { AppDb } from "./db.js";
import { Downloader } from "./downloader.js";
import { Engine, defaultContextSize } from "./engine.js";
import { emitEvent, onEvent, type AgentMessagePayload, type ConnectorStatePayload, type TaskPayload } from "./events.js";
import { detectHardware, memoryStats, type HardwareSpecs } from "./hardware.js";
import { getModelById, MODEL_REGISTRY } from "./models.config.js";
import { isModelAllowed, modelCards, selectModels } from "./models.js";
import { openPath, revealPath } from "./openPath.js";
import { AttachmentStore, MAX_UPLOAD_BYTES, type FileCard } from "./attachments.js";
import { expandHome, LocalMacTools, realResolvePath } from "./connectors/localMac.js";
import { buildBossAlert, classifyStop, StallWatchdog, type RunEvidence, type TurnFinishMeta } from "./stopWatchdog.js";
import { sendToLocalDevin } from "./connectors/devinBridge.js";
import { SignedLinkStore } from "./links.js";
import { registerMobileBridgeRoutes, TunnelManager, type MobileBridgeDeps } from "./mcpServer.js";
import { WebBrowserTools } from "./connectors/webBrowser.js";
import { McpClient } from "./connectors/mcp.js";
import { builtinSpecs, ToolRegistry, type ToolSpec } from "./tools/registry.js";
import { runConnectorTurn } from "./connectors/runner.js";
import { TelegramBridge } from "./connectors/telegram.js";
import { runChat, type ActionStep, type CrewEvent } from "./orchestrator/orchestrator.js";
import { getBoardDb } from "./builder/boardDb.js";
import { BuilderEngine } from "./builder/builderEngine.js";
import { listAgents, listPresets, resolveAgent } from "./builder/presets.js";
import type { ChatAgent, Mode } from "./orchestrator/prompts.js";
import { ensureDirs, HOME_DIR, MODELS_DIR } from "./paths.js";
import { LocalBrainIndex } from "./rag/localIndex.js";
import { createLocalEmbedder } from "./rag/embedder.js";
import { SkillStore } from "./skills.js";
import { ProviderManager } from "./providers/manager.js";
import { WorkspaceStore, type SessionMessage } from "./workspace/store.js";

export interface ServerOptions {
  homeDir?: string;
  dbPath?: string;
  modelsDir?: string;
  webRoot?: string;
  /** Actual bound port — used for localhost/mobile bridge URLs when the CLI falls back from 4123. */
  port?: number;
  /** Test hooks — shorten the watchdog/heartbeat timings in integration tests. */
  stallMs?: number;
  heartbeatMs?: number;
}

export interface BuildResult {
  app: FastifyInstance;
  db: AppDb;
  engine: Engine;
  downloader: Downloader;
  providers: ProviderManager;
  workspace: WorkspaceStore;
  config: ConfigStore;
  telegram: TelegramBridge;
  macTools: LocalMacTools;
}

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
  "access-control-allow-origin": "*",
};

export async function buildServer(opts: ServerOptions = {}): Promise<BuildResult> {
  ensureDirs();
  const db = new AppDb(opts.dbPath);
  const engine = new Engine();
  const downloader = new Downloader();
  const config = new ConfigStore(opts.homeDir);
  const workspace = new WorkspaceStore(config.get().workspaceDir);
  const providers = new ProviderManager(config, engine, () => db.getActiveModel()?.id, (id) =>
    (config.get().customModels ?? []).find((c) => c.id === id)?.label ??
    path.basename(id).replace(/\.gguf$/i, "").replace(/[-_]+/g, " "),
  );
  const modelsDir = opts.modelsDir ?? MODELS_DIR;

  let cachedHardware: HardwareSpecs | undefined;
  const hardware = async () => (cachedHardware ??= await detectHardware());
  const tierInput = async () => {
    const h = await hardware();
    return { totalRamGb: h.totalRamGb, isAppleSilicon: h.isAppleSilicon };
  };

  const app = Fastify({ logger: false, maxParamLength: 512 }); // signed /dl tokens embed the file path
  await app.register(fastifyMultipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 4 } });
  const modelsDirPath = (fileName: string) => path.join(modelsDir, fileName);

  // ---- Chat attachments (.pdf/.docx/.txt/.md uploads → read/edit tools) -----
  const attachments = new AttachmentStore({
    uploads: () => path.join(workspace.dir, "uploads"),
    outputs: () => path.join(workspace.dir, "outputs"),
  });
  attachments.rescan(); // restore upload index + text cache across restarts

  // ---- Custom / discovered .gguf models -------------------------------------
  /** Recursively find .gguf files under modelsDir (max depth 4). */
  const discoverGgufs = (dir: string, depth = 0): string[] => {
    if (depth > 4) return [];
    let out: string[] = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out = out.concat(discoverGgufs(full, depth + 1));
      else if (e.isFile() && e.name.toLowerCase().endsWith(".gguf")) out.push(full);
    }
    return out;
  };

  const prettyGgufName = (file: string) =>
    path.basename(file).replace(/\.gguf$/i, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  /**
   * Every non-preset .gguf available to load: auto-discovered files inside
   * modelsDir PLUS user-registered external paths from config.json.
   */
  const customModelEntries = (): Array<{ id: string; label: string; path: string; sizeBytes: number }> => {
    const presetFiles = new Set(MODEL_REGISTRY.map((m) => path.resolve(modelsDirPath(m.fileName))));
    const seen = new Map<string, { id: string; label: string; path: string; sizeBytes: number }>();
    const addDir = (dir: string, topLevelOnly = false) => {
      for (const file of discoverGgufs(dir)) {
        // Top-level mode: only files directly inside `dir`, no recursion.
        if (topLevelOnly && path.dirname(file) !== path.resolve(dir)) continue;
        if (presetFiles.has(path.resolve(file))) continue;
        const id = `local-${crypto.createHash("sha1").update(path.resolve(file)).digest("hex").slice(0, 10)}`;
        seen.set(path.resolve(file), { id, label: prettyGgufName(file), path: file, sizeBytes: fs.statSync(file).size });
      }
    };
    addDir(modelsDir);
    // Top-level ~/Downloads/*.gguf — users often drop GGUFs there.
    addDir(path.join(os.homedir(), "Downloads"), true);
    for (const c of config.get().customModels ?? []) {
      if (!fs.existsSync(c.path)) continue;
      seen.set(path.resolve(c.path), { id: c.id, label: c.label, path: c.path, sizeBytes: c.sizeBytes });
    }
    return [...seen.values()];
  };

  /** Resolve a model id (preset, discovered, or registered) to a .gguf path. */
  const resolveModelPath = (modelId: string): string | undefined => {
    const def = getModelById(modelId);
    if (def) {
      const p = modelsDirPath(def.fileName);
      return fs.existsSync(p) ? p : undefined;
    }
    return customModelEntries().find((e) => e.id === modelId)?.path;
  };

  /** Display label for any model id — preset names, custom labels, or filename. */
  const modelNameFor = (id: string | undefined): string => {
    if (!id) return "none loaded";
    const def = getModelById(id);
    if (def) return def.name;
    return customModelEntries().find((e) => e.id === id)?.label ?? id;
  };

  const modelStatus = async () => {
    const input = await tierInput();
    const installed = new Map(db.listInstalledModels().map((m) => [m.id, m]));
    const activeId = db.getActiveModel()?.id;
    const cards = modelCards(input).map((card) => {
      const diskPath = modelsDirPath(card.fileName);
      const onDisk = fs.existsSync(diskPath) ? diskPath : undefined;
      const row = installed.get(card.id);
      if (onDisk && !row) db.markModelInstalled(card.id, onDisk, fs.statSync(onDisk).size);
      if (!onDisk && row) db.removeModel(card.id);
      return {
        ...card,
        downloaded: Boolean(onDisk),
        path: onDisk,
        downloading: downloader.isDownloading(card.id),
        active: activeId === card.id,
      };
    });
    // Auto-discovered + user-registered .gguf files get their own section.
    for (const e of customModelEntries()) {
      if (!installed.has(e.id)) db.markModelInstalled(e.id, e.path, e.sizeBytes);
      cards.push({
        id: e.id,
        name: e.label,
        paramsB: 0,
        quantization: "GGUF",
        sizeBytes: e.sizeBytes,
        fileName: path.basename(e.path),
        url: "",
        minRamGb: 0,
        description: e.path,
        recommended: false,
        allowed: true,
        downloaded: true,
        path: e.path,
        downloading: downloader.isDownloading(e.id),
        active: activeId === e.id,
        custom: true,
        // n_ctx_train is only known for the currently loaded GGUF.
        trainContextSize: activeId === e.id ? engine.trainContextSize : undefined,
      } as (typeof cards)[number] & { custom: boolean });
    }
    return { selection: selectModels(input), cards };
  };

  const emitProviders = () =>
    emitEvent({ type: "provider:updated", providers: providers.list() });

  // ---- Connectors ---------------------------------------------------------------
  const localBrainActive = () => {
    const local = providers.list().find((p) => p.id === "local");
    return providers.activeId() === "local" && Boolean(local?.ready);
  };

  const localMacActive = () => config.get().connectors.localMac.enabled && localBrainActive();
  const webBrowserEnabled = () => config.get().connectors.webBrowser.enabled;

  const macTools = new LocalMacTools({
    allowedPaths: () => config.get().connectors.localMac.allowedPaths,
    isLocalBrain: localBrainActive,
    sendDocument: async (filePath, caption) => {
      const chatId = config.get().connectors.telegram.allowedChatId;
      if (chatId === undefined) throw new Error("No Telegram chat is paired yet");
      await telegram.sendDocument(chatId, filePath, caption);
    },
    backupDir: () => path.join(workspace.dir, "backups"),
    outputsDir: () => path.join(workspace.dir, "outputs"),
  });

  const webTools = new WebBrowserTools({
    isEnabled: webBrowserEnabled,
    engine: () => config.get().connectors.webBrowser.engine,
    searchApiKey: () => config.get().connectors.webBrowser.searchApiKey,
  });

  // ---- Second Brain: local FTS5 + embedding index over approved folders -----
  const brainIndex = new LocalBrainIndex({
    dbPath: path.join(HOME_DIR, "index", "brain.db"),
    allowedDirs: () => macTools.allowedDirs(),
    createEmbedder: () => createLocalEmbedder(modelsDir),
  });
  const secondBrainEnabled = () => config.get().connectors.localMac.secondBrain !== false;

  /** semantic_search_files tool body — validates folder against the allowlist. */
  const ragSearch = async ({ query, folder, topK }: { query: string; folder?: string; topK?: number }) => {
    if (!secondBrainEnabled()) return { ok: false as const, error: "Second Brain is disabled — enable it in Connectors → Local Mac" };
    if (!query.trim()) return { ok: false as const, error: "query is required" };
    let folderFilter: string | undefined;
    if (folder) {
      const resolved = path.resolve(expandHome(folder));
      if (!macTools.isAllowed(resolved)) {
        return { ok: false as const, error: `Folder is outside the approved folders: ${folder}` };
      }
      folderFilter = resolved;
    }
    const hits = await brainIndex.search(query, { folder: folderFilter, topK });
    if (!hits.length) {
      return { ok: true as const, result: `No relevant passages found for "${query}" in the indexed folders. The index may be empty — try Connectors → Local Mac → Re-index Now.` };
    }
    const body = hits
      .map((h, i) => `[${i + 1}] ${h.filePath} (chunk ${h.chunkIndex}, score ${h.score})\n${h.snippet}`)
      .join("\n\n---\n\n");
    return { ok: true as const, result: body };
  };

  // ---- Skills: shareable Markdown workflow library ---------------------------
  const skillStore = new SkillStore();
  const skillLocked = (requiresLocalBrain: boolean) => requiresLocalBrain && !localBrainActive();

  // ---- Central tool registry (Local Mac + Web Browser + MCP) -----------------
  const registry = new ToolRegistry();
  for (const spec of builtinSpecs({
    mac: macTools,
    web: webTools,
    macEnabled: () => config.get().connectors.localMac.enabled,
    webEnabled: webBrowserEnabled,
    attachments,
    devinHandoff: () => config.get().connectors.localMac.devinHandoff !== false,
    sendToDevin: (a) => sendToLocalDevin({ ...a, isAllowed: (p) => macTools.isAllowed(p) }),
    ragSearch,
    ragEnabled: secondBrainEnabled,
  })) {
    registry.register(spec);
  }

  const pendingApprovals = new Map<string, (ok: boolean) => void>();

  /**
   * Combined tool surface for a chat turn. All built-in + MCP specs live in
   * `registry`; per-turn ctx decides what a cloud brain may see, and whether
   * mutating calls pause on a human approval card.
   */
  const toolsForTurn = (write?: (evt: CrewEvent) => void, runIdRef?: { id: string }, sessionId?: string) => {
    const ctx = {
      localBrain: localBrainActive(),
      sessionId,
      autoApprove: Boolean(config.get().connectors.localMac.autoApprove),
      requestApproval: write
        ? (req: { id: string; tool: string; summary: string; detail: Record<string, unknown> }) =>
            new Promise<boolean>((resolve) => {
              pendingApprovals.set(req.id, (approved) => {
                write({ type: "approval_resolved", runId: runIdRef?.id ?? "", approvalId: req.id, approved });
                resolve(approved);
              });
              write({ type: "approval_required", runId: runIdRef?.id ?? "", approval: req });
            })
        : undefined,
    };
    if (registry.available(ctx).length === 0) return undefined;
    return {
      execute: (call: { name: string; args: Record<string, unknown> }) => registry.execute(call, ctx),
      describeForPrompt: () => registry.describeForPrompt(ctx),
      // Local-Mac prefetch router keys off allowedDirs — only expose it while
      // the local brain is active so cloud brains never fire phantom scans.
      allowedDirs: ctx.localBrain ? () => macTools.allowedDirs() : undefined,
    };
  };

  // ---- Remote Mobile MCP Bridge + signed file links + tunnel ----------------
  const port = opts.port ?? Number(process.env.LOCALCREW_PORT ?? 4123);
  const links = new SignedLinkStore(
    config.get().connectors.mobileBridge.linkSecret,
    (p) => macTools.isAllowed(p),
  );
  const mobileDeps: MobileBridgeDeps = {
    config,
    workspace,
    macTools,
    links,
    provider: () => providers.active(),
    localBrain: localBrainActive,
    localBase: () => `http://localhost:${port}`,
    publicBase: () => {
      const b = config.get().connectors.mobileBridge;
      return b.publicUrl?.replace(/\/+$/, "") || tunnel.status.url;
    },
    sendDocument: async (filePath, caption) => {
      const chatId = config.get().connectors.telegram.allowedChatId;
      if (chatId === undefined) throw new Error("No Telegram chat is paired yet");
      await telegram.sendDocument(chatId, filePath, caption);
    },
    executeTool: (call) =>
      registry.execute(call, {
        localBrain: localBrainActive(),
        autoApprove: Boolean(config.get().connectors.localMac.autoApprove),
        // No human approver on the mobile path — gated tools fail closed.
      }),
    describeTools: () =>
      registry.describeForPrompt({ localBrain: localBrainActive() }),
    log: (m) => console.error(m),
  };
  const tunnel = new TunnelManager(mobileDeps, port);
  registerMobileBridgeRoutes(app, mobileDeps);
  if (config.get().connectors.mobileBridge.enabled) tunnel.start();

  // ---- MCP servers ------------------------------------------------------------
  const mcpClients = new Map<string, McpClient>();
  const mcpToolSpec = (s: NonNullable<AppConfig["mcpServers"]>[number], client: McpClient, t: { name: string; description?: string; inputSchema?: Record<string, unknown> }): ToolSpec => ({
    name: `mcp_${s.id}_${t.name.replace(/\W/g, "_")}`,
    description: `${s.name}: ${t.description ?? t.name}`,
    parametersSchema: t.inputSchema ?? { type: "object" },
    requiresLocalBrain: s.localOnly !== false,
    requiresApproval: false,
    enabled: () => Boolean((config.get().mcpServers ?? []).find((x) => x.id === s.id)?.enabled),
    describeCall: () => `MCP ${s.name}.${t.name}`,
    run: (call) => client.callTool(t.name, call.args),
  });

  const syncMcpServers = () => {
    const servers = config.get().mcpServers ?? [];
    // Drop removed/disabled servers.
    for (const [id, client] of [...mcpClients]) {
      const live = servers.find((s) => s.id === id && s.enabled);
      if (!live) {
        registry.unregisterByPrefix(`mcp_${id}_`);
        void client.dispose();
        mcpClients.delete(id);
      }
    }
    // Connect + discover tools for enabled servers.
    for (const s of servers) {
      if (!s.enabled) continue;
      let client = mcpClients.get(s.id);
      if (!client) {
        client = new McpClient(s);
        mcpClients.set(s.id, client);
      }
      const cl = client;
      void cl
        .listTools()
        .then((tools) => {
          registry.unregisterByPrefix(`mcp_${s.id}_`);
          for (const t of tools) registry.register(mcpToolSpec(s, cl, t));
          emitConnectors();
        })
        .catch((e) => {
          console.error(`[mcp:${s.name}] ${e instanceof Error ? e.message : e}`);
          emitConnectors();
        });
    }
  };

  const connectorState = (): ConnectorStatePayload => {
    const t = config.get().connectors.telegram;
    const m = config.get().connectors.localMac;
    return {
      telegram: {
        enabled: t.enabled,
        running: telegram.isRunning,
        hasToken: Boolean(t.botToken),
        paired: t.allowedChatId !== undefined,
        chatId: t.allowedChatId,
        pairingCode: telegram.pendingPairingCode,
      },
      localMac: {
        enabled: m.enabled,
        active: localMacActive(),
        locked: providers.activeId() !== "local" || !localBrainActive(),
        allowedPaths: m.allowedPaths,
        autoApprove: Boolean(m.autoApprove),
        devinHandoff: m.devinHandoff !== false,
        secondBrain: {
          enabled: m.secondBrain !== false,
          ...(() => {
            const s = brainIndex.status();
            return { indexing: s.indexing, files: s.files, chunks: s.chunks, lastIndexedAt: s.lastIndexedAt, embedder: s.embedder };
          })(),
        },
      },
      mobileBridge: {
        enabled: config.get().connectors.mobileBridge.enabled,
        locked: providers.activeId() !== "local" || !localBrainActive(),
        apiToken: config.get().connectors.mobileBridge.apiToken,
        mcpUrl: `${mobileDeps.publicBase() ?? mobileDeps.localBase()}/mcp`,
        publicUrl: tunnel.status.url ?? config.get().connectors.mobileBridge.publicUrl?.replace(/\/+$/, ""),
        tunnelRunning: tunnel.status.running,
        tunnelError: tunnel.status.error,
        tunnelMode: tunnel.status.mode,
        linkTtlSec: config.get().connectors.mobileBridge.linkTtlSec,
      },
      webBrowser: {
        enabled: config.get().connectors.webBrowser.enabled,
        engine: config.get().connectors.webBrowser.engine,
        hasSearchApiKey: Boolean(config.get().connectors.webBrowser.searchApiKey),
      },
      mcp: {
        servers: (config.get().mcpServers ?? []).map((s) => {
          const c = mcpClients.get(s.id);
          return {
            id: s.id,
            name: s.name,
            transport: s.transport,
            enabled: s.enabled,
            localOnly: s.localOnly !== false,
            connected: c?.status.connected ?? false,
            error: c?.status.error,
            toolCount: registry.countByPrefix(`mcp_${s.id}_`),
          };
        }),
      },
    };
  };

  const emitConnectors = () => emitEvent({ type: "connector:updated", connectors: connectorState() });

  /** Handle a prompt arriving from the paired Telegram chat. */
  async function handleTelegramPrompt(chatId: number, text: string): Promise<string> {
    const provider = providers.active();
    if (!provider.isReady()) return `Crew brain not ready: ${provider.readyHint() ?? "load a model or add an API key"}`;

    const cfg = config.get();
    const sessions = cfg.connectors.telegram.sessions ?? {};
    let session = sessions[String(chatId)] ? workspace.getSession(sessions[String(chatId)]) : undefined;
    if (!session) {
      session = workspace.createSession({
        title: `Telegram: ${text.slice(0, 50)}`,
        provider: provider.id,
        model: provider.modelName,
        mode: "agent",
      });
      config.update({
        connectors: {
          ...cfg.connectors,
          telegram: { ...cfg.connectors.telegram, sessions: { ...sessions, [String(chatId)]: session.id } },
        },
      });
      emitEvent({ type: "chat:saved", session });
    }
    session = workspace.appendMessage(session.id, { role: "user", content: text, ts: new Date().toISOString() })!;

    const ctx = await prepareContext({
      messages: session.messages.slice(0, -1),
      provider,
      cached: session.rollingSummary,
      saveSummary: (s) => workspace.setRollingSummary(session!.id, s),
    });

    const reply = await runConnectorTurn({
      provider,
      history: ctx.messages,
      contextNote: ctx.contextNote,
      prompt: text,
      tools: toolsForTurn(),
      recordAssistant: (content) => {
        const msg = db.addAgentMessage(null, "assistant", content);
        const messageId = crypto.randomUUID();
        emitEvent({ type: "agent:message", message: { ...msg, messageId, sessionId: session!.id } });
        session = workspace.appendMessage(session!.id, {
          id: messageId,
          role: "assistant",
          agent: "assistant",
          content,
          ts: new Date().toISOString(),
          modelUsed: provider.modelName,
        });
      },
    });
    emitEvent({ type: "chat:saved", session: workspace.getSession(session!.id)! });
    return reply || "(empty reply)";
  }

  const telegram = new TelegramBridge({
    getConfig: () => config.get().connectors.telegram,
    updateConfig: (patch) => {
      const c = config.get().connectors;
      config.update({ connectors: { ...c, telegram: { ...c.telegram, ...patch } } });
    },
    onPrompt: (chatId, text) => handleTelegramPrompt(chatId, text),
    onState: emitConnectors,
    log: (m) => console.error(`[telegram] ${m}`),
  });

  // Connect any persisted, enabled MCP servers from a previous run.
  syncMcpServers();


  // ---- SSE (global bus) ------------------------------------------------------
  app.get("/api/events", (req, reply) => {
    reply.raw.writeHead(200, SSE_HEADERS);
    reply.raw.write(`data: ${JSON.stringify({ type: "engine:status", status: engine.isReady ? "ready" : "idle" })}\n\n`);
    const off = onEvent((evt) => reply.raw.write(`data: ${JSON.stringify(evt)}\n\n`));
    const heartbeat = setInterval(() => reply.raw.write(": hb\n\n"), 15000);
    req.raw.on("close", () => {
      off();
      clearInterval(heartbeat);
    });
  });

  // ---- Hardware / models ------------------------------------------------------
  app.get("/api/hardware", async () => ({ ...(await hardware()), ...(await modelStatus()) }));

  // Live RAM snapshot for the top-bar pill — polled every few seconds.
  app.get("/api/hardware/stats", async () => {
    const stats = memoryStats();
    const local = localBrainActive();
    // RSS alone undercounts on Apple Silicon: the GGUF weights sit in Metal
    // GPU buffers outside RSS, so add the loaded model's file/context size.
    let modelGb = 0;
    if (local && engine.activeModelPath) {
      try {
        modelGb = fs.statSync(engine.activeModelPath).size / 1024 ** 3;
      } catch {
        /* path vanished — ignore */
      }
    }
    return {
      totalRamGb: stats.totalRamGb,
      usedRamGb: stats.usedRamGb,
      appRamGb: local ? Math.round((stats.appRamGb + modelGb) * 10) / 10 : 0,
      activeModelLabel: local ? (providers.active().modelName ?? "Local model") : "Cloud API",
    };
  });

  app.get("/api/models", async () => modelStatus());

  app.post<{ Body: { modelId?: string } }>("/api/models/download", async (req, reply) => {
    const modelId = req.body?.modelId;
    const def = modelId ? getModelById(modelId) : undefined;
    if (!def) return reply.code(404).send({ error: `Unknown model: ${modelId}` });
    if (!(await isModelAllowed(await tierInput(), def.id))) {
      return reply.code(403).send({ error: `${def.name} is not available for this hardware tier` });
    }
    if (fs.existsSync(modelsDirPath(def.fileName))) {
      db.markModelInstalled(def.id, modelsDirPath(def.fileName), fs.statSync(modelsDirPath(def.fileName)).size);
      return { ok: true, already: true };
    }
    void downloader
      .download(def, modelsDir)
      .then((r) => db.markModelInstalled(def.id, r.path, r.sizeBytes))
      .catch(() => undefined); // error already emitted over SSE
    return { ok: true, started: true };
  });

  app.post<{ Body: { modelId?: string; force?: boolean } }>("/api/models/switch", async (req, reply) => {
    const modelId = req.body?.modelId;
    if (!modelId) return reply.code(400).send({ error: "modelId required" });
    const modelPath = resolveModelPath(modelId);
    if (!modelPath) return reply.code(404).send({ error: `Unknown or missing model: ${modelId}` });
    if (req.body?.force) await engine.unload();
    await engine.load(modelPath);
    db.markModelInstalled(modelId, modelPath, fs.statSync(modelPath).size);
    db.setActiveModel(modelId);
    emitEvent({ type: "engine:status", status: "ready", modelId });
    emitProviders();
    emitConnectors();
    return { ok: true, active: modelId };
  });

  // ---- Custom .gguf registration --------------------------------------------
  app.post<{ Body: { path?: string; url?: string; label?: string } }>(
    "/api/models/local/register",
    async (req, reply) => {
      const b = req.body ?? {};

      // Direct .gguf URL — download into modelsDir, then register it locally.
      if (b.url) {
        let u: URL;
        try {
          u = new URL(String(b.url));
        } catch {
          return reply.code(400).send({ error: "Invalid URL" });
        }
        if ((u.protocol !== "https:" && u.protocol !== "http:") || !u.pathname.toLowerCase().endsWith(".gguf")) {
          return reply.code(400).send({ error: "URL must be a direct http(s) link to a .gguf file" });
        }
        const fileName = decodeURIComponent(path.basename(u.pathname)) || "custom-model.gguf";
        const id = `custom-${crypto.createHash("sha1").update(u.toString()).digest("hex").slice(0, 10)}`;
        const dest = path.join(modelsDir, fileName);
        const label = b.label?.trim() || prettyGgufName(fileName);
        if (fs.existsSync(dest)) {
          registerCustom({ id, label, path: dest });
          return { ok: true, already: true, id };
        }
        void downloader
          .download(
            { id, name: label, paramsB: 0, quantization: "GGUF", sizeBytes: 0, fileName, url: u.toString(), minRamGb: 0, description: "" },
            modelsDir,
          )
          .then((r) => registerCustom({ id, label, path: r.path }))
          .catch(() => undefined); // error already emitted over SSE
        return { ok: true, started: true, id };
      }

      const p = b.path?.trim();
      if (!p) return reply.code(400).send({ error: "path or url required" });
      const resolved = path.resolve(expandHome(p));
      if (!resolved.toLowerCase().endsWith(".gguf")) {
        return reply.code(400).send({ error: "File must end with .gguf" });
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return reply.code(404).send({ error: `File not found: ${resolved}` });
      }
      try {
        fs.accessSync(resolved, fs.constants.R_OK);
      } catch {
        return reply.code(403).send({ error: `File is not readable: ${resolved}` });
      }
      const id = `custom-${crypto.createHash("sha1").update(resolved).digest("hex").slice(0, 10)}`;
      const label = b.label?.trim() || prettyGgufName(resolved);
      const entry = registerCustom({ id, label, path: resolved });
      return { ok: true, id: entry.id, label: entry.label, sizeBytes: entry.sizeBytes };
    },
  );

  /** Persist a custom model in config + db so it resolves everywhere. */
  function registerCustom(e: { id: string; label: string; path: string }) {
    const stat = fs.statSync(e.path);
    const resolved = path.resolve(e.path);
    const existing = config.get().customModels ?? [];
    const entry = {
      id: existing.find((c) => path.resolve(c.path) === resolved)?.id ?? e.id,
      label: e.label,
      path: resolved,
      sizeBytes: stat.size,
      source: "custom" as const,
    };
    config.update({ customModels: [...existing.filter((c) => path.resolve(c.path) !== resolved && c.id !== entry.id), entry] });

    // Re-key migration: the same file may already exist as an auto-discovered
    // `local-<hash>` id — carry its modelSettings + active pointer over so
    // registering a .gguf never orphans per-model gear settings.
    const autoId = `local-${crypto.createHash("sha1").update(resolved).digest("hex").slice(0, 10)}`;
    if (autoId !== entry.id) {
      const settings = config.get().modelSettings ?? {};
      if (settings[autoId] && !settings[entry.id]) {
        const { [autoId]: migrated, ...rest } = settings;
        config.update({ modelSettings: { ...rest, [entry.id]: migrated } });
      }
      if (db.getActiveModel()?.id === autoId) db.setActiveModel(entry.id);
      db.removeModel(autoId);
    }

    db.markModelInstalled(entry.id, resolved, stat.size);
    emitProviders();
    return entry;
  }

  app.delete<{ Params: { id: string } }>("/api/models/local/:id", async (req, reply) => {
    const id = req.params.id;
    const c = (config.get().customModels ?? []).find((m) => m.id === id);
    if (!c) return reply.code(404).send({ error: "Only registered custom models can be removed" });
    config.update({ customModels: (config.get().customModels ?? []).filter((m) => m.id !== id) });
    if (db.getActiveModel()?.id === id) {
      await engine.unload();
      db.setActiveModel(null);
    }
    db.removeModel(id); // unregisters only — the user's external file is untouched
    emitProviders();
    emitConnectors();
    return { ok: true };
  });

  // Native macOS file picker for .gguf files (System Events → choose file).
  app.post("/api/system/pick-gguf", async (_req, reply) => {
    if (process.platform !== "darwin") {
      return reply.code(501).send({ error: "Native picker is macOS-only — paste a path instead" });
    }
    const run = promisify(execFile);
    try {
      const { stdout } = await run("osascript", [
        "-e",
        'POSIX path of (choose file with prompt "Choose a .gguf model file" of type {"gguf"})',
      ]);
      return { ok: true, path: stdout.trim() };
    } catch {
      return reply.code(499).send({ error: "Picker cancelled" });
    }
  });

  // ---- Per-model inference settings (gear icon sliders) --------------------
  app.get("/api/models/settings", async () => ({ settings: config.get().modelSettings ?? {} }));

  app.post<{
    Body: { modelId?: string; contextSize?: number; maxTokens?: number; temperature?: number; compactAt?: number };
  }>("/api/models/settings", async (req, reply) => {
    const b = req.body ?? {};
    if (!b.modelId) return reply.code(400).send({ error: "modelId required" });
    const patch: ModelSettings = {};
    const CTX_STEPS = [4096, 8192, 16384, 32768, 65536, 131072, 196608, 270336];
    if (b.contextSize !== undefined) {
      if (!CTX_STEPS.includes(b.contextSize)) return reply.code(400).send({ error: "contextSize must be a supported step (4K–264K)" });
      patch.contextSize = b.contextSize;
    }
    if (b.maxTokens !== undefined) {
      if (b.maxTokens < 256 || b.maxTokens > 24576) return reply.code(400).send({ error: "maxTokens must be 256–24576" });
      patch.maxTokens = Math.round(b.maxTokens);
    }
    if (b.temperature !== undefined) {
      if (b.temperature < 0 || b.temperature > 1.5) return reply.code(400).send({ error: "temperature must be 0–1.5" });
      patch.temperature = Math.round(b.temperature * 100) / 100;
    }
    if (b.compactAt !== undefined) {
      if (b.compactAt < 60 || b.compactAt > 95) return reply.code(400).send({ error: "compactAt must be 60–95%" });
      patch.compactAt = Math.round(b.compactAt);
    }
    const cur = config.get().modelSettings ?? {};
    config.update({ modelSettings: { ...cur, [b.modelId]: { ...cur[b.modelId], ...patch } } });
    // Warn (don't reject) when the user picks a context above the model's
    // trained window — the engine clamps at runtime, but they should know.
    const def = getModelById(b.modelId);
    const trainCtx =
      def?.trainContextSize ??
      (providers.activeId() === "local" && engine.activeModelPath && b.modelId === db.getActiveModel()?.id
        ? engine.trainContextSize
        : undefined);
    const warning =
      patch.contextSize !== undefined && trainCtx !== undefined && patch.contextSize > trainCtx
        ? `Context ${patch.contextSize} exceeds this model's trained window (${trainCtx}) — it will be clamped to ${trainCtx} and quality may degrade beyond that.`
        : undefined;
    return { ok: true, settings: config.get().modelSettings[b.modelId], ...(warning ? { warning } : {}) };
  });

  // ---- Live context meter --------------------------------------------------
  /** What the NEXT turn will send: system+tools estimate + history payload. */
  const contextUsage = (sessionId: string) => {
    const session = workspace.getSession(sessionId);
    if (!session) return undefined;
    const key = providers.activeId() === "local" ? db.getActiveModel()?.id : config.get().openrouter.model;
    const s = (key ? config.get().modelSettings?.[key] : undefined) ?? {};
    // Effective context = min(configured, model's trained context) — same
    // clamp the engine applies, so the meter never over-promises.
    const trainCtx =
      providers.activeId() === "local"
        ? (engine.trainContextSize ?? getModelById(key ?? "")?.trainContextSize ?? 131072)
        : undefined;
    const contextSize = trainCtx ? Math.min(s.contextSize ?? defaultContextSize(), trainCtx) : (s.contextSize ?? defaultContextSize());
    const msgs = session.messages.filter((m) => m.kind !== "note");
    const summaryTokens = session.rollingSummary ? Math.ceil(session.rollingSummary.text.length / 4) : 0;
    const historyTokens = needsCompaction(msgs)
      ? estimateTokens(msgs.slice(-8)) + summaryTokens
      : estimateTokens(msgs);
    // Fixed prompt overhead: base system prompt (+ tool contract when live).
    const systemTokens = 350 + (localMacActive() ? 450 : 0) + (webBrowserEnabled() ? 300 : 0);
    const used = historyTokens + systemTokens + 64; // + current-prompt margin
    return {
      usedTokens: used,
      contextSize,
      compactAt: s.compactAt ?? 80,
      breakdown: {
        systemTools: systemTokens + summaryTokens,
        history: historyTokens - summaryTokens,
        headroom: Math.max(0, contextSize - used),
      },
    };
  };

  app.get<{ Params: { sessionId: string } }>("/api/context/:sessionId", async (req, reply) => {
    const usage = contextUsage(req.params.sessionId);
    if (!usage) return reply.code(404).send({ error: "unknown session" });
    return usage;
  });

  app.post<{ Params: { sessionId: string } }>("/api/context/:sessionId/compact", async (req, reply) => {
    const session = workspace.getSession(req.params.sessionId);
    if (!session) return reply.code(404).send({ error: "unknown session" });
    const provider = providers.active();
    if (!provider.isReady()) return reply.code(409).send({ error: provider.readyHint() ?? "provider not ready" });
    const summary = await compactNow({
      messages: session.messages,
      provider,
      cached: session.rollingSummary,
      saveSummary: (s) => workspace.setRollingSummary(session.id, s),
    });
    return { ok: true, summarized: Boolean(summary), usage: contextUsage(session.id) };
  });

  app.post("/api/models/unload", async () => {
    await engine.unload();
    db.setActiveModel(null);
    emitProviders();
    emitConnectors();
    return { ok: true };
  });

  // ---- Providers ---------------------------------------------------------------
  app.get("/api/provider", async () => ({ active: providers.activeId(), providers: providers.list() }));

  app.post<{ Body: { id?: string } }>("/api/provider", async (req, reply) => {
    const id = req.body?.id;
    if (id !== "local" && id !== "openrouter") return reply.code(400).send({ error: "id must be local or openrouter" });
    const list = providers.setActive(id);
    emitProviders();
    emitConnectors(); // Local Mac lock state follows the active brain
    return { ok: true, active: id, providers: list };
  });

  // ---- Settings ------------------------------------------------------------------
  app.get("/api/settings", async () => {
    const cfg = config.get();
    return {
      workspaceDir: workspace.dir,
      provider: cfg.provider,
      openrouter: {
        hasKey: cfg.openrouter.apiKey.trim().length > 0,
        keyPreview: cfg.openrouter.apiKey ? `…${cfg.openrouter.apiKey.slice(-4)}` : "",
        service: cfg.openrouter.service,
        model: cfg.openrouter.model,
        baseUrl: cfg.openrouter.baseUrl,
        models: cfg.openrouter.models,
      },
    };
  });

  app.post<{
    Body: {
      openrouterApiKey?: string;
      openrouterModel?: string;
      openrouterModelAdd?: string;
      openrouterBaseUrl?: string;
      openrouterService?: string;
      openrouterModels?: string[];
      workspaceDir?: string;
    };
  }>("/api/settings", async (req) => {
    const b = req.body ?? {};
    if (
      b.openrouterApiKey !== undefined ||
      b.openrouterModel !== undefined ||
      b.openrouterModelAdd !== undefined ||
      b.openrouterBaseUrl !== undefined ||
      b.openrouterService !== undefined ||
      b.openrouterModels !== undefined
    ) {
      providers.configureOpenRouter({
        ...(b.openrouterApiKey !== undefined ? { apiKey: b.openrouterApiKey.trim() } : {}),
        ...(b.openrouterService !== undefined && b.openrouterService in CLOUD_SERVICES
          ? { service: b.openrouterService as AppConfig["openrouter"]["service"] }
          : {}),
        ...(b.openrouterModelAdd?.trim()
          ? { model: b.openrouterModelAdd.trim() } // saved via configureOpenRouter's models sync
          : b.openrouterModel !== undefined
            ? { model: b.openrouterModel.trim() || "google/gemma-3-27b-it" }
            : {}),
        ...(b.openrouterBaseUrl !== undefined ? { baseUrl: b.openrouterBaseUrl.trim() } : {}),
        ...(Array.isArray(b.openrouterModels)
          ? { models: b.openrouterModels.map((m) => String(m).trim()).filter(Boolean) }
          : {}),
      });
      emitProviders();
    }
    // workspaceDir changes apply on restart (a live move would orphan open files).
    if (b.workspaceDir) config.update({ workspaceDir: b.workspaceDir });
    return { ok: true };
  });

  // ---- Chat sessions ---------------------------------------------------------------
  app.get("/api/chats", async () => ({ sessions: workspace.listSessions() }));

  app.get<{ Params: { id: string } }>("/api/chats/:id", async (req, reply) => {
    const session = workspace.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: "session not found" });
    return { session };
  });

  app.delete<{ Params: { id: string } }>("/api/chats/:id", async (req, reply) => {
    if (!workspace.deleteSession(req.params.id)) return reply.code(404).send({ error: "session not found" });
    emitEvent({ type: "chat:deleted", sessionId: req.params.id });
    return { ok: true };
  });

  // ---- Notes ---------------------------------------------------------------------
  app.get<{ Querystring: { q?: string; tag?: string; date?: string } }>("/api/notes", async (req) => ({
    notes: workspace.listNotes({ q: req.query.q, tag: req.query.tag, date: req.query.date }),
    tags: workspace.allTags(),
    dir: workspace.dir,
  }));

  app.get<{ Params: { file: string } }>("/api/notes/:file", async (req, reply) => {
    const note = workspace.getNote(req.params.file);
    if (!note) return reply.code(404).send({ error: "note not found" });
    return { note };
  });

  app.post("/api/workspace/reveal", async () => {
    openPath(workspace.dir);
    return { ok: true, dir: workspace.dir };
  });

  // ---- Connectors -------------------------------------------------------------------
  app.get("/api/connectors", async () => connectorState());

  // ---- Second Brain (local FTS5 + embedding index) ---------------------------
  app.get("/api/rag/status", async () => ({
    ...brainIndex.status(),
    enabled: secondBrainEnabled(),
    allowedPaths: macTools.allowedDirs(),
  }));

  app.post("/api/rag/reindex", async (req, reply) => {
    if (!secondBrainEnabled()) return reply.code(409).send({ error: "Second Brain is disabled" });
    if (brainIndex.status().indexing) return { ok: true, already: true };
    // Background reindex — status endpoint reports live progress.
    void brainIndex
      .reindex()
      .then(() => emitConnectors())
      .catch((e) => console.error(`[rag] reindex failed: ${e instanceof Error ? e.message : e}`));
    return { ok: true, started: true };
  });

  // ---- Skills: shareable Markdown workflow library ----------------------------
  app.get("/api/skills", async () => ({
    skills: skillStore.list().map((s) => ({ ...s, locked: skillLocked(s.requiresLocalBrain) })),
  }));

  app.post<{
    Body: {
      id?: string;
      title?: string;
      description?: string;
      icon?: string;
      mode?: string;
      requiresLocalBrain?: boolean;
      inputs?: Array<{ name: string; label?: string; type?: string; required?: boolean; default?: string }>;
      prompt?: string;
      markdown?: string;
    };
  }>("/api/skills", async (req, reply) => {
    const b = req.body ?? {};
    const mode = b.mode === "agent" || b.mode === "builder" ? b.mode : "qa";
    try {
      const skill = skillStore.save({
        id: b.id,
        title: b.title,
        description: b.description,
        icon: b.icon,
        mode,
        requiresLocalBrain: b.requiresLocalBrain,
        inputs: b.inputs,
        prompt: b.prompt,
        markdown: b.markdown,
      });
      return { ok: true, skill: { ...skill, locked: skillLocked(skill.requiresLocalBrain) } };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/skills/:id", async (req, reply) => {
    if (!skillStore.remove(req.params.id)) {
      return reply.code(404).send({ error: `No custom skill "${req.params.id}" — built-in skills can't be deleted` });
    }
    return { ok: true };
  });

  app.post<{
    Body: { action?: string; botToken?: string; allowedChatId?: number | null };
  }>("/api/connectors/telegram", async (req, reply) => {
    const b = req.body ?? {};
    const t = config.get().connectors.telegram;
    if (b.action === "disconnect") {
      telegram.stop();
      config.update({ connectors: { ...config.get().connectors, telegram: { ...t, enabled: false } } });
      emitConnectors();
      return { ok: true };
    }
    // connect / update settings
    const botToken = b.botToken?.trim() ?? t.botToken;
    if (!botToken) return reply.code(400).send({ error: "botToken is required (get one from @BotFather)" });
    config.update({
      connectors: {
        ...config.get().connectors,
        telegram: {
          ...t,
          enabled: true,
          botToken,
          ...(b.allowedChatId !== undefined ? { allowedChatId: b.allowedChatId ?? undefined } : {}),
        },
      },
    });
    void telegram.start();
    emitConnectors();
    return { ok: true };
  });

  app.post<{ Body: { enabled?: boolean; allowedPaths?: string[]; autoApprove?: boolean; devinHandoff?: boolean; secondBrain?: boolean } }>(
    "/api/connectors/localmac",
    async (req, reply) => {
      const b = req.body ?? {};
      const m = config.get().connectors.localMac;
      // STRICT GATE: Local Mac tools require an active local GGUF brain.
      if (b.enabled && providers.activeId() !== "local") {
        return reply.code(409).send({
          error:
            "Requires a Local Model — switch your Crew Brain to an installed local GGUF model so your Mac files never leave your computer",
        });
      }
      if (b.enabled && !localBrainActive()) {
        return reply.code(409).send({ error: "Load a local .gguf model first (Crew Brain → Local Model)" });
      }
      const allowedPaths = Array.isArray(b.allowedPaths)
        ? b.allowedPaths.map((p) => path.resolve(expandHome(String(p)))).filter(Boolean)
        : m.allowedPaths;
      config.update({
        connectors: {
          ...config.get().connectors,
          localMac: {
            enabled: b.enabled ?? m.enabled,
            allowedPaths: allowedPaths.length ? allowedPaths : m.allowedPaths,
            autoApprove: typeof b.autoApprove === "boolean" ? b.autoApprove : m.autoApprove,
            devinHandoff: typeof b.devinHandoff === "boolean" ? b.devinHandoff : m.devinHandoff !== false,
            secondBrain: typeof b.secondBrain === "boolean" ? b.secondBrain : m.secondBrain !== false,
          },
        },
      });
      emitConnectors();
      return { ok: true };
    },
  );

  app.post<{
    Body: {
      enabled?: boolean;
      publicUrl?: string | null;
      useTunnel?: boolean;
      tunnelToken?: string | null;
      linkTtlSec?: number;
      regenerateToken?: boolean;
    };
  }>("/api/connectors/mobilebridge", async (req) => {
    const b = req.body ?? {};
    const mb = config.get().connectors.mobileBridge;
    const next = {
      ...mb,
      enabled: b.enabled ?? mb.enabled,
      linkTtlSec:
        typeof b.linkTtlSec === "number" && b.linkTtlSec >= 30 && b.linkTtlSec <= 86_400
          ? Math.floor(b.linkTtlSec)
          : mb.linkTtlSec,
      useTunnel: typeof b.useTunnel === "boolean" ? b.useTunnel : mb.useTunnel,
      ...(b.publicUrl !== undefined ? { publicUrl: b.publicUrl?.trim() || undefined } : {}),
      ...(b.tunnelToken !== undefined ? { tunnelToken: b.tunnelToken?.trim() || undefined } : {}),
      ...(b.regenerateToken ? { apiToken: `lc_mcp_${crypto.randomBytes(24).toString("base64url")}` } : {}),
    };
    config.update({ connectors: { ...config.get().connectors, mobileBridge: next } });
    if (next.enabled) tunnel.start();
    else tunnel.stop();
    emitConnectors();
    return { ok: true };
  });

  app.post<{ Body: { enabled?: boolean; engine?: string; searchApiKey?: string | null } }>(
    "/api/connectors/webbrowser",
    async (req, reply) => {
      const b = req.body ?? {};
      const w = config.get().connectors.webBrowser;
      const engine = b.engine === "headless" ? "headless" : b.engine === "auto" ? "auto" : w.engine;
      config.update({
        connectors: {
          ...config.get().connectors,
          webBrowser: {
            enabled: b.enabled ?? w.enabled,
            engine,
            ...(b.searchApiKey !== undefined ? { searchApiKey: b.searchApiKey?.trim() || undefined } : {}),
          },
        },
      });
    emitConnectors();
    return { ok: true };
  });

  // ---- MCP servers ------------------------------------------------------------------
  app.post<{
    Body: {
      id?: string;
      name?: string;
      transport?: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      enabled?: boolean;
      localOnly?: boolean;
    };
  }>("/api/connectors/mcp", async (req, reply) => {
    const b = req.body ?? {};
    const servers = [...(config.get().mcpServers ?? [])];
    const transport: "stdio" | "http" = b.transport === "http" ? "http" : "stdio";

    if (b.id) {
      // Update an existing server.
      const i = servers.findIndex((s) => s.id === b.id);
      if (i === -1) return reply.code(404).send({ error: "MCP server not found" });
      servers[i] = {
        ...servers[i],
        ...(b.name !== undefined ? { name: String(b.name) } : {}),
        ...(b.command !== undefined ? { command: String(b.command) } : {}),
        ...(b.args !== undefined ? { args: b.args.map(String) } : {}),
        ...(b.env !== undefined ? { env: b.env } : {}),
        ...(b.url !== undefined ? { url: String(b.url) } : {}),
        ...(b.enabled !== undefined ? { enabled: Boolean(b.enabled) } : {}),
        ...(b.localOnly !== undefined ? { localOnly: Boolean(b.localOnly) } : {}),
      };
      config.update({ mcpServers: servers });
      syncMcpServers();
      emitConnectors();
      return { ok: true, server: servers[i] };
    }

    // Add a new server.
    const name = String(b.name ?? "").trim();
    if (!name) return reply.code(400).send({ error: "name is required" });
    if (transport === "stdio" && !b.command?.trim()) return reply.code(400).send({ error: "command is required for stdio servers" });
    if (transport === "http" && !b.url?.trim()) return reply.code(400).send({ error: "url is required for http servers" });
    const server = {
      id: `mcp-${crypto.randomUUID().slice(0, 8)}`,
      name,
      transport,
      command: b.command?.trim(),
      args: Array.isArray(b.args) ? b.args.map(String) : undefined,
      env: b.env && typeof b.env === "object" ? b.env : undefined,
      url: b.url?.trim(),
      enabled: b.enabled !== false,
      localOnly: b.localOnly ?? transport === "stdio",
    };
    servers.push(server);
    config.update({ mcpServers: servers });
    syncMcpServers();
    emitConnectors();
    return { ok: true, server };
  });

  app.delete<{ Params: { id: string } }>("/api/connectors/mcp/:id", async (req, reply) => {
    const servers = config.get().mcpServers ?? [];
    const next = servers.filter((s) => s.id !== req.params.id);
    if (next.length === servers.length) return reply.code(404).send({ error: "MCP server not found" });
    config.update({ mcpServers: next });
    syncMcpServers();
    emitConnectors();
    return { ok: true };
  });

  // ---- Human-in-the-loop tool approvals ----------------------------------------------
  app.post<{ Params: { id: string }; Body: { approved?: boolean } }>("/api/approvals/:id", async (req, reply) => {
    const resolve = pendingApprovals.get(req.params.id);
    if (!resolve) return reply.code(404).send({ error: "approval not found or already resolved" });
    pendingApprovals.delete(req.params.id);
    const approved = req.body?.approved !== false;
    emitEvent({ type: "approval:resolved", approvalId: req.params.id, approved });
    resolve(approved);
    return { ok: true };
  });

  // ---- Preview & Diff helpers ----------------------------------------------------------
  app.post<{ Body: { path?: string } }>("/api/system/reveal-file", async (req, reply) => {
    const p = req.body?.path?.trim();
    if (!p) return reply.code(400).send({ error: "path is required" });
    const resolved = path.resolve(expandHome(p));
    if (!macTools.isAllowed(resolved)) {
      return reply.code(403).send({ error: "Path is outside the approved folders" });
    }
    if (!fs.existsSync(resolved)) return reply.code(404).send({ error: "file not found" });
    revealPath(resolved);
    return { ok: true };
  });

  app.post<{ Body: { path?: string } }>("/api/system/open", async (req, reply) => {
    const target = req.body?.path ? expandHome(String(req.body.path)) : "";
    if (!target || !fs.existsSync(target)) return reply.code(404).send({ error: "file not found" });
    // isAllowed realpaths both sides — symlinks/`..` can't escape the allowlist.
    if (!macTools.isAllowed(target)) {
      return reply.code(403).send({ error: "Path is outside the approved folders" });
    }
    openPath(target);
    return { ok: true };
  });

  app.post<{ Body: { path?: string; backup?: string } }>("/api/docx/restore", async (req, reply) => {
    const target = req.body?.path ? path.resolve(expandHome(String(req.body.path))) : "";
    if (!target) return reply.code(400).send({ error: "path is required" });
    // The restore TARGET is an arbitrary-path write — it must live inside the
    // approved folders, same boundary as every other local-file endpoint.
    if (!macTools.isAllowed(target)) {
      return reply.code(403).send({ error: "Path is outside the approved folders" });
    }
    const backupsDir = path.join(workspace.dir, "backups");
    let backup = req.body?.backup ? expandHome(String(req.body.backup)) : "";
    if (!backup) {
      // Newest backup for this basename: <iso-timestamp>-<basename>
      const match = fs.existsSync(backupsDir)
        ? fs
            .readdirSync(backupsDir)
            .filter((f) => f.endsWith(`-${path.basename(target)}`))
            .sort()
            .pop()
        : undefined;
      if (!match) return reply.code(404).send({ error: "no backup found for this file" });
      backup = path.join(backupsDir, match);
    }
    // Refuse to reach outside workspace/backups for the source file —
    // realpath'd so a symlink planted inside backups/ can't escape either.
    const resolvedBackup = realResolvePath(backup);
    const realBackupsDir = realResolvePath(backupsDir);
    if (resolvedBackup !== realBackupsDir && !resolvedBackup.startsWith(realBackupsDir + path.sep)) {
      return reply.code(403).send({ error: "backup must live inside workspace/backups" });
    }
    if (!fs.existsSync(resolvedBackup)) return reply.code(404).send({ error: "backup file not found" });
    fs.copyFileSync(resolvedBackup, target);
    return { ok: true, restoredFrom: resolvedBackup };
  });

  // ---- Tasks / agents ---------------------------------------------------------------
  app.get("/api/tasks", async () => ({ tasks: db.listTasks() }));

  app.patch<{ Params: { id: string }; Body: { status?: string } }>("/api/tasks/:id", async (req, reply) => {
    const id = Number(req.params.id);
    const status = req.body?.status;
    if (!["queued", "running", "waiting", "done", "failed"].includes(status ?? "")) {
      return reply.code(400).send({ error: "invalid status" });
    }
    const task = db.updateTaskStatus(id, status as TaskPayload["status"]);
    if (!task) return reply.code(404).send({ error: "task not found" });
    emitEvent({ type: "task:updated", task });
    return { task };
  });

  app.get<{ Querystring: { taskId?: string } }>("/api/messages", async (req) => {
    const taskId = req.query.taskId ? Number(req.query.taskId) : undefined;
    return { messages: db.listAgentMessages(taskId) };
  });

  /**
   * Multipart upload of a document attached to the chat (.pdf/.docx/.txt/.md,
   * ≤25 MB). The original lands in workspace/uploads; extracted text is cached
   * for read_attached_document / edit_attached_document.
   */
  app.post("/api/chat/upload", async (req, reply) => {
    const file = await req.file();
    if (!file) {
      reply.code(400);
      return reply.send({ error: "no file in the multipart body" });
    }
    let buf: Buffer;
    try {
      buf = await file.toBuffer();
    } catch {
      reply.code(413);
      return reply.send({ error: `File too large — max ${MAX_UPLOAD_BYTES / 1024 ** 2} MB` });
    }
    try {
      const att = await attachments.save(buf, file.filename, file.mimetype);
      return {
        attachmentId: att.id,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        pageCount: att.pageCount,
        previewSnippet: att.previewSnippet,
      };
    } catch (e) {
      reply.code(400);
      return reply.send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  /**
   * Realpath-sandboxed file serving. `..` traversal and symlink escapes are
   * rejected with 403; missing files 404. Files may live in workspace/outputs
   * (generated) or workspace/uploads (originals, for before/after preview).
   */
  const resolveWorkspaceFile = (
    fileId: string,
  ): { abs: string; error?: undefined } | { abs?: undefined; error: { code: number; message: string } } => {
    if (!fileId || /[\0]/.test(fileId)) return { error: { code: 403, message: "forbidden" } };
    const candidates = [path.join(workspace.dir, "outputs"), path.join(workspace.dir, "uploads")];
    for (const dir of candidates) {
      const lexical = path.resolve(dir, fileId);
      if (!lexical.startsWith(path.resolve(dir) + path.sep)) continue; // traversal — try nothing
      if (!fs.existsSync(lexical)) continue;
      const real = realResolvePath(lexical);
      const realDir = realResolvePath(dir);
      if (!real.startsWith(realDir + path.sep)) {
        return { error: { code: 403, message: "forbidden — path escapes the workspace sandbox" } };
      }
      if (!fs.statSync(real).isFile()) continue;
      return { abs: real };
    }
    if (fileId.includes("..")) return { error: { code: 403, message: "forbidden — traversal rejected" } };
    return { error: { code: 404, message: "file not found" } };
  };

  const mimeFor = (name: string) =>
    name.endsWith(".pdf")
      ? "application/pdf"
      : name.endsWith(".docx")
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : name.endsWith(".txt") || name.endsWith(".md")
          ? "text/plain; charset=utf-8"
          : "application/octet-stream";

  /** Serve a generated file (workspace/outputs) as a browser download. */
  app.get<{ Params: { fileId: string } }>("/api/files/download/:fileId", async (req, reply) => {
    const hit = resolveWorkspaceFile(req.params.fileId);
    if (!hit.abs) {
      const err = hit.error ?? { code: 404, message: "file not found" };
      reply.code(err.code);
      return reply.send({ error: err.message });
    }
    const name = path.basename(hit.abs);
    reply.raw.writeHead(200, {
      "content-type": mimeFor(name),
      "content-length": fs.statSync(hit.abs).size,
      "content-disposition": `attachment; filename="${name.replace(/"/g, "")}"`,
    });
    fs.createReadStream(hit.abs).pipe(reply.raw);
    return reply;
  });

  /** Inline preview (PDF before/after viewer, text diffs) — same sandbox, no attachment disposition. */
  app.get<{ Params: { fileId: string } }>("/api/files/preview/:fileId", async (req, reply) => {
    const hit = resolveWorkspaceFile(req.params.fileId);
    if (!hit.abs) {
      const err = hit.error ?? { code: 404, message: "file not found" };
      reply.code(err.code);
      return reply.send({ error: err.message });
    }
    const name = path.basename(hit.abs);
    reply.raw.writeHead(200, {
      "content-type": mimeFor(name),
      "content-length": fs.statSync(hit.abs).size,
      "content-disposition": `inline; filename="${name.replace(/"/g, "")}"`,
    });
    fs.createReadStream(hit.abs).pipe(reply.raw);
    return reply;
  });

  // ---- Builder: durable team board (Clawboo-style studio) -----------------------

  /** Push a fresh board snapshot onto the global SSE bus. */
  const emitBuilderUpdate = (missionId: string) => {
    const snap = getBoardDb().board(missionId);
    if (snap) emitEvent({ type: "builder:update", missionId, board: snap });
  };

  app.get("/api/builder/presets", async () => ({ presets: listPresets() }));

  app.get("/api/builder/agents", async () => ({
    agents: listAgents().map((a) => ({
      id: a.id,
      presetId: a.presetId,
      role: a.role,
      label: a.label,
      blurb: a.blurb,
      tools: a.tools,
      systemPrompt: a.systemPrompt,
      defaultPrompt: a.prompt,
      custom: a.systemPrompt !== a.prompt,
    })),
  }));

  app.put<{ Params: { agentId: string }; Body: { prompt?: string } }>(
    "/api/builder/agents/:agentId",
    async (req, reply) => {
      const agent = resolveAgent(req.params.agentId);
      if (!agent) return reply.code(404).send({ error: `Unknown builder agent "${req.params.agentId}"` });
      const prompt = req.body?.prompt?.trim();
      if (!prompt) return reply.code(400).send({ error: "prompt is required" });
      getBoardDb().setAgentPrompt(agent.id, prompt.slice(0, 8000));
      return { ok: true, agent: { id: agent.id, systemPrompt: prompt } };
    },
  );

  /** 1-on-1 chat with a teammate — pure model turn under that agent's persona. */
  app.post<{ Params: { agentId: string }; Body: { message?: string } }>(
    "/api/builder/agents/:agentId/chat",
    async (req, reply) => {
      const agent = resolveAgent(req.params.agentId);
      if (!agent) return reply.code(404).send({ error: `Unknown builder agent "${req.params.agentId}"` });
      const message = req.body?.message?.trim();
      if (!message) return reply.code(400).send({ error: "message is required" });
      const provider = providers.active();
      if (!provider.isReady()) {
        return reply.code(409).send({ error: provider.readyHint() ?? "Active provider is not ready" });
      }
      const today = new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
      const text = await provider.generateTurn({
        systemPrompt: `${agent.systemPrompt}\n\nCurrent date: ${today}. You are chatting 1-on-1 with the user about your role on the team — answer directly and concisely.`,
        messages: [{ role: "user", content: message }],
        maxTokens: 1024,
      });
      return { reply: text };
    },
  );

  app.get("/api/builder/missions", async () => ({ missions: getBoardDb().listMissions() }));

  app.get<{ Params: { id: string } }>("/api/builder/missions/:id/board", async (req, reply) => {
    const board = getBoardDb().board(req.params.id);
    if (!board) return reply.code(404).send({ error: "mission not found" });
    return { board };
  });

  /** Resolve a needs_you card: retry → back to backlog; approve/override → done. */
  app.post<{ Params: { id: string }; Body: { action?: string } }>(
    "/api/builder/tasks/:id/override",
    async (req, reply) => {
      const board = getBoardDb();
      const task = board.getTask(req.params.id);
      if (!task) return reply.code(404).send({ error: "task not found" });
      if (task.status !== "needs_you") {
        return reply.code(409).send({ error: `Task is "${task.status}" — only needs_you cards can be overridden` });
      }
      const action = req.body?.action ?? "";
      if (action === "retry") {
        board.updateTask(task.id, { status: "backlog", claimedBy: null });
        board.addEvent({ missionId: task.missionId, taskId: task.id, agent: "user", type: "user_retry" });
      } else if (action === "approve" || action === "override") {
        board.transitionTask(task.id, "needs_you", "done", {
          verifyResult: action === "approve" ? "Approved by user" : "Overridden by user — verification bypassed",
        });
        board.addEvent({ missionId: task.missionId, taskId: task.id, agent: "user", type: `user_${action}` });
      } else {
        return reply.code(400).send({ error: 'action must be "retry", "approve" or "override"' });
      }
      // Mission completes when every card is done.
      const tasks = board.listTasks(task.missionId);
      if (tasks.every((t) => t.status === "done") && tasks.length) {
        board.updateMission(task.missionId, { status: "done" });
      } else if (board.getMission(task.missionId)?.status === "needs_you" && !tasks.some((t) => t.status === "needs_you")) {
        board.updateMission(task.missionId, { status: "active" });
      }
      emitBuilderUpdate(task.missionId);
      return { ok: true, task: board.getTask(task.id), board: board.board(task.missionId) };
    },
  );

  /** Resume a paused/needs_you mission — runs in the background, board SSE keeps UI live. */
  app.post<{ Params: { id: string }; Body: { tokenBudget?: number } }>(
    "/api/builder/missions/:id/resume",
    async (req, reply) => {
      const board = getBoardDb();
      const mission = board.getMission(req.params.id);
      if (!mission) return reply.code(404).send({ error: "mission not found" });
      const provider = providers.active();
      if (!provider.isReady()) {
        return reply.code(409).send({ error: provider.readyHint() ?? "Active provider is not ready" });
      }
      const b = req.body ?? {};
      if (typeof b.tokenBudget === "number" && b.tokenBudget > 0) {
        board.updateMission(mission.id, { tokenBudget: Math.floor(b.tokenBudget) });
      }
      const runIdRef = { id: `resume-${Date.now()}` };
      const engine = new BuilderEngine({
        provider,
        runId: runIdRef.id,
        emit: (evt) => {
          if (evt.type === "board_update") emitBuilderUpdate(evt.missionId);
        },
        tools: toolsForTurn(undefined, runIdRef),
        allowVerifyCmd: localBrainActive(),
      });
      void engine
        .resume(mission.id)
        .catch((e) => console.error("[builder] resume failed:", e))
        .finally(() => emitBuilderUpdate(mission.id));
      return { ok: true, missionId: mission.id };
    },
  );

  /**
   * Runs one lifecycle mode. The response itself is an SSE stream of
   * run-scoped events (run status, main-chat tokens, sub-agent events for
   * builder mode, run:done); durable artifacts (agent messages, task updates,
   * chat sessions, notes) go over the global /api/events bus.
   */
  app.post<{ Body: { prompt?: string; sessionId?: string; mode?: string; attachmentIds?: string[]; teamPreset?: string; tokenBudget?: number } }>(
    "/api/chat/stream",
    async (req, reply) => {
    const prompt = req.body?.prompt?.trim();
    const mode: Mode = req.body?.mode === "qa" || req.body?.mode === "agent" || req.body?.mode === "builder" ? req.body.mode : "qa";
    if (!prompt) {
      reply.code(400);
      return reply.send({ error: "prompt is required" });
    }
    if (!providers.active().isReady()) {
      reply.code(409);
      return reply.send({ error: providers.active().readyHint() ?? "Active provider is not ready" });
    }

    // Resolve or create the chat session.
    let session = req.body?.sessionId ? workspace.getSession(req.body.sessionId) : undefined;
    if (req.body?.sessionId && !session) {
      reply.code(404);
      return reply.send({ error: "session not found" });
    }
    const provider = providers.active();
    if (!session) {
      session = workspace.createSession({ title: prompt, provider: provider.id, model: provider.modelName, mode });
      emitEvent({ type: "chat:saved", session });
    }
    workspace.setMode(session.id, mode);

    // Link uploaded documents to this session so the attachment tools unlock.
    const attached = Array.isArray(req.body?.attachmentIds)
      ? attachments.bindSession(req.body.attachmentIds, session.id)
      : [];

    // Q&A stays task-free — it's just conversation.
    const task = mode === "qa" ? undefined : db.createTask(prompt.slice(0, 140));
    if (task) {
      emitEvent({ type: "task:updated", task });
      const running = db.updateTaskStatus(task.id, "running");
      if (running) emitEvent({ type: "task:updated", task: running });
    }

    // Output-file cards produced during the run — attached to the next
    // recorded assistant message so downloads persist in the chat JSON.
    const pendingFiles: FileCard[] = [];

    // Thinking & Actions drawer state — step timeline + reasoning log that
    // persists onto the assistant message for post-hoc inspection.
    const actionSteps: ActionStep[] = [];
    const openSteps = new Map<string, number>(); // stepId -> actionSteps index
    const stepStart = new Map<string, number>();
    let thinkingLog = "";
    let stepSeq = 0;

    const say = (agent: ChatAgent, content: string) => {
      // Skip empty turns (e.g. Stop pressed before the first token).
      if (!content.trim() && pendingFiles.length === 0) return;
      const msg = db.addAgentMessage(task?.id ?? null, agent, content);
      const messageId = crypto.randomUUID();
      lastAssistantText = content;
      lastAssistantMessageId = messageId;
      const files = pendingFiles.length ? pendingFiles.splice(0) : undefined;
      const steps = actionSteps.length ? [...actionSteps] : undefined;
      const thoughts = thinkingLog || undefined;
      emitEvent({ type: "agent:message", message: { ...msg, messageId, sessionId: session!.id } });
      workspace.appendMessage(session!.id, {
        id: messageId,
        role: "assistant",
        agent,
        content,
        ts: new Date().toISOString(),
        modelUsed: provider.modelName,
        files,
        actionSteps: steps,
        thinkingLog: thoughts,
        ...(abort.signal.aborted ? { stopped: true } : {}),
      } satisfies SessionMessage);
    };

    workspace.appendMessage(session.id, {
      id: crypto.randomUUID(),
      role: "user",
      content: prompt,
      ts: new Date().toISOString(),
      attachments: attached.length
        ? attached.map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes, mimeType: a.mimeType }))
        : undefined,
    });

    // Hijack: this endpoint owns the raw socket for the whole SSE lifetime —
    // fastify must not try to finalize/serialize the response itself.
    reply.hijack();
    reply.raw.writeHead(200, SSE_HEADERS);
    // Long local 12B/26B runs must never be dropped by idle socket timeouts,
    // and proxies/monitors get a liveness signal every 10s.
    req.raw.setTimeout?.(0);
    reply.raw.setTimeout?.(0);
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(": heartbeat\n\n");
    }, opts.heartbeatMs ?? 10_000);
    heartbeat.unref();

    // Stop button / tab close — abort every model turn immediately and stop
    // writing to the dead socket. NB: the disconnect signal is the RESPONSE
    // 'close' — req 'close' fires when the request body finishes, which would
    // kill every run instantly.
    const abort = new AbortController();
    const dead = () => reply.raw.destroyed || reply.raw.writableEnded;
    reply.raw.on("close", () => abort.abort());

    // ---- Boss Alert watchdog state: evidence collected across the whole run --
    const watchdogEvidence: RunEvidence = { userAborted: false };
    let lastFinishMeta: TurnFinishMeta | undefined;
    let lastAssistantText = "";
    let lastAssistantMessageId: string | undefined;
    let verificationFailures = 0;
    let missionTerminalStatus: string | undefined;
    const stallDog = new StallWatchdog({
      stallMs: opts.stallMs ?? 30_000,
      onStall: () => {
        watchdogEvidence.stalled = true;
        abort.abort();
      },
    });
    // Buffer the crew's run:done so we can attach noteFile before sending one
    // consolidated completion event.
    let pendingDone: CrewEvent | undefined;
    const runIdRef = { id: "" };
    const send = (evt: CrewEvent) => {
      if (!dead()) reply.raw.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    };
    /** Upsert a timeline step + stream it to the Thinking & Actions drawer. */
    const emitStep = (step: ActionStep, agent?: ChatAgent) => {
      const i = openSteps.get(step.stepId);
      if (step.state === "running") {
        if (i === undefined) {
          openSteps.set(step.stepId, actionSteps.length);
          stepStart.set(step.stepId, Date.now());
          actionSteps.push(step);
        }
      } else if (i !== undefined) {
        const prev = actionSteps[i];
        step.durationMs = step.durationMs ?? Date.now() - (stepStart.get(step.stepId) ?? Date.now());
        // Closing events carry just stepId+state — keep the original fields.
        actionSteps[i] = { ...prev, ...step, title: step.title || prev.title };
        step = actionSteps[i];
        openSteps.delete(step.stepId);
      } else {
        // Instant done/error step (e.g. "Used X" summaries) — record it.
        actionSteps.push(step);
      }
      send({ type: "status", runId: runIdRef.id, agent, step });
    };
    /** A new running step — closes the previous generic run:status step. */
    let lastStatusStepId: string | undefined;
    const openStep = (title: string, tool?: string, stepId?: string) => {
      if (lastStatusStepId) emitStep({ stepId: lastStatusStepId, title: "", state: "done" });
      const id = stepId ?? `step-${++stepSeq}`;
      lastStatusStepId = stepId ? lastStatusStepId : id;
      emitStep({ stepId: id, title, toolName: tool, state: "running" });
    };
    const write = (evt: CrewEvent) => {
      stallDog.beat();
      if (evt.type === "verification_result" && !evt.passed) verificationFailures++;
      if (evt.type === "board_update") {
        missionTerminalStatus = evt.board.mission.status;
        if (evt.board.mission.status === "paused") watchdogEvidence.hitBudgetOrStepLimit = true;
      }
      if (evt.type === "run:status" && /budget (exhausted|exceeded)|auto-paused/i.test(evt.label)) watchdogEvidence.hitBudgetOrStepLimit = true;
      if (evt.runId) runIdRef.id = evt.runId;
      if (evt.type === "file_ready") {
        pendingFiles.push(evt.file);
        emitStep({ stepId: `file-${evt.file.fileId}`, title: `Produced ${evt.file.filename}`, state: "done", durationMs: 0 });
      }
      if (evt.type === "thinking") thinkingLog += evt.delta;
      if (evt.type === "run:status") {
        // "Used X" labels are completion summaries — land as instant done
        // steps instead of lingering as "running" until the next step.
        if (evt.label.startsWith("Used ")) {
          if (lastStatusStepId) emitStep({ stepId: lastStatusStepId, title: "", state: "done" });
          lastStatusStepId = undefined;
          emitStep({ stepId: `step-${++stepSeq}`, title: evt.label, toolName: evt.tool, state: "done", durationMs: 0 });
        } else openStep(evt.label, evt.tool);
      }
      if (evt.type === "subagent_assigned")
        emitStep({ stepId: `sub-${evt.subagent}`, title: `Sub-agent ${evt.subagent}`, detail: evt.title, state: "running" }, "builder");
      if (evt.type === "subagent_done")
        emitStep({ stepId: `sub-${evt.subagent}`, title: "", state: "done" });
      if (evt.type === "approval_required")
        emitStep({ stepId: `approval-${evt.approval.id}`, title: "Awaiting your approval", detail: evt.approval.summary, toolName: evt.approval.tool, state: "running" });
      if (evt.type === "approval_resolved")
        emitStep({ stepId: `approval-${evt.approvalId}`, title: "", state: evt.approved ? "done" : "error" });
      if (evt.type === "run:done") {
        pendingDone = evt;
        // Close anything still open so the persisted timeline ends cleanly.
        for (const stepId of [...openSteps.keys()])
          emitStep({ stepId, title: "", state: evt.outcome === "error" ? "error" : "done" });
        return;
      }
      send(evt);
    };

    const ctx = await prepareContext({
      messages: session.messages,
      provider,
      cached: session.rollingSummary,
      saveSummary: (s) => workspace.setRollingSummary(session!.id, s),
    });

    /** Emit a Boss Alert onto the stream + persist it on the assistant message
     *  + forward to Telegram for Builder missions (spec: never stop silently). */
    const emitBossAlert = (alert: import("./stopWatchdog.js").BossAlert) => {
      send({ type: "boss_alert", runId: runIdRef.id, alert });
      if (lastAssistantMessageId) {
        workspace.updateMessage(session.id, lastAssistantMessageId, { stopReason: alert.stopReason, bossAlert: alert });
      } else {
        // No assistant message survived — record the alert as a system message
        // so the reason is visible after reload regardless.
        workspace.appendMessage(session.id, {
          id: crypto.randomUUID(),
          role: "assistant",
          agent: "system",
          content: alert.headline,
          ts: new Date().toISOString(),
          stopReason: alert.stopReason,
          bossAlert: alert,
        });
      }
      emitEvent({ type: "chat:saved", session: workspace.getSession(session.id)! });
      // Telegram forward — only for Builder missions / long tasks when paired.
      const tcfg = config.get().connectors.telegram;
      if (mode === "builder" && tcfg.enabled && tcfg.allowedChatId !== undefined && telegram.isRunning) {
        void telegram
          .sendMessage(tcfg.allowedChatId, `LocalCrew — ${alert.headline}\n\n${alert.detail.slice(0, 300)}`)
          .catch(() => undefined);
      }
    };

    let runError: Error | undefined;
    try {
      stallDog.start();
      const result = await runChat({
        sessionId: session.id,
        onTurnFinish: (meta) => {
          lastFinishMeta = meta;
        },
        taskId: task?.id,
        prompt,
        mode,
        history: ctx.messages,
        contextNote: ctx.contextNote,
        attachments: attachments.forSession(session.id).map((a) => ({
          id: a.id,
          filename: a.filename,
          sizeBytes: a.sizeBytes,
          pageCount: a.pageCount,
        })),
        tools: toolsForTurn(write, runIdRef, session.id),
        web: webBrowserEnabled()
          ? {
              scrape: (url) => webTools.scrapeWebpage({ url }),
              search: (query) => webTools.webSearch({ query }),
              quote: (symbol) => webTools.stockQuote({ symbol }),
            }
          : undefined,
        provider,
        signal: abort.signal,
        emit: write,
        recordMessage: say,
        recordArtifact: (a) => {
          workspace.appendArtifact(session!.id, a);
        },
        builder: {
          presetId: typeof req.body?.teamPreset === "string" ? req.body.teamPreset : undefined,
          tokenBudget: typeof req.body?.tokenBudget === "number" ? req.body.tokenBudget : undefined,
          // Shell verifyCmd only runs on a local brain — cloud brains get the
          // read-only Reviewer verdict instead (privacy lock).
          allowVerifyCmd: localBrainActive(),
        },
      });

      // Auto-save notes only for real Agent/Builder deliverables — never for
      // Q&A or conversational replies (greetings, capability questions).
      if (result.outcome === "completed" && mode !== "qa" && !result.conversational) {
        const note = workspace.saveNote({
          title: result.title,
          sessionId: session.id,
          agents: mode === "builder" ? (["builder", ...result.artifacts.map((a) => a.name)] as string[]) : ["agent"],
          model: `${provider.id}:${provider.modelName}`,
          tags: result.tags.length ? result.tags : [mode],
          body:
            mode === "builder"
              ? [
                  `# ${result.title}`,
                  "",
                  `**Request:** ${prompt}`,
                  "",
                  "## Architect's spec",
                  result.artifacts.find((a) => a.name === "architect")?.output ?? "",
                  "",
                  "## Executor's draft",
                  result.artifacts.find((a) => a.name === "executor")?.output ?? "",
                  "",
                  "## Reviewer's deliverable",
                  result.deliverable ?? "",
                  "",
                ].join("\n")
              : [`# ${result.title}`, "", `**Request:** ${prompt}`, "", "## Response", result.final ?? "", ""].join("\n"),
        });
        emitEvent({ type: "note:created", note });
        if (pendingDone?.type === "run:done") pendingDone = { ...pendingDone, noteFile: note.file };
        // Persist a note chip into the session so it renders on reload.
        workspace.appendMessage(session.id, {
          role: "assistant",
          agent: "system",
          content: `Note saved: ${note.title}`,
          ts: new Date().toISOString(),
          kind: "note",
          noteFile: note.file,
        });
      }

      // ---- Boss Alert: classify exactly WHY the run stopped -------------------
      stallDog.stop();
      watchdogEvidence.userAborted = abort.signal.aborted && !watchdogEvidence.stalled;
      watchdogEvidence.outcome = result.outcome;
      watchdogEvidence.finish = lastFinishMeta;
      watchdogEvidence.finalText = result.final ?? lastAssistantText;
      // Verification-gate stalls: mission ended blocked on a failed verdict with
      // no budget cause — surface as tool_or_verify_failed instead of "completed".
      if (
        verificationFailures > 0 &&
        missionTerminalStatus === "needs_you" &&
        !watchdogEvidence.hitBudgetOrStepLimit &&
        result.outcome === "completed"
      ) {
        watchdogEvidence.toolOrVerifyFailed = true;
        watchdogEvidence.outcome = undefined; // let the flag drive classification
      }
      const stopReason = classifyStop(watchdogEvidence);
      if (stopReason !== "completed" && stopReason !== "user_stopped") {
        const alert = buildBossAlert(stopReason, {
          modelId: `${provider.id}:${provider.modelName}`,
          messageId: lastAssistantMessageId,
          tokensUsed: lastFinishMeta?.completionTokens,
          errorMessage: lastFinishMeta?.errorMessage,
        });
        emitBossAlert(alert);
      } else if (stopReason === "user_stopped" && lastAssistantMessageId) {
        workspace.updateMessage(session.id, lastAssistantMessageId, { stopReason });
      }

      if (pendingDone && !dead()) {
        reply.raw.write(`event: ${pendingDone.type}\ndata: ${JSON.stringify(pendingDone)}\n\n`);
      }
      if (task) {
        const finalStatus = result.outcome === "completed" ? "done" : result.outcome === "clarify" ? "waiting" : "failed";
        const updated = db.updateTaskStatus(task.id, finalStatus);
        if (updated) emitEvent({ type: "task:updated", task: updated });
      }
      emitEvent({ type: "chat:saved", session: workspace.getSession(session.id)! });
    } catch (err) {
      // runChat itself threw — never die silently: classify, alert, close cleanly.
      runError = err instanceof Error ? err : new Error(String(err));
      stallDog.stop();
      watchdogEvidence.userAborted = abort.signal.aborted && !watchdogEvidence.stalled;
      watchdogEvidence.outcome = "error";
      watchdogEvidence.errorMessage = runError.message;
      watchdogEvidence.finish = lastFinishMeta;
      watchdogEvidence.finalText = lastAssistantText;
      const stopReason = classifyStop(watchdogEvidence);
      if (stopReason !== "user_stopped") {
        emitBossAlert(
          buildBossAlert(stopReason, {
            modelId: `${provider.id}:${provider.modelName}`,
            messageId: lastAssistantMessageId,
            errorMessage: runError.message,
          }),
        );
      }
      if (task) {
        const updated = db.updateTaskStatus(task.id, "failed");
        if (updated) emitEvent({ type: "task:updated", task: updated });
      }
      if (!dead()) {
        reply.raw.write(
          `event: run:done\ndata: ${JSON.stringify({ type: "run:done", runId: runIdRef.id, sessionId: session.id, outcome: "error", error: runError.message })}\n\n`,
        );
      }
      emitEvent({ type: "chat:saved", session: workspace.getSession(session.id)! });
    } finally {
      clearInterval(heartbeat);
      stallDog.stop();
      // Abort can kill the run before the next say() — don't lose a file card
      // that already fired.
      if (pendingFiles.length) say("system", "");
      reply.raw.end();
    }
  });

  // ---- Static web UI -----------------------------------------------------------------
  const webRoot = opts.webRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
  if (fs.existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: webRoot });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "not found" });
    });
  }

  // Auto-resume Telegram polling on startup if it was left enabled.
  {
    const t = config.get().connectors.telegram;
    if (t.enabled && t.botToken) void telegram.start();
  }

  // Auto-load the persisted local model so a restart doesn't leave the brain
  // in "selected but not loaded" limbo.
  {
    const active = db.getActiveModel();
    if (providers.activeId() === "local" && active && fs.existsSync(active.path)) {
      emitEvent({ type: "engine:status", status: "loading", modelId: active.id });
      engine
        .load(active.path)
        .then(() => {
          emitEvent({ type: "engine:status", status: "ready", modelId: active.id });
          emitProviders();
          emitConnectors();
        })
        .catch((e) => console.error(`[engine] auto-load failed: ${e instanceof Error ? e.message : e}`));
    }
  }

  return { app, db, engine, downloader, providers, workspace, config, telegram, macTools };
}

export async function startServer(port = 4123, host = "127.0.0.1"): Promise<BuildResult & { url: string }> {
  const result = await buildServer({ port });
  await result.app.listen({ port, host });
  return { ...result, url: `http://localhost:${port}` };
}
