import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { emitEvent } from "./events.js";
import type { ModelDefinition } from "./models.config.js";
import { MODELS_DIR } from "./paths.js";

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSecond: number;
}

export interface DownloadResult {
  path: string;
  sizeBytes: number;
  sha256?: string;
}

function partPath(finalPath: string): string {
  return `${finalPath}.part`;
}

/** Free disk space (bytes) for the filesystem containing `dir`. */
function freeDiskBytes(dir: string): number {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

async function remoteSize(url: string): Promise<number> {
  const res = await fetch(url, { method: "HEAD", redirect: "follow" });
  if (!res.ok) throw new Error(`HEAD ${url} failed: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  return Number.isFinite(len) ? len : 0;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on("data", (d) => hash.update(d));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

/**
 * Streams `def.url` into `destDir/def.fileName` with HTTP Range resume.
 * `.part` files are kept across restarts; progress flows through the SSE bus.
 */
export class Downloader {
  private active = new Map<string, Promise<DownloadResult>>();

  isDownloading(modelId: string): boolean {
    return this.active.has(modelId);
  }

  /** Local file path if the model is fully downloaded, else undefined. */
  downloadedPath(def: ModelDefinition, destDir: string = MODELS_DIR): string | undefined {
    const final = path.join(destDir, def.fileName);
    return fs.existsSync(final) ? final : undefined;
  }

  async download(def: ModelDefinition, destDir: string = MODELS_DIR): Promise<DownloadResult> {
    const existing = this.active.get(def.id);
    if (existing) return existing;

    const job = this.run(def, destDir)
      .then((result) => {
        emitEvent({ type: "download:done", modelId: def.id, path: result.path });
        return result;
      })
      .catch((err: unknown) => {
        emitEvent({ type: "download:error", modelId: def.id, error: err instanceof Error ? err.message : String(err) });
        throw err;
      })
      .finally(() => this.active.delete(def.id));

    this.active.set(def.id, job);
    return job;
  }

  private async run(def: ModelDefinition, destDir: string): Promise<DownloadResult> {
    fs.mkdirSync(destDir, { recursive: true });
    const final = path.join(destDir, def.fileName);
    const part = partPath(final);

    if (fs.existsSync(final)) {
      return { path: final, sizeBytes: fs.statSync(final).size };
    }

    const total = (await remoteSize(def.url)) || def.sizeBytes;

    if (freeDiskBytes(destDir) < total * 1.05) {
      throw new Error(
        `Not enough disk space: need ~${(total / 1024 ** 3).toFixed(1)} GB free to download ${def.name}.`,
      );
    }

    const already = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (already >= total && total > 0) {
      fs.renameSync(part, final);
      return this.verify(final, def);
    }

    const headers: Record<string, string> = {};
    if (already > 0) headers.Range = `bytes=${already}-`;

    const res = await fetch(def.url, { headers, redirect: "follow" });
    if (!res.ok && res.status !== 206) {
      throw new Error(`Download failed: HTTP ${res.status} for ${def.url}`);
    }

    // Server ignored our Range header → restart the file from scratch.
    const append = already > 0 && res.status === 206;
    const startAt = append ? already : 0;
    const expectedTotal = Number(res.headers.get("content-length") ?? 0) + startAt || total;

    const file = fs.createWriteStream(part, { flags: append ? "a" : "w" });
    let downloaded = startAt;
    let lastEmit = 0;
    const startedAt = Date.now();

    try {
      if (!res.body) throw new Error("Empty response body");
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (!file.write(chunk)) {
          await new Promise<void>((resolve) => file.once("drain", resolve));
        }
        downloaded += chunk.byteLength;
        const now = Date.now();
        if (now - lastEmit > 250) {
          lastEmit = now;
          const elapsedSec = (now - startedAt) / 1000;
          emitEvent({
            type: "download:progress",
            modelId: def.id,
            downloadedBytes: downloaded,
            totalBytes: expectedTotal,
            percent: expectedTotal > 0 ? Math.round((downloaded / expectedTotal) * 1000) / 10 : 0,
            bytesPerSecond: elapsedSec > 0 ? Math.round((downloaded - startAt) / elapsedSec) : 0,
          });
        }
      }
    } finally {
      await new Promise<void>((resolve) => file.end(resolve));
    }

    if (expectedTotal > 0 && downloaded !== expectedTotal) {
      // Keep the .part file for a later resume attempt.
      throw new Error(`Incomplete download: got ${downloaded} of ${expectedTotal} bytes (resumable).`);
    }

    fs.renameSync(part, final);
    return this.verify(final, def);
  }

  private async verify(final: string, def: ModelDefinition): Promise<DownloadResult> {
    const sizeBytes = fs.statSync(final).size;
    let sha256: string | undefined;
    if (def.sha256) {
      sha256 = await sha256File(final);
      if (sha256 !== def.sha256) {
        fs.unlinkSync(final);
        throw new Error(`Checksum mismatch for ${def.name} (expected ${def.sha256}, got ${sha256}).`);
      }
    }
    return { path: final, sizeBytes, sha256 };
  }
}
