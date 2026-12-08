import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type ServerApi = typeof import("@localcrew/server");

async function loadServer(): Promise<ServerApi> {
  const bundledApi = fileURLToPath(new URL("./server/api.js", import.meta.url));
  if (fs.existsSync(bundledApi)) return (await import(pathToFileURL(bundledApi).href)) as ServerApi;
  return import("@localcrew/server");
}

const DEFAULT_PORT = Number(process.env.LOCALCREW_PORT ?? 4123);
const MAX_PORT_ATTEMPTS = 10;

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

async function findPort(preferred: number): Promise<number> {
  for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
    if (await canBind(preferred + i)) return preferred + i;
  }
  throw new Error(`No free port in ${preferred}–${preferred + MAX_PORT_ATTEMPTS - 1}`);
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}

export async function main(argv: string[] = []): Promise<void> {
  const noBrowser = argv.includes("--no-browser") || process.env.LOCALCREW_NO_BROWSER === "1";
  const portArg = argv.find((a) => a.startsWith("--port="));
  const preferred = portArg ? Number(portArg.split("=")[1]) : DEFAULT_PORT;
  const { buildServer, ensureDirs, HOME_DIR } = await loadServer();

  ensureDirs();
  console.log(`localcrew workspace: ${HOME_DIR}`);
  console.log(`  models:  ${path.join(HOME_DIR, "models")}`);
  console.log(`  db:      ${path.join(HOME_DIR, "app.db")}`);

  const port = await findPort(preferred);
  const { app } = await buildServer({ port });
  await app.listen({ port, host: "127.0.0.1" });

  const url = `http://localhost:${port}`;
  console.log(`\nlocalcrew is running → ${url}`);
  if (!noBrowser) {
    openBrowser(url);
    console.log("(opened in your default browser — pass --no-browser to skip)");
  }

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
