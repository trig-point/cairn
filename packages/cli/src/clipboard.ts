import { spawn } from "node:child_process";
import { copyPrivateText, type ClipboardCopy } from "@cairn/host-service/windows-powershell";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

type ClipboardPrograms = Readonly<{ copy: readonly [string, ...string[]]; paste: readonly [string, ...string[]] }>;

const DARWIN: readonly ClipboardPrograms[] = [{ copy: ["/usr/bin/pbcopy"], paste: ["/usr/bin/pbpaste"] }];
const LINUX: readonly ClipboardPrograms[] = [
  { copy: ["wl-copy"], paste: ["wl-paste", "--no-newline"] },
  { copy: ["xclip", "-selection", "clipboard"], paste: ["xclip", "-selection", "clipboard", "-o"] },
];

const TIMED_OUT = Symbol("timed out");

/** Undefined when the program is missing or fails. A copy ends at its exit, not at its closed pipes: wl-copy and xclip leave a child that serves the clipboard. */
function run([program, ...argumentsList]: readonly [string, ...string[]], input: string | undefined, environment: NodeJS.ProcessEnv, limit: AbortSignal): Promise<string | typeof TIMED_OUT | undefined> {
  return new Promise((resolve) => {
    // Spawn's own timeout keeps the command open for its whole length when the program is missing.
    const child = spawn(program, argumentsList, { env: environment, stdio: ["pipe", input === undefined ? "pipe" : "ignore", "ignore"],
      signal: limit, windowsHide: true });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stdin?.on("error", () => { resolve(undefined); });
    child.once("error", (error) => { resolve(error.name === "AbortError" ? TIMED_OUT : undefined); });
    child.once(input === undefined ? "close" : "exit", (code: number | null) => { resolve(code === 0 ? output : undefined); });
    child.stdin?.end(input);
  });
}

/** Copies the text and reads it back. A copy that does not match is emptied. The text goes over stdin, so no process list shows it. */
export async function copyToClipboard(text: string, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv,
  limit?: () => AbortSignal): Promise<ClipboardCopy> {
  if (platform === "win32") return await copyPrivateText(text, limit);
  const ends = limit ?? (() => AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS));
  let outcome: ClipboardCopy = "not-copied";
  for (const { copy, paste } of platform === "darwin" ? DARWIN : LINUX) {
    const written = await run(copy, text, environment, ends());
    // A program that is missing or refuses has put nothing on the clipboard.
    if (written === undefined) continue;
    if (written !== TIMED_OUT && await run(paste, undefined, environment, ends()) === text) return "copied";
    if (typeof await run(copy, "", environment, ends()) !== "string") outcome = "unconfirmed";
  }
  return outcome;
}
