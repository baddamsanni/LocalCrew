import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "./paths.js";
import type { AgentMessagePayload, TaskPayload } from "./events.js";

export interface InstalledModelRow {
  id: string;
  path: string;
  sizeBytes: number;
  downloadedAt: string;
  active: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  downloaded_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  agent TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'assistant',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export class AppDb {
  private db: DatabaseSync;

  constructor(path: string = DB_PATH) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  getSetting(key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  markModelInstalled(id: string, filePath: string, sizeBytes: number): void {
    this.db
      .prepare(
        `INSERT INTO models (id, path, size_bytes, downloaded_at, active)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET path = excluded.path, size_bytes = excluded.size_bytes, downloaded_at = excluded.downloaded_at`,
      )
      .run(id, filePath, sizeBytes, new Date().toISOString());
  }

  removeModel(id: string): void {
    this.db.prepare("DELETE FROM models WHERE id = ?").run(id);
  }

  listInstalledModels(): InstalledModelRow[] {
    const rows = this.db
      .prepare("SELECT id, path, size_bytes, downloaded_at, active FROM models ORDER BY downloaded_at")
      .all() as unknown as Array<{
      id: string;
      path: string;
      size_bytes: number;
      downloaded_at: string;
      active: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      path: r.path,
      sizeBytes: r.size_bytes,
      downloadedAt: r.downloaded_at,
      active: r.active === 1,
    }));
  }

  setActiveModel(id: string | null): void {
    this.db.prepare("UPDATE models SET active = 0").run();
    if (id) this.db.prepare("UPDATE models SET active = 1 WHERE id = ?").run(id);
  }

  getActiveModel(): InstalledModelRow | undefined {
    const row = this.db
      .prepare("SELECT id, path, size_bytes, downloaded_at, active FROM models WHERE active = 1")
      .get() as { id: string; path: string; size_bytes: number; downloaded_at: string; active: number } | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      path: row.path,
      sizeBytes: row.size_bytes,
      downloadedAt: row.downloaded_at,
      active: true,
    };
  }

  createTask(title: string): TaskPayload {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("INSERT INTO tasks (title, status, created_at, updated_at) VALUES (?, 'queued', ?, ?)")
      .run(title, now, now);
    return { id: Number(res.lastInsertRowid), title, status: "queued", createdAt: now, updatedAt: now };
  }

  listTasks(limit = 50): TaskPayload[] {
    const rows = this.db
      .prepare("SELECT id, title, status, created_at, updated_at FROM tasks ORDER BY id DESC LIMIT ?")
      .all(limit) as unknown as Array<{
      id: number;
      title: string;
      status: TaskPayload["status"];
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  updateTaskStatus(id: number, status: TaskPayload["status"]): TaskPayload | undefined {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, now, id);
    const row = this.db
      .prepare("SELECT id, title, status, created_at, updated_at FROM tasks WHERE id = ?")
      .get(id) as
      | { id: number; title: string; status: TaskPayload["status"]; created_at: string; updated_at: string }
      | undefined;
    if (!row) return undefined;
    return { id: row.id, title: row.title, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  addAgentMessage(taskId: number | null, agent: AgentMessagePayload["agent"], content: string): AgentMessagePayload {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("INSERT INTO agent_messages (task_id, agent, content, created_at) VALUES (?, ?, ?, ?)")
      .run(taskId, agent, content, now);
    return { id: Number(res.lastInsertRowid), taskId, agent, content, createdAt: now };
  }

  listAgentMessages(taskId?: number, limit = 200): AgentMessagePayload[] {
    const rows = (
      taskId === undefined
        ? this.db
            .prepare("SELECT id, task_id, agent, content, created_at FROM agent_messages ORDER BY id DESC LIMIT ?")
            .all(limit)
        : this.db
            .prepare("SELECT id, task_id, agent, content, created_at FROM agent_messages WHERE task_id = ? ORDER BY id DESC LIMIT ?")
            .all(taskId, limit)
    ) as unknown as Array<{
      id: number;
      task_id: number | null;
      agent: AgentMessagePayload["agent"];
      content: string;
      created_at: string;
    }>;
    return rows
      .map((r) => ({ id: r.id, taskId: r.task_id, agent: r.agent, content: r.content, createdAt: r.created_at }))
      .reverse();
  }
}
