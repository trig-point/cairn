import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fingerprintNativeExecutable } from "./claude-profile-install.ts";
import type { ClaudeInvocation } from "./claude-profile-launch.ts";
import { foregroundShellVerdict } from "./environment-probe.ts";
import { agentProcessId, harnessArgv } from "./launch-readback.ts";
import { prepareManagedLauncher, shellArguments, type PreparedManagedLauncher } from "./managed-pane-launch.ts";

const run = promisify(execFile);
const PANE_ENVIRONMENT = [
  "HERDR_BIN_PATH", "HERDR_CLIENT_SOCKET_PATH", "HERDR_CONFIG_PATH", "HERDR_ENV",
  "HERDR_PANE_ID", "HERDR_SESSION", "HERDR_SOCKET_PATH", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID",
];
const inheritedGitHub = /^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/iu;

type DaemonRead = (method: string, params: Record<string, unknown>, result: string) => Promise<Readonly<Record<string, unknown>>>;
type PaneBinding = Readonly<{
  paneId: string; terminalId: string; sessionId: string; name: string;
  sequence(): number;
  read: DaemonRead; send: DaemonRead; recoveryRead: DaemonRead;
  write: (text: string, launcher?: PreparedManagedLauncher) => Promise<void>;
  marked?: boolean;
  launcherRoot?: string | undefined;
  finishMarked?(launcher: PreparedManagedLauncher, pid: number | undefined, ready: boolean): Promise<void>;
  recordVerification?(): void;
}>;

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : undefined;
}

export function claudeResumeShellArguments(values: readonly string[]): string {
  if (values.some(value => value.includes("\0"))) throw new Error("Invalid Claude launch argument.");
  return shellArguments(values);
}

function launchScript(invocation: ClaudeInvocation, paneId: string, link: string, bindings: string): string {
  const args = claudeResumeShellArguments([link, ...invocation.flags]);
  const environment = Object.entries(invocation.env).flatMap(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error("Invalid Claude launch environment key.");
    return value === undefined || name.startsWith("HERDR_") || inheritedGitHub.test(name)
      ? [] : [`${name}=${value}`];
  });
  const save = claudeResumeShellArguments([bindings]);
  const inherited = invocation.env.CLAUDE_ENV_FILE === undefined ? [...PANE_ENVIRONMENT, "CLAUDE_ENV_FILE"] : PANE_ENVIRONMENT;
  const keep = inherited.map(name =>
    `if [ "\${${name}+set}" = set ]; then
  assignment="${name}=\${${name}}"
  /usr/bin/printf '%s\\0' "$assignment" >> ${save} || exit 1
  set -- "$assignment" "$@"
fi`);
  return [
    "umask 077", `[ "$HERDR_PANE_ID" = ${claudeResumeShellArguments([paneId])} ] || exit 1`,
    `[ "$HERDR_ENV" = 1 ] || exit 1`, `cd ${claudeResumeShellArguments([invocation.cwd])} || exit 1`,
    `: > ${save} || exit 1`, `set -- ${claudeResumeShellArguments(environment)} ${args}`,
    ...keep, '/bin/rm -f "$0" || exit 1', 'exec /usr/bin/env -i "$@"', "",
  ].join("\n");
}

async function foreground(read: DaemonRead, binding: PaneBinding): Promise<unknown> {
  const target = { pane_id: binding.paneId };
  const pane = await read("pane.get", target, "pane_info");
  if (asRecord(pane.pane)?.terminal_id !== binding.terminalId) throw new Error("Claude resume pane changed.");
  return (await read("pane.process_info", target, "pane_process_info")).process_info;
}

async function listed(binding: PaneBinding) {
  const { agents } = await binding.read("agent.list", {}, "agent_list");
  if (!Array.isArray(agents)) throw new Error("Herdr agent list is unavailable.");
  return agents.map(asRecord).find(agent => agent?.pane_id === binding.paneId
    && agent.terminal_id === binding.terminalId && agent.agent === "claude");
}

async function poll<TValue>(signal: AbortSignal, read: () => Promise<TValue | undefined>): Promise<TValue> {
  for (;;) {
    signal.throwIfAborted();
    const value = await read();
    if (value !== undefined) return value;
    await delay(100, undefined, { signal });
  }
}

async function verifyProcess(
  invocation: ClaudeInvocation, pid: number, bindings: string, paneId: string, signal: AbortSignal,
): Promise<void> {
  const options = { cwd: invocation.cwd, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, signal, windowsHide: true } as const;
  const { stdout: mapping } = await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd,txt", "-Fin"], options);
  const { ino } = await stat(invocation.executable, { bigint: true });
  if (!mapping.includes(`\ni${ino}\nn${invocation.executable}\n`)
    || !mapping.includes(`\nn${invocation.cwd}\n`)) throw new Error("Claude executable or working directory changed.");
  const fingerprint = await fingerprintNativeExecutable(invocation.executable, signal);
  if (fingerprint.path !== invocation.executable || fingerprint.sha256 !== invocation.sha256) {
    throw new Error("Claude executable changed at launch.");
  }
  const inherited = (await readFile(bindings, "utf8")).split("\0").filter(Boolean);
  if (!inherited.includes(`HERDR_PANE_ID=${paneId}`) || !inherited.includes("HERDR_ENV=1")) {
    throw new Error("Claude pane environment is unavailable.");
  }
  const { stdout } = await run("/bin/ps", ["eww", "-p", String(pid), "-o", "command="], options);
  const expected = [
    ...inherited.reverse(),
    ...Object.entries(invocation.env).flatMap(([name, value]) =>
      value === undefined || name.startsWith("HERDR_") || inheritedGitHub.test(name) ? [] : [`${name}=${value}`]),
  ];
  if (!stdout.trimEnd().endsWith(` ${expected.join(" ")}`)) throw new Error("Claude process environment changed.");
}

async function nativeSession(invocation: ClaudeInvocation, pid: number, signal: AbortSignal) {
  const { stdout } = await run(invocation.executable, ["agents", "--json"], {
    env: invocation.env, cwd: invocation.cwd, signal, windowsHide: true,
  });
  const active: unknown = JSON.parse(stdout);
  if (!Array.isArray(active)) throw new Error("Claude session registry is unavailable.");
  return active.map(asRecord).find(session => session?.pid === pid && session.cwd === invocation.cwd);
}

export async function resumeClaudeInPane(invocation: ClaudeInvocation, binding: PaneBinding): Promise<number> {
  const signal = invocation.signal;
  if (foregroundShellVerdict(await foreground(binding.read, binding)) !== "qualified") {
    throw new Error("Claude resume pane shell is unavailable.");
  }
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-claude-resume-"));
  const link = join(directory, "claude");
  const script = join(directory, "launch");
  const bindings = join(directory, "pane-env");
  let launchPid: number | undefined;
  let marked: PreparedManagedLauncher | undefined;
  let verifiedNative = false;
  let ready = false;
  try {
    if (binding.marked === true) {
      marked = await prepareManagedLauncher("claude", invocation.executable, binding.paneId, invocation.flags, (marker, environment) => {
        invocation = { ...invocation, env: { ...invocation.env, CAIRN_START_ATTEMPT: environment } };
        return launchScript(invocation, binding.paneId, marker.link, bindings);
      }, binding.launcherRoot);
    } else {
      await symlink(invocation.executable, link);
      await writeFile(script, launchScript(invocation, binding.paneId, link, bindings), { mode: 0o600, flag: "wx" });
    }
    if (foregroundShellVerdict(await foreground(binding.read, binding)) !== "qualified") {
      throw new Error("Claude resume pane shell changed.");
    }
    signal.throwIfAborted();
    // Keep credentials and launch arguments out of the pane's scrollback and shell history.
    await binding.write(marked?.command ?? claudeResumeShellArguments(["/bin/sh", script]), marked);
    const expected = JSON.stringify([marked?.marker.link ?? link, ...invocation.flags]);
    const pid = await poll(signal, async () => {
      const info = await foreground(binding.read, binding);
      return JSON.stringify(harnessArgv(info)) === expected ? agentProcessId(info) : undefined;
    });
    launchPid = pid;
    await verifyProcess(invocation, pid, bindings, binding.paneId, signal);
    const native = await poll(signal, async () => {
      const active = await nativeSession(invocation, pid, signal);
      if (active !== undefined && active.sessionId !== binding.sessionId) throw new Error("Claude resumed a different UUID.");
      return active?.status === "idle" ? active : undefined;
    });
    const agent = await poll(signal, async () => await listed(binding));
    invocation.verify();
    const assertForeground = async () => {
      const current = await foreground(binding.read, binding);
      if (agentProcessId(current) !== pid || JSON.stringify(harnessArgv(current)) !== expected) {
        throw new Error("Claude foreground process changed.");
      }
    };
    await assertForeground();
    const reported = asRecord(agent.agent_session)?.value;
    if (reported !== undefined && reported !== native.sessionId) throw new Error("Herdr listed a different Claude UUID.");
    verifiedNative = true;
    binding.recordVerification?.();
    if (reported === undefined) {
      await binding.send("pane.report_agent_session", { pane_id: binding.paneId, source: "herdr:claude",
        agent: "claude", agent_session_id: native.sessionId, seq: binding.sequence() }, "ok");
    }
    await assertForeground();
    await binding.send("agent.rename", { target: binding.paneId, name: binding.name }, "agent_info");
    await poll(signal, async () => {
      const record = await listed(binding);
      return record?.name === binding.name && asRecord(record.agent_session)?.value === binding.sessionId ? true : undefined;
    });
    await assertForeground();
    invocation.verify();
    ready = true;
    return 0;
  } catch (error) {
    await rm(script, { force: true });
    if (marked !== undefined && verifiedNative) throw new AggregateError([error], "Claude resume acknowledgement unavailable.", { cause: error });
    try {
      await marked?.disarm();
      await stopOwnedLaunch(binding, marked === undefined ? [link, script] : [marked.marker.link, marked.marker.script],
        launchPid ?? await marked?.ownerPid());
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Claude resume cleanup could not be verified.", { cause: cleanup });
    }
    throw error;
  } finally {
    if (marked !== undefined) {
      if (binding.finishMarked === undefined) await marked.finish(launchPid);
      else await binding.finishMarked(marked, launchPid, ready);
    }
    await rm(directory, { recursive: true, force: true });
  }
}

async function stopOwnedLaunch(binding: PaneBinding, paths: readonly string[], launchPid: number | undefined): Promise<void> {
  const readOwnedPid = async () => {
    const info = await foreground(binding.recoveryRead, binding);
    return harnessArgv(info)?.some(arg => paths.includes(arg)) ? agentProcessId(info) : undefined;
  };
  const pid = await readOwnedPid();
  if (pid === undefined) {
    if (launchPid !== undefined && !processExited(launchPid)) throw new Error("Claude left the original foreground.");
    return;
  }
  process.kill(pid, "SIGTERM");
  const grace = AbortSignal.timeout(2_000);
  const exited = () => Promise.resolve(processExited(pid));
  try {
    await poll(grace, exited);
  } catch (error) {
    if (!grace.aborted || await readOwnedPid() !== pid) throw error;
    process.kill(pid, "SIGKILL");
    await poll(AbortSignal.timeout(2_000), exited);
  }
}

function processExited(pid: number): true | undefined {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}
