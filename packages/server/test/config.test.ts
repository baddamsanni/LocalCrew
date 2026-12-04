import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config.js";

describe("ConfigStore customModels", () => {
  it("persists registered external .gguf entries across loads", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-cfg-"));
    const c = new ConfigStore(dir);
    expect(c.get().customModels).toEqual([]);
    c.update({
      customModels: [{ id: "custom-a1", label: "My Finetune", path: "/tmp/x.gguf", sizeBytes: 5, source: "custom" }],
    });
    const reloaded = new ConfigStore(dir);
    expect(reloaded.get().customModels?.[0]?.label).toBe("My Finetune");
    expect(reloaded.get().customModels?.[0]?.source).toBe("custom");
  });
});
