import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import { AppDb } from "./db.js";
import { Downloader } from "./downloader.js";
import { Engine } from "./engine.js";
import { emitEvent, onEvent, type AgentMessagePayload } from "./events.js";
import { detectHardware, type HardwareSpecs } from "./hardware.js";
import { getModelById } from "./models.config.js";
import { isModelAllowed, modelCards, selectModels } from "./models.js";
import { ensureDirs, MODELS_DIR } from "./paths.js";

export interface ServerOptions {
  dbPath?: string;
  modelsDir?: string;
  webRoot?: string;
}

export interface BuildResult {
  app: FastifyInstance;
  db: AppDb;
  engine: Engine;
  downloader: Downloader;
}

const AGENTS = ["coordinator", "strategist", "builder"] as const;

function agentSystemPrompt(agent: (typeof AGENTS)[number]): string {
  switch (agent) {
    case "coordinator":
      return "You are the Coordinator agent. Understand the user's request, break it into concrete subtasks for the Strategist and Builder agents, then synthesize their output into a final answer. Be concise and structured.";
    case "strategist":
      return "You are the Strategist agent. Analyze the task, research the problem space, and produce a concrete step-by-step plan for the Builder agent. Be concise and structured.";
    case "builder":
      return "You are the Builder agent. Execute the plan and produce the final deliverable for the user. Be concrete and complete.";
  }
}

export async function buildServer(opts: ServerOptions = {}): Promise<BuildResult> {
  ensureDirs();
  const db = new AppDb(opts.dbPath);
  const engine = new Engine();
  const downloader = new Downloader();
  const modelsDir = opts.modelsDir ?? MODELS_DIR;

  let cachedHardware: HardwareSpecs | undefined;
  const hardware = async () => (cachedHardware ??= await detectHardware());

  const app = Fastify({ logger: false });
  const tierInput = async () => {
    const h = await hardware();
    return { totalRamGb: h.totalRamGb, isAppleSilicon: h.isAppleSilicon };
  };

  const modelsDirPath = (fileName: string) => path.join(modelsDir, fileName);

  const modelStatus = async () => {
    const input = await tierInput();
    const installed = new Map(db.listInstalledModels().map((m) => [m.id, m]));
    const cards = modelCards(input).map((card) => {
      const diskPath = modelsDirPath(card.fileName);
      const onDisk = fs.existsSync(diskPath) ? diskPath : undefined;
      const row = installed.get(card.id);
      // Self-heal the DB when a file appears/disappears on disk.
      if (onDisk && !row) db.markModelInstalled(card.id, onDisk, fs.statSync(onDisk).size);
      if (!onDisk && row) db.removeModel(card.id);
      return {
        ...card,
        downloaded: Boolean(onDisk),
        path: onDisk,
        downloading: downloader.isDownloading(card.id),
        active: db.getActiveModel()?.id === card.id,
      };
    });
    return { selection: selectModels(input), cards };
  };

  // ---- SSE -----------------------------------------------------------------
  app.get("/api/events", (req, reply) => {
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    reply.raw.write(`data: ${JSON.stringify({ type: "engine:status", status: engine.isReady ? "ready" : "idle" })}\n\n`);
    const off = onEvent((evt) => reply.raw.write(`data: ${JSON.stringify(evt)}\n\n`));
    const heartbeat = setInterval(() => reply.raw.write(": hb\n\n"), 15000);
    req.raw.on("close", () => {
      off();
      clearInterval(heartbeat);
    });
  });

  // ---- Hardware / models ----------------------------------------------------
  app.get("/api/hardware", async () => ({ ...(await hardware()), ...(await modelStatus()) }));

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

  app.post<{ Body: { modelId?: string } }>("/api/models/switch", async (req, reply) => {
    const modelId = req.body?.modelId;
    const def = modelId ? getModelById(modelId) : undefined;
    if (!def) return reply.code(404).send({ error: `Unknown model: ${modelId}` });
    const modelPath = modelsDirPath(def.fileName);
    if (!fs.existsSync(modelPath)) return reply.code(409).send({ error: "Model is not downloaded" });
    await engine.load(modelPath);
    db.setActiveModel(def.id);
    emitEvent({ type: "engine:status", status: "ready", modelId: def.id });
    return { ok: true, active: def.id };
  });

  app.post("/api/models/unload", async () => {
    await engine.unload();
    db.setActiveModel(null);
    return { ok: true };
  });

  // ---- Tasks / agents -------------------------------------------------------
  app.get("/api/tasks", async () => ({ tasks: db.listTasks() }));

  app.post<{ Body: { title?: string } }>("/api/tasks", async (req, reply) => {
    const title = req.body?.title?.trim();
    if (!title) return reply.code(400).send({ error: "title is required" });
    const task = db.createTask(title);
    emitEvent({ type: "task:updated", task });
    return { task };
  });

  app.patch<{ Params: { id: string }; Body: { status?: string } }>("/api/tasks/:id", async (req, reply) => {
    const id = Number(req.params.id);
    const status = req.body?.status;
    if (!["queued", "running", "done", "failed"].includes(status ?? "")) {
      return reply.code(400).send({ error: "invalid status" });
    }
    const task = db.updateTaskStatus(id, status as never);
    if (!task) return reply.code(404).send({ error: "task not found" });
    emitEvent({ type: "task:updated", task });
    return { task };
  });

  app.get<{ Querystring: { taskId?: string } }>("/api/messages", async (req) => {
    const taskId = req.query.taskId ? Number(req.query.taskId) : undefined;
    return { messages: db.listAgentMessages(taskId) };
  });

  /**
   * Step-1 placeholder orchestration: creates a task, records a Coordinator
   * hand-off for each agent and (when a model is loaded) runs a real model turn
   * for the coordinator. The full 3-agent loop lands in Step 2.
   */
  app.post<{ Body: { prompt?: string; taskId?: number } }>("/api/chat", async (req, reply) => {
    const prompt = req.body?.prompt?.trim();
    if (!prompt) return reply.code(400).send({ error: "prompt is required" });

    const task = req.body?.taskId
      ? db.listTasks().find((t) => t.id === req.body?.taskId)
      : db.createTask(prompt.slice(0, 140));
    if (!task) return reply.code(404).send({ error: "task not found" });

    const running = db.updateTaskStatus(task.id, "running");
    if (running) emitEvent({ type: "task:updated", task: running });

    const say = (agent: AgentMessagePayload["agent"], content: string) => {
      const msg = db.addAgentMessage(task.id, agent, content);
      emitEvent({ type: "agent:message", message: msg });
    };

    say("coordinator", `Received: "${prompt}"`);
    void (async () => {
      try {
        if (engine.isReady) {
          const plan = await engine.runAgentTurn({
            systemPrompt: agentSystemPrompt("coordinator"),
            messages: [{ role: "user", content: prompt }],
          });
          say("coordinator", plan);
          say("strategist", "Plan drafting is part of the Step-2 orchestration loop.");
          say("builder", "Execution is part of the Step-2 orchestration loop.");
        } else {
          say("system", "No model loaded yet — download and activate a model to get real responses.");
        }
        const done = db.updateTaskStatus(task.id, "done");
        if (done) emitEvent({ type: "task:updated", task: done });
      } catch (err) {
        say("system", `Agent run failed: ${err instanceof Error ? err.message : String(err)}`);
        const failed = db.updateTaskStatus(task.id, "failed");
        if (failed) emitEvent({ type: "task:updated", task: failed });
      }
    })();

    return { task };
  });

  // ---- Static web UI --------------------------------------------------------
  const webRoot =
    opts.webRoot ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
  if (fs.existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: webRoot });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "not found" });
    });
  }

  return { app, db, engine, downloader };
}

export async function startServer(port = 4123, host = "127.0.0.1"): Promise<BuildResult & { url: string }> {
  const result = await buildServer();
  await result.app.listen({ port, host });
  return { ...result, url: `http://localhost:${port}` };
}
