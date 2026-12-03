// Copies the built web UI into packages/server/public so `npm publish` of the
// server (or the CLI) ships a self-contained app.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../web/dist");
const dest = path.resolve(here, "../public");

if (!fs.existsSync(src)) {
  console.warn(`[copy-web] ${src} not found — skipping (build @localcrew/web first)`);
  process.exit(0);
}
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`[copy-web] copied ${src} -> ${dest}`);
