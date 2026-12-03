import { spawn } from "node:child_process";

/** Opens a file or folder with the OS default handler (Finder / Explorer / xdg). */
export function openPath(target: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [target]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", target]]
        : ["xdg-open", [target]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}
