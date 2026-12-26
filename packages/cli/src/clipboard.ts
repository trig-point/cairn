import { spawn } from "node:child_process";
import { copyPrivateText } from "@cairn/host-service/windows-powershell";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

type ClipboardPrograms = Readonly<{ copy: readonly [string, ...string[]]; paste: readonly [string, ...string[]] }>;

const DARWIN: readonly ClipboardPrograms[] = [{ copy: ["/usr/bin/pbcopy"], paste: ["/usr/bin/pbpaste"] }];
const LINUX: readonly ClipboardPrograms[] = [
  { copy: ["wl-copy"], paste: ["wl-paste", "--no-newline"] },
  { copy: ["xclip", "-selection", "clipboard"], paste: ["xclip", "-selection", "clipboard", "-o"] },
];

/** Undefined when the program is missing or fails. A copy ends at its exit, not at its closed pipes: wl-copy and xclip leave a child that serves the clipboard. */
function run([program, ...argumentsList]: readonly [string, ...string[]], input: string | undefined, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Spawn's own timeout keeps the command open for its whole length when the program is missing.
    const child = spawn(program, argumentsList, { env: environment, stdio: ["pipe", input === undefined ? "pipe" : "ignore", "ignore"],
      signal: AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS), windowsHide: true });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stdin?.on("error", () => { resolve(undefined); });
    child.once("error", () => { resolve(undefined); });
    child.once(input === undefined ? "close" : "exit", (code: number | null) => { resolve(code === 0 ? output : undefined); });
    child.stdin?.end(input);
  });
}

/** Whether the clipboard now holds the text, read back from it. A copy that is not confirmed is emptied, as far as its program can. The text goes over stdin, so no process list shows it. */
export async function copyToClipboard(text: string, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): Promise<boolean> {
  if (platform === "win32") return await copyPrivateText(text);
  for (const { copy, paste } of platform === "darwin" ? DARWIN : LINUX) {
    if (await run(copy, text, environment) !== undefined && await run(paste, undefined, environment) === text) return true;
    await run(copy, "", environment);
  }
  return false;
}
