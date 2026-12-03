import { describe, expect, it } from "vitest";
import { AppDb } from "../src/db.js";

function memoryDb() {
  return new AppDb(":memory:");
}

describe("AppDb", () => {
  it("persists settings", () => {
    const db = memoryDb();
    db.setSetting("activeModel", "gemma-3-4b-q4km");
    expect(db.getSetting("activeModel")).toBe("gemma-3-4b-q4km");
    db.close();
  });

  it("tracks installed models and the single active model", () => {
    const db = memoryDb();
    db.markModelInstalled("a", "/tmp/a.gguf", 100);
    db.markModelInstalled("b", "/tmp/b.gguf", 200);
    expect(db.listInstalledModels()).toHaveLength(2);

    db.setActiveModel("b");
    expect(db.getActiveModel()?.id).toBe("b");
    db.setActiveModel("a");
    expect(db.getActiveModel()?.id).toBe("a");
    expect(db.listInstalledModels().filter((m) => m.active)).toHaveLength(1);
    db.close();
  });

  it("creates tasks and records ordered agent messages", () => {
    const db = memoryDb();
    const task = db.createTask("build a landing page");
    expect(task.status).toBe("queued");

    db.updateTaskStatus(task.id, "running");
    expect(db.listTasks()[0]?.status).toBe("running");

    db.addAgentMessage(task.id, "coordinator", "breaking into subtasks");
    db.addAgentMessage(task.id, "builder", "done");
    const msgs = db.listAgentMessages(task.id);
    expect(msgs.map((m) => m.agent)).toEqual(["coordinator", "builder"]);
    db.close();
  });
});
