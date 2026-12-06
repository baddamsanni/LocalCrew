import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type BuildResult } from "../src/app.js";

/**
 * Regression tests for the QA_TEST_REPORT fix pass:
 *  - F1: /api/docx/restore + /api/system/open allowlist enforcement (realpath)
 *  - F5: contextSize clamp warning on /api/models/settings
 *  - F6: modelSettings migration on .gguf re-key (local-* → custom-*)
 */

let dir: string;
let home: string;
let allowed: string;
let outside: string;
let server: BuildResult;

const sha = (s: string) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 10);

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcrew-qa-"));
  home = path.join(dir, "home");
  allowed = path.join(dir, "allowed");
  outside = path.join(dir, "outside");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(allowed, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(allowed, "inside.txt"), "allowed content");
  fs.writeFileSync(path.join(outside, "secret.txt"), "top secret");
  // Symlink inside the allowed dir pointing outside — realpath must catch it.
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(allowed, "sneaky.txt"));

  server = await buildServer({
    homeDir: home,
    dbPath: path.join(dir, "app.db"),
    modelsDir: path.join(dir, "models"),
  });
  server.config.update({
    connectors: { localMac: { enabled: true, allowedPaths: [allowed] } },
  });
});

afterAll(async () => {
  await server.app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("F1 — /api/system/open path allowlist", () => {
  it("403s a path outside approved folders", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/system/open",
      payload: { path: path.join(outside, "secret.txt") },
    });
    expect(res.statusCode).toBe(403);
  });

  it("403s a symlink that resolves outside approved folders", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/system/open",
      payload: { path: path.join(allowed, "sneaky.txt") },
    });
    expect(res.statusCode).toBe(403);
  });

  it("403s a ../ traversal that escapes approved folders", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/system/open",
      payload: { path: path.join(allowed, "..", "outside", "secret.txt") },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("F1 — /api/docx/restore target allowlist", () => {
  it("403s a restore target outside approved folders", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/docx/restore",
      payload: { path: path.join(outside, "victim.docx") },
    });
    expect(res.statusCode).toBe(403);
  });

  it("403s a restore target reached via symlinked parent dir", async () => {
    // allowed/linkdir → outside ; restoring into linkdir/ escapes lexically? No —
    // path.resolve keeps it under `allowed`, but realpathSync resolves the parent.
    fs.symlinkSync(outside, path.join(allowed, "linkdir"), "dir");
    const res = await server.app.inject({
      method: "POST",
      url: "/api/docx/restore",
      payload: { path: path.join(allowed, "linkdir", "victim.docx") },
    });
    expect(res.statusCode).toBe(403);
  });

  it("still 403s a backup source outside workspace/backups", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/docx/restore",
      payload: {
        path: path.join(allowed, "real.docx"),
        backup: path.join(outside, "evil.docx"),
      },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("F5 — contextSize clamp warning", () => {
  it("warns when contextSize exceeds the model's trained window", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/models/settings",
      payload: { modelId: "gemma-3-4b-q4km", contextSize: 270336 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { warning?: string };
    expect(body.warning).toContain("trained window");
    expect(body.warning).toContain("131072");
  });

  it("no warning at or below the trained window", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/models/settings",
      payload: { modelId: "gemma-3-4b-q4km", contextSize: 131072 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { warning?: string };
    expect(body.warning).toBeUndefined();
  });
});

describe("F6 — modelSettings survive .gguf re-key", () => {
  it("migrates settings from local-<hash> to custom-<hash> on register", async () => {
    const gguf = path.join(allowed, "my-model.gguf");
    fs.writeFileSync(gguf, "fake-gguf-bytes");
    const resolved = path.resolve(gguf);
    const autoId = `local-${sha(resolved)}`;
    const customId = `custom-${sha(resolved)}`;

    // Simulate the user having tuned gear settings on the auto-discovered id.
    server.config.update({
      modelSettings: { [autoId]: { contextSize: 32768, maxTokens: 4096, temperature: 0.5 } },
    });

    const res = await server.app.inject({
      method: "POST",
      url: "/api/models/local/register",
      payload: { path: gguf, label: "My Model" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id: string };
    expect(body.id).toBe(customId);

    const settings = server.config.get().modelSettings ?? {};
    expect(settings[customId]).toEqual({ contextSize: 32768, maxTokens: 4096, temperature: 0.5 });
    expect(settings[autoId]).toBeUndefined();
  });
});
