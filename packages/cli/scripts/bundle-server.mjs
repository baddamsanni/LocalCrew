// Copies the compiled server and production web UI into the CLI package so the
// published `localcrew` tarball is self-contained (apart from npm dependencies).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(here, "..");
const serverRoot = path.resolve(cliRoot, "../server");
const serverDist = path.join(serverRoot, "dist");
const serverPublic = path.join(serverRoot, "public");
const outDir = path.join(cliRoot, "dist");

for (const required of [serverDist, serverPublic]) {
  if (!fs.existsSync(required)) {
    console.error(`[bundle-server] missing ${required} — build @localcrew/web and @localcrew/server first`);
    process.exit(1);
  }
}

fs.rmSync(path.join(outDir, "server"), { recursive: true, force: true });
fs.rmSync(path.join(outDir, "public"), { recursive: true, force: true });
fs.cpSync(serverDist, path.join(outDir, "server"), { recursive: true });
fs.cpSync(serverPublic, path.join(outDir, "public"), { recursive: true });

// npm always includes README.md and LICENSE when present beside package.json.
// Copy the canonical repository docs so the published package carries them too.
for (const doc of ["README.md", "LICENSE"]) {
  const src = path.resolve(cliRoot, "../../", doc);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(cliRoot, doc));
}
console.log(`[bundle-server] packaged ${serverDist} + ${serverPublic}`);
