import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Root of all local state. Overridable for tests / portable installs. */
export const HOME_DIR = process.env.LOCALCREW_HOME ?? path.join(os.homedir(), ".localcrew");
export const MODELS_DIR = path.join(HOME_DIR, "models");
export const DB_PATH = path.join(HOME_DIR, "app.db");

export function ensureDirs(): void {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
}
