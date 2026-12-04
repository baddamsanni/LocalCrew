import { spawn } from "node:child_process";
import path from "node:path";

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

/** Reveals a file in the OS file manager (Finder select / Explorer / xdg). */
export function revealPath(target: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", ["-R", target]]
      : process.platform === "win32"
        ? ["explorer", ["/select,", target]]
        : ["xdg-open", [path.dirname(target)]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}
