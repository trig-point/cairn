import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { readLaunchdPlist } from "./launchd-plist.ts";
import type { ServiceToolRunner } from "./command-policy.ts";

export const LAUNCH_DAEMONS_DIRECTORY = "/Library/LaunchDaemons";
export const SYSTEM_LAUNCHCTL = "/bin/launchctl";
const SUDO = "/usr/bin/sudo";
const PRIVILEGES = "LaunchDaemon changes require administrator privileges";
export const UPDATE_NEEDS_SUDO = "Run sudo -v in this terminal, then run the update again.";
export const REMOVAL_NEEDS_SUDO = "Run sudo -v in this terminal, then run the command again.";
const RERUN_ADVICE = "Run sudo -v as the Cairn user, then rerun the command.";
const SUDO_HINT = `${PRIVILEGES}. ${RERUN_ADVICE}`;

type Account = Readonly<{ username: string; homedir: string }>;
function sudoInvocation(program: string, args: readonly string[]) {
  return { executable: SUDO, arguments: ["-n", program, ...args] };
}

/** When a Mac starts Cairn's connector and Herdr. Only the service file's place differs; the job behind the link is the same. */
export type LaunchdStartChoice = "sign-in" | "machine";
export type LaunchdBootOptions = Readonly<{
  labels: readonly string[];
  /** Absent keeps what is installed. */
  start?: LaunchdStartChoice;
  directory?: string;
  account?: Account;
}>;

export function launchdRemovalCommand(path: string): string {
  return `${SUDO} /bin/rm -f '${path.replaceAll("'", "'\\''")}'`;
}

export function createLaunchdDaemon(boot: LaunchdBootOptions, userId: number | undefined, runTool: ServiceToolRunner) {
  const directory = boot.directory ?? LAUNCH_DAEMONS_DIRECTORY;
  const owner = boot.directory === undefined ? 0 : undefined;
  const definitionPath = (label: string) => join(directory, `${label}.plist`);
  function account(): Account {
    const selected = boot.account ?? userInfo();
    if (userId === undefined || userId <= 0 || !selected.username || selected.username === "root") {
      throw new Error("Run Cairn as the account that will run the LaunchDaemons. Use sudo -v to authorize system changes.");
    }
    return selected;
  }
  async function read(label: string): Promise<string | undefined> {
    const path = definitionPath(label);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info === undefined) return undefined;
    if (!info.isFile() || (owner !== undefined && (info.uid !== owner || (info.mode & 0o022) !== 0))) {
      throw new Error(`${path} must be a regular root-owned plist writable only by root.`);
    }
    const text = await readFile(path, "utf8");
    const principal = readLaunchdPlist(text)?.get("UserName");
    if (principal?.kind !== "string" || principal.value !== account().username) {
      throw new Error(`${path} must specify the current Cairn account in UserName.`);
    }
    return text;
  }
  async function identity(home: string | undefined) {
    const current = account();
    if (home !== current.homedir) throw new Error("LaunchDaemon HOME must match the Cairn account's home directory.");
    const result = await runTool("/usr/bin/id", ["-gn"]);
    const group = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[\p{L}\p{N}_.-]+$/u.test(group)) throw new Error("Cannot determine the Cairn account's primary group with id -gn.");
    return { username: current.username, group };
  }
  /** `refusal`, when given, is the whole answer to a missing sudo ticket. */
  async function authorize(refusal?: string): Promise<string | undefined> {
    let detail: string;
    try {
      account();
      const result = await runTool(SUDO, ["-n", "-v"]);
      if (result.exitCode === 0) return undefined;
      if (refusal !== undefined) return refusal;
      detail = result.stderr.trim();
    } catch (error) {
      detail = message(error);
    }
    return detail === "" ? SUDO_HINT : `${PRIVILEGES} (${detail}). ${RERUN_ADVICE}`;
  }
  async function elevated(program: string, args: readonly string[], signal?: AbortSignal, input?: string) {
    const invocation = sudoInvocation(program, args);
    const result = await runTool(invocation.executable, invocation.arguments, signal, input);
    if (result.exitCode !== 0 && /^sudo:/mu.test(result.stderr)) return { ...result, stderr: `${SUDO_HINT} ${result.stderr.trim()}` };
    return result;
  }
  async function fileCommand(program: string, args: readonly string[], input?: string): Promise<void> {
    const result = await elevated(program, args, undefined, input);
    if (result.exitCode !== 0) throw new Error(`${program}: ${result.stderr.trim() || `exited ${String(result.exitCode)}`}`);
  }
  const remove = (path: string) => fileCommand("/bin/rm", ["-f", path]);
  async function publish(text: string, path: string, fresh: boolean) {
    const copy = `${path}.next-${randomUUID()}`;
    let error: string | undefined;
    try {
      await fileCommand("/usr/bin/install", ["-o", "root", "-g", "wheel", "-m", "0644", "/dev/null", copy]);
      await fileCommand("/usr/bin/tee", [copy], text);
      if (await readFile(copy, "utf8") !== text) throw new Error(`LaunchDaemon staging verification failed at ${copy}.`);
      if (fresh) await fileCommand("/bin/ln", [copy, path]);
      else await fileCommand("/bin/mv", ["-f", copy, path]);
    } catch (failure) {
      error = message(failure);
    }
    const cleanupWarning = fresh || error !== undefined ? await remove(copy).then(
      () => undefined,
      (failure: unknown) => `Could not remove LaunchDaemon staging file: ${message(failure)}. Run ${launchdRemovalCommand(copy)}.`,
    ) : undefined;
    return { error, cleanupWarning };
  }
  return { owner, definitionPath, username: () => account().username, read, identity, authorize, elevated, remove, publish };
}

export type LaunchdDaemon = ReturnType<typeof createLaunchdDaemon>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
