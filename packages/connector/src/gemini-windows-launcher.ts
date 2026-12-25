import { randomUUID } from "node:crypto";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { quotePowerShell } from "@cairn/host-service";
import { writeFileDurably } from "./durable-write.ts";
import type { GeminiChildEnvironment } from "./gemini-launch-env.ts";
import { takeGeminiArguments, type GeminiStarterArguments } from "./gemini-starter.ts";
import { argvDigest, type PreparedManagedLauncher } from "./managed-pane-launch.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

const EXIT_POLL_MS = 60_000;

/** The one owner-only folder for every file of a Windows Gemini launch; files lie flat in it and inherit its access list. */
export async function protectGeminiLaunchRoot(stateRoot: string,
  windowsPrivacy: Pick<WindowsPrivacy, "makePrivateDirectory">): Promise<string | undefined> {
  const root = join(stateRoot, "gemini-windows");
  return await windowsPrivacy.makePrivateDirectory(root) ? root : undefined;
}

export type WindowsPaneShellKind = "ps" | "cmd";

/** The line typed into the pane. It holds paths only; undefined when cmd can't quote one of them. */
export function geminiLaunchLine(shell: WindowsPaneShellKind, words: readonly string[]): string | undefined {
  if (shell === "ps") return `& ${words.map(quotePowerShell).join(" ")}`;
  // An interactive cmd expands % and ! inside quotes, and has no way to escape them there.
  return words.some(word => /[%!"\r\n]/u.test(word)) ? undefined : words.map(word => `"${word}"`).join(" ");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, error => {
    if (isMissing(error)) return false;
    throw error;
  });
}

/** Takes the arguments file from the starter; false when the starter took it first. */
async function cancel(argumentsFile: string, cancelled: string): Promise<boolean> {
  if (!await takeGeminiArguments(argumentsFile)) return await exists(cancelled);
  await rename(argumentsFile, cancelled);
  return true;
}

async function claimingProcess(root: string, id: string): Promise<number | undefined> {
  const prefix = `${id}.claim-`;
  const claim = (await readdir(root)).find(name => name.startsWith(prefix));
  const pid = Number(claim?.slice(prefix.length));
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function removeLaunchFiles(root: string, id: string): Promise<void> {
  const names = (await readdir(root)).filter(name => name.startsWith(`${id}.`));
  await Promise.all(names.map(name => rm(join(root, name), { force: true })));
}

/** Removes this launch's own files, and nothing of agy's, once every process named has ended. */
async function removeAfterExit(root: string, id: string, pids: readonly number[],
  onError?: (error: unknown) => void, onExit?: () => void): Promise<void> {
  if (pids.some(isRunning)) {
    setTimeout(() => { void removeAfterExit(root, id, pids, onError, onExit); }, EXIT_POLL_MS).unref();
    return;
  }
  try {
    onExit?.();
    await removeLaunchFiles(root, id);
  } catch (error) { onError?.(error); }
}

export type GeminiWindowsLaunch = Readonly<{
  /** From `protectGeminiLaunchRoot`. */
  root: string;
  shell: WindowsPaneShellKind;
  executable: string;
  args: readonly string[];
  childEnv: GeminiChildEnvironment;
  /** The role and attempt variables of this launch. */
  variables: Readonly<Record<string, string>>;
}>;

/** The Windows form of `prepareManagedLauncher`; undefined when the pane's shell can't quote a path. */
export function prepareGeminiWindowsLauncher(launch: GeminiWindowsLaunch): PreparedManagedLauncher | undefined {
  const { root, executable, args, childEnv } = launch;
  const id = randomUUID();
  const argumentsFile = join(root, `${id}.args.json`);
  const cancelled = join(root, `${id}.cancelled`);
  const starter = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./gemini-starter.ts" : "./gemini-starter.js", import.meta.url));
  const command = geminiLaunchLine(launch.shell, [process.execPath, starter, argumentsFile]);
  if (command === undefined) return undefined;
  const request: GeminiStarterArguments = { executable, args, set: { ...launch.variables, ...childEnv.set }, unset: childEnv.unset };
  const written = writeFileDurably(argumentsFile, JSON.stringify(request), 0o600);
  if (!written.written) throw new Error(written.error);
  let disarming: Promise<boolean> | undefined;
  const disarm = () => disarming ??= cancel(argumentsFile, cancelled);
  const ownerPid = () => claimingProcess(root, id);
  return {
    kind: "gemini",
    marker: { link: executable, script: argumentsFile, argvDigest: argvDigest([executable, ...args]), childEnv,
      record: join(root, `${id}.record.json`) },
    disarm, ownerPid, durable: true, command,
    async armed() {
      return disarming === undefined && await exists(argumentsFile) && !await exists(join(root, `${id}.taken`));
    },
    async finish(pid, settle, onRetirementError, onExit) {
      const disarmed = await disarm();
      if (!settle?.(disarmed)) return;
      if (disarmed) return await removeLaunchFiles(root, id);
      const pids = [pid, await ownerPid()].filter(found => found !== undefined);
      // With no process to watch, the files stay: nothing shows that the launch is over.
      if (pids.length > 0) await removeAfterExit(root, id, pids, onRetirementError, onExit);
    },
  };
}

/** Removes inputs nobody claimed within `maxAgeMs`. Claimed launches stay until their processes are seen to end. */
export async function expireGeminiLaunches(root: string, maxAgeMs: number, nowMs: number): Promise<void> {
  for (const name of await readdir(root)) {
    const id = /^(.+)\.(?:args\.json|cancelled)$/u.exec(name)?.[1];
    if (id === undefined) continue;
    const path = join(root, name);
    const modifiedAtMs = await stat(path).then(entry => entry.mtimeMs, error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (modifiedAtMs === undefined || nowMs - modifiedAtMs <= maxAgeMs) continue;
    // Cancelled before it is removed, so a starter running now either wins the file or gets nothing.
    if (name.endsWith(".cancelled") || await cancel(path, join(root, `${id}.cancelled`))) await removeLaunchFiles(root, id);
  }
}
