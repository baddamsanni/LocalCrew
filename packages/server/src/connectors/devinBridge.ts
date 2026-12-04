import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expandHome, type ToolResult } from "./localMac.js";

const run = promisify(execFile);
const OSA_TIMEOUT_MS = 15_000;

/** AppleScript-escape a literal string for `"…"` contexts. */
const asStr = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export interface DevinHandoffResult extends ToolResult {
  targetWindow?: string;
  attachedFile?: string;
  promptSent?: boolean;
}

/**
 * Find the window to drive: the Devin desktop app if it's running, otherwise a
 * browser tab whose title contains "Devin" (Chrome → Arc → Safari). Returns the
 * app name we should activate, or undefined when nothing matches.
 */
async function findDevinTarget(): Promise<{ app: string; activateScript: string } | undefined> {
  const script = `
set target to ""
tell application "System Events"
  if exists (process "Devin") then set target to "app:Devin"
end tell
if target is "" then
  repeat with spec in {{"Google Chrome", "tabs"}, {"Arc", "tabs"}, {"Safari", "tabs"}}
    set appName to item 1 of spec
    tell application "System Events"
      if exists (process appName) then
        tell application appName
          repeat with w in windows
            repeat with t in tabs of w
              set tName to ""
              try
                set tName to title of t
              end try
              try
                if tName is "" then set tName to name of t
              end try
              try
                if tName contains "Devin" then
                  set target to "browser:" & appName
                  set active tab index of w to index of t
                  set index of w to 1
                end if
              end try
            end repeat
          end repeat
        end tell
      end if
    end tell
    if target is not "" then exit repeat
  end repeat
end if
return target`;
  try {
    const { stdout } = await run("osascript", ["-e", script], { timeout: OSA_TIMEOUT_MS });
    const target = stdout.trim();
    if (target === "app:Devin") {
      return { app: "Devin", activateScript: `tell application "Devin" to activate` };
    }
    if (target.startsWith("browser:")) {
      const browser = target.slice(8);
      return { app: browser, activateScript: `tell application "${asStr(browser)}" to activate` };
    }
  } catch {
    /* falls through to undefined */
  }
  return undefined;
}

/**
 * Paste a file + prompt into the running local Devin window and hit Send.
 *
 * Flow (per spec): file → pasteboard → activate Devin window → ⌘V → 400ms →
 * clipboard = prompt text → ⌘V → Return. Accessibility permission errors are
 * surfaced with the exact System Settings path to fix them.
 */
export async function sendToLocalDevin(opts: {
  filePath: string;
  prompt: string;
  autoSend?: boolean;
  /** Allowlist guard — injected so tests can bypass macOS. */
  isAllowed: (p: string) => boolean;
}): Promise<DevinHandoffResult> {
  const file = path.resolve(expandHome(String(opts.filePath ?? "")));
  const prompt = String(opts.prompt ?? "");
  if (!prompt.trim()) return { ok: false, error: "prompt is required" };
  if (!opts.isAllowed(file)) {
    return { ok: false, error: `Path is outside the approved folders: ${file}` };
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return { ok: false, error: `File not found: ${file}` };
  }
  if (os.platform() !== "darwin") {
    return { ok: false, error: "Devin handoff needs macOS (osascript) — this host can't drive the Devin window" };
  }

  const target = await findDevinTarget();
  if (!target) {
    return {
      ok: false,
      error:
        "No Devin window found — open the Devin app (or a Devin tab in Chrome/Arc/Safari) on this Mac, then retry",
    };
  }

  const autoSend = opts.autoSend !== false;
  const script = `
${target.activateScript}
delay 0.5
tell application "System Events"
  keystroke "v" using command down
end tell
delay 0.4
set the clipboard to "${asStr(prompt)}"
tell application "System Events"
  keystroke "v" using command down
end tell
delay 0.25
${autoSend ? `tell application "System Events" to key code 36` : ""}
return "${asStr(target.app)}"`;

  try {
    // Stage the file on the pasteboard BEFORE activating, so the first ⌘V
    // drops the attachment chip into the chat box.
    await run("osascript", ["-e", `set the clipboard to (POSIX file "${asStr(file)}")`], {
      timeout: OSA_TIMEOUT_MS,
    });
    await run("osascript", ["-e", script], { timeout: OSA_TIMEOUT_MS });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/assistive|accessibility|not allowed|1719|1743|System Events got an error/i.test(msg)) {
      return {
        ok: false,
        error:
          "macOS blocked the automation — grant Accessibility permission to the app running localcrew (Terminal/node) in System Settings → Privacy & Security → Accessibility, then retry",
      };
    }
    return { ok: false, error: `Devin handoff failed: ${msg.slice(0, 300)}` };
  }

  return {
    ok: true,
    result: `Attached ${path.basename(file)} to ${target.app} and ${autoSend ? "sent" : "typed"} the prompt`,
    targetWindow: target.app,
    attachedFile: file,
    promptSent: autoSend,
  };
}
