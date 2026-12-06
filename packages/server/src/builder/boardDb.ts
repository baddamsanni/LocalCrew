import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HOME_DIR } from "../paths.js";

export const BOARD_DB_PATH = path.join(HOME_DIR, "board.db");

export type MissionStatus = "active" | "paused" | "needs_you" | "done" | "failed";
export type TaskStatus = "needs_you" | "backlog" | "in_progress" | "review" | "done" | "failed";
export type TaskAssignee = "lead" | "researcher" | "builder" | "reviewer";

export interface Mission {
  id: string;
  title: string;
  teamPreset: string;
  status: MissionStatus;
  tokenBudget: number;
  tokensUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface BoardTask {
  id: string;
  missionId: string;
  parentTaskId: string | null;
  title: string;
  description: string;
  assignee: TaskAssignee;
  status: TaskStatus;
  depth: number;
  verifyCmd: string | null;
  verifyResult: string | null;
  outputSummary: string | null;
  claimedBy: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemory {
  id: number;
  missionId: string;
  key: string;
  value: string;
  authorAgent: string;
  createdAt: string;
}

export interface BoardEvent {
  id: number;
  missionId: string;
  taskId: string | null;
  agent: string | null;
  type: string;
  payloadJson: string;
  createdAt: string;
}

/** Full serializable board state — streamed over SSE as board_update. */
export interface BoardSnapshot {
  mission: Mission;
  tasks: BoardTask[];
  memory: TeamMemory[];
  events: BoardEvent[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  teamPreset TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  tokenBudget INTEGER NOT NULL DEFAULT 0,
  tokensUsed INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  missionId TEXT NOT NULL,
  parentTaskId TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  assignee TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'backlog',
  depth INTEGER NOT NULL DEFAULT 1,
  verifyCmd TEXT,
  verifyResult TEXT,
  outputSummary TEXT,
  claimedBy TEXT,
  sortOrder INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_mission ON tasks(missionId, status, sortOrder);
CREATE TABLE IF NOT EXISTS team_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  missionId TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  authorAgent TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_mission ON team_memory(missionId);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  missionId TEXT NOT NULL,
  taskId TEXT,
  agent TEXT,
  type TEXT NOT NULL,
  payloadJson TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_mission ON events(missionId);
CREATE TABLE IF NOT EXISTS agent_overrides (
  agentId TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);
`;

/** Columns added after the initial schema — additive reconciliation for
 * databases created by earlier builds. */
const COLUMN_MIGRATIONS: Array<[table: string, column: string, ddl: string]> = [
  ["tasks", "sortOrder", "ALTER TABLE tasks ADD COLUMN sortOrder INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "claimedBy", "ALTER TABLE tasks ADD COLUMN claimedBy TEXT"],
  ["tasks", "verifyResult", "ALTER TABLE tasks ADD COLUMN verifyResult TEXT"],
  ["missions", "tokensUsed", "ALTER TABLE missions ADD COLUMN tokensUsed INTEGER NOT NULL DEFAULT 0"],
];

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export class BoardDb {
  private db: DatabaseSync;

  constructor(dbPath: string = BOARD_DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    // Additive reconciliation — older DBs gain new columns without a runner.
    for (const [table, column, ddl] of COLUMN_MIGRATIONS) {
      try {
        if (!tableColumns(this.db, table).has(column)) this.db.exec(ddl);
      } catch {
        /* column already exists or table missing — schema above creates it */
      }
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- Missions -------------------------------------------------------------

  createMission(input: { title: string; teamPreset: string; tokenBudget?: number }): Mission {
    const now = new Date().toISOString();
    const m: Mission = {
      id: crypto.randomUUID(),
      title: input.title,
      teamPreset: input.teamPreset,
      status: "active",
      tokenBudget: input.tokenBudget ?? 0,
      tokensUsed: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO missions (id,title,teamPreset,status,tokenBudget,tokensUsed,createdAt,updatedAt)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(m.id, m.title, m.teamPreset, m.status, m.tokenBudget, m.tokensUsed, m.createdAt, m.updatedAt);
    return m;
  }

  getMission(id: string): Mission | undefined {
    return this.db.prepare(`SELECT * FROM missions WHERE id=?`).get(id) as unknown as Mission | undefined;
  }

  listMissions(): Mission[] {
    return this.db.prepare(`SELECT * FROM missions ORDER BY createdAt DESC`).all() as unknown as Mission[];
  }

  updateMission(id: string, patch: Partial<Pick<Mission, "status" | "tokensUsed" | "title" | "tokenBudget">>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        sets.push(`${k}=?`);
        vals.push(v);
      }
    }
    if (!sets.length) return;
    sets.push("updatedAt=?");
    vals.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE missions SET ${sets.join(",")} WHERE id=?`).run(...(vals as never[]));
  }

  // ---- Tasks -----------------------------------------------------------------

  createTask(input: {
    missionId: string;
    title: string;
    description?: string;
    assignee: TaskAssignee;
    parentTaskId?: string | null;
    depth?: number;
    verifyCmd?: string | null;
    sortOrder?: number;
  }): BoardTask {
    const now = new Date().toISOString();
    const t: BoardTask = {
      id: crypto.randomUUID(),
      missionId: input.missionId,
      parentTaskId: input.parentTaskId ?? null,
      title: input.title,
      description: input.description ?? "",
      assignee: input.assignee,
      status: "backlog",
      depth: input.depth ?? 1,
      verifyCmd: input.verifyCmd ?? null,
      verifyResult: null,
      outputSummary: null,
      claimedBy: null,
      sortOrder: input.sortOrder ?? 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO tasks (id,missionId,parentTaskId,title,description,assignee,status,depth,verifyCmd,verifyResult,outputSummary,claimedBy,sortOrder,createdAt,updatedAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        t.id, t.missionId, t.parentTaskId, t.title, t.description, t.assignee, t.status,
        t.depth, t.verifyCmd, t.verifyResult, t.outputSummary, t.claimedBy, t.sortOrder,
        t.createdAt, t.updatedAt,
      );
    return t;
  }

  getTask(id: string): BoardTask | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE id=?`).get(id) as unknown as BoardTask | undefined;
  }

  listTasks(missionId: string): BoardTask[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE missionId=? ORDER BY sortOrder, createdAt`)
      .all(missionId) as unknown as BoardTask[];
  }

  /**
   * Atomic claim — exactly one caller can move a backlog task to in_progress.
   * Returns the claimed task, or undefined when another agent got there first
   * (or the task is no longer claimable).
   */
  claimTask(id: string, agentId: string): BoardTask | undefined {
    const res = this.db
      .prepare(`UPDATE tasks SET status='in_progress', claimedBy=?, updatedAt=? WHERE id=? AND status='backlog'`)
      .run(agentId, new Date().toISOString(), id);
    if (res.changes !== 1) return undefined;
    return this.getTask(id);
  }

  updateTask(
    id: string,
    patch: Partial<
      Pick<
        BoardTask,
        | "status"
        | "verifyResult"
        | "outputSummary"
        | "claimedBy"
        | "parentTaskId"
        | "description"
        | "title"
        | "assignee"
        | "depth"
        | "verifyCmd"
        | "sortOrder"
      >
    >,
  ): BoardTask | undefined {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        sets.push(`${k}=?`);
        vals.push(v);
      }
    }
    if (!sets.length) return this.getTask(id);
    sets.push("updatedAt=?");
    vals.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(",")} WHERE id=?`).run(...(vals as never[]));
    return this.getTask(id);
  }

  /** Transition guarded by expected current status (prevents review→done races). */
  transitionTask(id: string, from: TaskStatus, to: TaskStatus, patch: Partial<BoardTask> = {}): BoardTask | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE tasks SET status=?, updatedAt=? WHERE id=? AND status=?`)
      .run(to, now, id, from);
    if (res.changes !== 1) return undefined;
    return this.updateTask(id, patch);
  }

  // ---- Team memory ------------------------------------------------------------

  writeMemory(missionId: string, key: string, value: string, authorAgent: string): TeamMemory {
    const res = this.db
      .prepare(`INSERT INTO team_memory (missionId,key,value,authorAgent,createdAt) VALUES (?,?,?,?,?)`)
      .run(missionId, key, value, authorAgent, new Date().toISOString());
    return {
      id: Number(res.lastInsertRowid),
      missionId,
      key,
      value,
      authorAgent,
      createdAt: new Date().toISOString(),
    };
  }

  listMemory(missionId: string): TeamMemory[] {
    return this.db.prepare(`SELECT * FROM team_memory WHERE missionId=? ORDER BY id`).all(missionId) as unknown as TeamMemory[];
  }

  /** Upsert-style read: latest value per key. */
  memoryMap(missionId: string): Map<string, TeamMemory> {
    const map = new Map<string, TeamMemory>();
    for (const m of this.listMemory(missionId)) map.set(m.key, m);
    return map;
  }

  // ---- Audit events ------------------------------------------------------------

  addEvent(input: { missionId: string; taskId?: string | null; agent?: string | null; type: string; payload?: unknown }): BoardEvent {
    const res = this.db
      .prepare(`INSERT INTO events (missionId,taskId,agent,type,payloadJson,createdAt) VALUES (?,?,?,?,?,?)`)
      .run(
        input.missionId,
        input.taskId ?? null,
        input.agent ?? null,
        input.type,
        JSON.stringify(input.payload ?? {}),
        new Date().toISOString(),
      );
    return {
      id: Number(res.lastInsertRowid),
      missionId: input.missionId,
      taskId: input.taskId ?? null,
      agent: input.agent ?? null,
      type: input.type,
      payloadJson: JSON.stringify(input.payload ?? {}),
      createdAt: new Date().toISOString(),
    };
  }

  listEvents(missionId: string, limit = 200): BoardEvent[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE missionId=? ORDER BY id DESC LIMIT ?`)
      .all(missionId, limit) as unknown as BoardEvent[];
  }

  // ---- Board snapshot ------------------------------------------------------------

  board(missionId: string): BoardSnapshot | undefined {
    const mission = this.getMission(missionId);
    if (!mission) return undefined;
    return {
      mission,
      tasks: this.listTasks(missionId),
      memory: this.listMemory(missionId),
      events: this.listEvents(missionId),
    };
  }

  // ---- Agent prompt overrides -----------------------------------------------------

  setAgentPrompt(agentId: string, prompt: string): void {
    this.db
      .prepare(`INSERT INTO agent_overrides (agentId,prompt,updatedAt) VALUES (?,?,?)
                ON CONFLICT(agentId) DO UPDATE SET prompt=excluded.prompt, updatedAt=excluded.updatedAt`)
      .run(agentId, prompt, new Date().toISOString());
  }

  getAgentPrompt(agentId: string): string | undefined {
    const row = this.db.prepare(`SELECT prompt FROM agent_overrides WHERE agentId=?`).get(agentId) as
      | { prompt: string }
      | undefined;
    return row?.prompt;
  }
}

let singleton: BoardDb | undefined;

/** Process-wide board store (same pattern as db.ts). */
export function getBoardDb(): BoardDb {
  if (!singleton) singleton = new BoardDb();
  return singleton;
}

/** Test hook — close and drop the singleton so a fresh DB path can be used. */
export function resetBoardDb(dbPath?: string): BoardDb {
  singleton?.close();
  singleton = new BoardDb(dbPath);
  return singleton;
}
