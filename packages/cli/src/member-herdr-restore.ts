import { chmod, lstat, unlink } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { herdrAgentKindFor, herdrSessionSourceFor, isValidAgentName, supportedAgentKindFor } from "@cairn/contract";
import { parseExistingConfig, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { agentProcessId, HERDR_CONFIG_BACKUP, isKeptHerdrBackup, loadSpawnRelayKey, LOCAL_RESUME_BUDGET_MS, parseLocalResume, readLegacyLaunchSettings, readPosixProcessStartedAtMs, readWindowsProcessStartedAtMs, requestLocalResume, UnwrittenResumeFenceError } from "@cairn/connector";
import { decodeUnixSocketPath, HerdrDaemonClient, parseHerdrAgentListResponse } from "@cairn/herdr-client";
import { herdrWindowsSocketPath } from "@cairn/host-service";
import { parse, stringify, type TomlTable } from "smol-toml";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { FENCE_CEILING_MILLISECONDS, FENCE_NOT_READY, retryAfterFenceRefusal, waitForConnectorFence } from "./fence-retry.ts";
import { installWait } from "./install-progress.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { checkMemberPathAncestors, type MemberPaths } from "./member-install-materials.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { HerdrResumeIssue, MemberHerdrRead } from "./install-shared-types.ts";
import { quotePowerShell, shellCommandLine } from "./setup-tool-platform.ts";

type RestoreTarget = NonNullable<ReturnType<typeof parseLocalResume>> & Readonly<{ cwd: string }>;
type RestoreContext = Pick<ResolvedMemberContext, "clock" | "environment" | "herdrRead" | "phases" | "platform" | "print" | "progress" | "signal" | "writeOperations">;
type RestorePaths = Pick<MemberPaths, "home" | "herdr" | "configPath">;
const HERDR_READ_MILLISECONDS = 2_000;
const STARTUP_POLL_MILLISECONDS = 100;
// Room for hundreds of saved workspaces: 347 took Herdr about 40 s to rebuild.
export const HERDR_RESTORE_CEILING_MILLISECONDS = 300_000;
const RESUME_BATCH_SIZE = 4;
const UPGRADE_INTERRUPTED = "Upgrade interrupted";
const TOML_READ = { integersAsBigInt: "asNeeded" } as const;

export class MemberHerdrConfigRecoveryError extends Error {}

type RestoredPane = Readonly<{
  pane_id?: string;
  terminal_id?: string;
  cwd?: string;
  agent?: string | null;
  agent_session?: RawAgentSnapshot["agent_session"];
}>;

function daemonReader(config: CairnConfig, connector: NonNullable<CairnConfig["connector"]>): MemberHerdrRead {
  const nodeId = config.daemon.nodeId;
  const client = new HerdrDaemonClient({
    nodeId, stateFeedUrl: config.daemon.stateFeedUrl, callDeadlineMs: HERDR_READ_MILLISECONDS,
    maxReplyFrameBytes: connector.daemon.maxFrameBytes,
  });
  client.setFeedGeneration(1);
  return (method, paneId) => method === "agent.list"
    ? client.request(nodeId, method, {}, "agent_list")
    : method === "pane.list" ? client.request(nodeId, method, {}, "pane_list")
    : client.request(nodeId, method, { pane_id: paneId }, method === "pane.get" ? "pane_info" : "pane_process_info");
}

function targetFrom(agent: RawAgentSnapshot, platform: NodeJS.Platform): RestoreTarget | undefined {
  const kind = supportedAgentKindFor(agent.agent ?? undefined);
  const session = agent.agent_session;
  if ((kind !== "claude" && kind !== "codex" && kind !== "gemini") || agent.agent !== herdrAgentKindFor(kind)
    || session?.agent !== agent.agent || session.kind !== "id" || session.source !== herdrSessionSourceFor(kind)
    || agent.name == null || !isValidAgentName(agent.name) || agent.cwd == null
    || !(platform === "win32" ? win32.isAbsolute(agent.cwd) : isAbsolute(agent.cwd))) return;
  const target = parseLocalResume({ type: "session.resume", name: agent.name, kind, paneId: agent.pane_id,
    terminalId: agent.terminal_id, cwd: agent.cwd, sessionId: session.value, duringUpgrade: true });
  return target && { ...target, cwd: agent.cwd };
}

function agentLabel(agent: RawAgentSnapshot): string {
  return agent.name != null && isValidAgentName(agent.name) ? agent.name : `${agent.agent ?? "agent"} in ${agent.pane_id}`;
}

function restoredTerminal(result: Readonly<Record<string, unknown>>, target: RestoreTarget, platform: NodeJS.Platform): string {
  const pane = result.pane as RestoredPane | null | undefined;
  const session = pane?.agent_session;
  const cwd = pane?.cwd;
  const sameDirectory = platform === "win32" && typeof cwd === "string" && win32.isAbsolute(cwd)
    ? win32.resolve(cwd).toLowerCase() === win32.resolve(target.cwd).toLowerCase() : cwd === target.cwd;
  if (pane?.pane_id !== target.paneId || typeof pane.terminal_id !== "string" || pane.terminal_id.length === 0 || pane.terminal_id === target.terminalId
    || !sameDirectory || pane.agent != null || session?.source !== herdrSessionSourceFor(target.kind)
    || session.agent !== herdrAgentKindFor(target.kind) || session.kind !== "id" || session.value !== target.sessionId) {
    throw new Error("Restored shell unconfirmed.");
  }
  return pane.terminal_id;
}

async function planResumes(read: MemberHerdrRead, platform: NodeJS.Platform) {
  const agents = parseHerdrAgentListResponse({ result: await read("agent.list") });
  const targets = agents.map(agent => {
    try { return targetFrom(agent, platform); } catch { return undefined; }
  });
  const refused = agents.filter((_agent, index) => {
    const target = targets[index];
    return target === undefined || targets.some((other, otherIndex) => otherIndex !== index && other !== undefined
      && (other.paneId === target.paneId || other.kind === target.kind && other.sessionId === target.sessionId));
  });
  return { refused: refused.map(agentLabel), targets: targets.filter(target => target !== undefined) };
}

async function uncoveredSessions(read: MemberHerdrRead, targets: readonly RestoreTarget[]): Promise<string[]> {
  const { panes } = await read("pane.list");
  if (!Array.isArray(panes)) throw new Error("Herdr pane inventory unavailable");
  return panes.flatMap((pane: RestoredPane) => {
    if (typeof pane?.pane_id !== "string") throw new Error("Herdr pane identity unavailable");
    const session = pane.agent_session;
    if (session == null || targets.some(target => target.paneId === pane.pane_id && target.terminalId === pane.terminal_id
      && session.agent === herdrAgentKindFor(target.kind) && session.source === herdrSessionSourceFor(target.kind)
      && session.kind === "id" && session.value === target.sessionId)) return [];
    return [`${session.agent} session ${session.value} in ${pane.pane_id}`];
  });
}

async function checkHerdrDirectory(paths: RestorePaths): Promise<void> {
  const problems: string[] = [];
  await checkMemberPathAncestors(paths.home, paths.herdr, problems);
  if (problems.length > 0) throw new Error("Herdr config directory is not safely writable");
}

export async function herdrConfigFile(path: string) {
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (file !== undefined && (!file.isFile() || process.getuid !== undefined && file.uid !== process.getuid())) {
    throw new Error("Herdr config is not safely writable");
  }
  return file;
}

export async function readHerdrConfig(path: string): Promise<string | null> {
  await herdrConfigFile(path);
  const bytes = await readOptionalBytes(path);
  if (bytes === undefined) return null;
  const text = decodeConfigBytes(bytes);
  if (text === undefined) throw new Error("Herdr config is not UTF-8");
  return text;
}

type HerdrSessionTable = TomlTable & { resume_agents_on_restore?: boolean };

export function sessionTable(document: TomlTable): HerdrSessionTable | undefined {
  const session = document.session;
  if (session !== undefined && (typeof session !== "object" || session instanceof Date || Array.isArray(session))) throw new Error("Invalid Herdr session config");
  if (session?.resume_agents_on_restore !== undefined && typeof session.resume_agents_on_restore !== "boolean") throw new Error("Invalid Herdr restore setting");
  return session;
}

export async function readNativeRestore(paths: RestorePaths) {
  await checkHerdrDirectory(paths);
  const path = join(paths.herdr, "config.toml");
  const backup = join(paths.herdr, HERDR_CONFIG_BACKUP);
  const unfinished = await herdrConfigFile(backup) !== undefined && !isKeptHerdrBackup(await readHerdrConfig(backup) ?? "");
  if (unfinished) return { problem: "Rerun the install to recover the Herdr restore backup." };
  const previous = await herdrConfigFile(path);
  if (previous !== undefined && previous.nlink !== 1) return { problem: "Herdr config is hard-linked." };
  const original = await readHerdrConfig(path);
  const document = parse(original ?? "", TOML_READ);
  const session = sessionTable(document);
  return { native: { path, backup, original, document, session, mode: previous === undefined ? 0o600 : previous.mode & 0o777 } };
}

async function holdNativeRestore(native: NonNullable<Awaited<ReturnType<typeof readNativeRestore>>["native"]>, context: RestoreContext): Promise<void> {
  const { path, backup, original, document, session, mode } = native;
  if (session?.resume_agents_on_restore === false) return;
  // A replacement can boot the previous definition on failure, so both definitions must read the opt-out.
  const disabled = stringify({ ...document, session: { ...session, resume_agents_on_restore: false } });
  const saved = JSON.stringify({ original, disabled, mode });
  // Persist the previous setting before publishing the opt-out so a stopped installer can recover it.
  await writeConfigFileAtomically(backup, saved, { replaceExisting: false }, context.writeOperations);
  if (await readHerdrConfig(backup) !== saved || await readHerdrConfig(path) !== original) throw new Error("Herdr config backup unconfirmed");
  await writeConfigFileAtomically(path, disabled, { replaceExisting: original !== null }, context.writeOperations);
  if (await readHerdrConfig(path) !== disabled) throw new Error("Native Herdr restore opt-out unconfirmed");
}

function restoreEditedConfig(current: string, original: string | null): string {
  const document = parse(current, TOML_READ);
  const session = sessionTable(document);
  if (session?.resume_agents_on_restore !== false) return current;
  const prior = sessionTable(parse(original ?? "", TOML_READ))?.resume_agents_on_restore;
  if (prior === undefined) delete session.resume_agents_on_restore;
  else session.resume_agents_on_restore = prior;
  // The parser verifies that the line edit changes only Cairn's temporary setting.
  const edited = current.replace(/^([ \t]*resume_agents_on_restore[ \t]*=[ \t]*)false([ \t]*(?:#[^\r\n]*)?)(\r?\n|$)/mu,
    (_line, assignment: string, suffix: string, newline: string) => {
      if (prior !== undefined) return `${assignment}${String(prior)}${suffix}${newline}`;
      return suffix.trim() === "" ? "" : `${suffix}${newline}`;
    });
  if (!isDeepStrictEqual(parse(edited, TOML_READ), document)) throw new Error("Herdr restore setting changed during restart");
  return edited;
}

/** What the config should hold again: Cairn's setting alone is undone, and a config the person removed since stays removed. */
function configToPutBack(current: string | null, { original, disabled, lasting }: { original: string | null; disabled: string; lasting: boolean }): string | null {
  if (current === null) return lasting ? null : original;
  return current === disabled ? original : restoreEditedConfig(current, original);
}

/** A write leaves the file private; one that was there keeps the mode it had. */
async function keepMode(path: string, present: Readonly<{ mode: number }> | undefined, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "win32" && present !== undefined) await chmod(path, present.mode & 0o777);
}

export async function recoverMemberHerdrConfig(paths: RestorePaths, platform: NodeJS.Platform,
  writeOperations: ResolvedMemberContext["writeOperations"], kept: "leave" | "restore" = "leave"): Promise<void> {
  const backup = join(paths.herdr, HERDR_CONFIG_BACKUP);
  try {
    const entry = await herdrConfigFile(backup);
    if (entry === undefined) return;
    await checkHerdrDirectory(paths);
    if (platform !== "win32" && (entry.mode & 0o077) !== 0) throw new Error("Herdr config backup is not private");
    const saved = await readHerdrConfig(backup);
    // A kept backup holds the value to put back at uninstall, so an upgrade must not consume it.
    if (kept === "leave" && isKeptHerdrBackup(saved ?? "")) return;
    const { original, disabled, mode } = (JSON.parse(saved ?? "") as { original?: unknown; disabled?: unknown; mode?: unknown } | null) ?? {};
    if ((original !== null && typeof original !== "string") || typeof disabled !== "string"
      || typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new Error("Invalid Herdr config backup");
    }
    const path = join(paths.herdr, "config.toml");
    const current = await readHerdrConfig(path);
    const lasting = isKeptHerdrBackup(saved ?? "");
    const restored = configToPutBack(current, { original, disabled, lasting });
    const present = lasting ? await herdrConfigFile(path) : undefined;
    if (restored !== current) {
      if (await readHerdrConfig(path) !== current) throw new Error("Herdr config changed during recovery");
      if (restored === null) await unlink(path);
      else {
        await writeConfigFileAtomically(path, restored, { replaceExisting: current !== null }, writeOperations);
        await keepMode(path, present, platform);
      }
    }
    if (await readHerdrConfig(path) !== restored) throw new Error("Herdr config restore readback failed");
    const file = await herdrConfigFile(path);
    if (!lasting && original !== null && platform !== "win32" && file?.nlink === 1 && (file.mode & 0o777) === 0o600 && mode !== 0o600) await chmod(path, mode);
    await unlink(backup);
  } catch (error) {
    throw new MemberHerdrConfigRecoveryError(`Herdr config restore failed. Retry the same install (backup at ${backup}).`, { cause: error });
  }
}

async function requestResumeWithRetry(socketPath: string, key: Buffer, target: RestoreTarget, clock: AdmissionClock, signal: AbortSignal) {
  const outcome = await retryAfterFenceRefusal(socketPath, key, clock, signal, LOCAL_RESUME_BUDGET_MS + FENCE_CEILING_MILLISECONDS,
    attempting => requestLocalResume(socketPath, key, target, attempting).then(notice => ({ notice }), (error: unknown) => ({ error })),
    result => "error" in result && result.error instanceof UnwrittenResumeFenceError && target.kind === "codex");
  if ("error" in outcome) throw outcome.error;
  return outcome.notice;
}

function runningRestoreProblem(priorText: string | undefined, paths: RestorePaths, config: CairnConfig, context: RestoreContext): string | undefined {
  const before = priorText === undefined ? undefined : parseExistingConfig(priorText, paths.configPath);
  if (before?.daemon.stateFeedUrl !== config.daemon.stateFeedUrl) return "Herdr socket would change. Stop Herdr and retry.";
  const { HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socket } = context.environment;
  if (context.platform === "win32" && pane && socket
    && herdrWindowsSocketPath(config.daemon.stateFeedUrl)?.toLowerCase() === socket.replace(/^\\\\\.\\pipe\\/iu, "").toLowerCase()) {
    return "Run the installer outside this Herdr session.";
  }
  return undefined;
}

export function memberHerdrRestore(plan: { priorText?: string | undefined; paths: RestorePaths }, config: CairnConfig, context: RestoreContext) {
  const connector = config.connector;
  if (connector === undefined) return;
  const read = context.herdrRead ?? daemonReader(config, connector);
  let targets: readonly RestoreTarget[] = [];
  let restoreProblem: string | undefined;
  // Herdr answers agent.list only from its event loop, which starts after the saved session is rebuilt; ping answers earlier.
  const waitForRestore = async (clock: AdmissionClock, signal: AbortSignal): Promise<string | undefined> => {
    const cutoff = clock.now() + HERDR_RESTORE_CEILING_MILLISECONDS;
    while (restoreProblem === undefined && !signal.aborted) {
      try {
        await read("agent.list");
        return undefined;
      } catch (error: unknown) {
        if (clock.now() < cutoff) await clock.wait(STARTUP_POLL_MILLISECONDS, signal);
        else restoreProblem = `Herdr did not finish restoring in ${String(HERDR_RESTORE_CEILING_MILLISECONDS / 1_000)} s (${error instanceof Error ? error.message : "agent.list failed"})`;
      }
    }
    return signal.aborted ? UPGRADE_INTERRUPTED : restoreProblem;
  };
  const duringRestore = <Result>(label: string, operation: (clock: AdmissionClock, signal: AbortSignal, endLine: () => void) => Promise<Result>,
    over: AbortSignal | undefined = context.signal) => {
    const clock = context.clock ?? admissionClock;
    return installWait({ phases: context.phases, print: line => context.print?.(line), progress: context.progress, signal: over, heartbeat: true },
      label, clock, endLine => operation(clock, over ?? new AbortController().signal, endLine));
  };
  // A bare herdr call follows the window's environment, so the socket setup talked to goes with it.
  const paneLookup = (paneId: string): string => {
    const socket = decodeUnixSocketPath(config.daemon.stateFeedUrl);
    const command = shellCommandLine(context.platform, ["herdr", "pane", "get", paneId]);
    return context.platform === "win32"
      ? `$env:HERDR_SOCKET_PATH=${quotePowerShell(herdrWindowsSocketPath(config.daemon.stateFeedUrl) ?? socket)}; ${command}`
      : `HERDR_SOCKET_PATH=${shellCommandLine(context.platform, [socket])} ${command}`;
  };
  // null: Herdr answered and the pane is not a confirmed restored shell. undefined: Herdr did not say.
  const unconfirmed = (target: RestoreTarget, reason: string, terminalId: string | null | undefined): HerdrResumeIssue => {
    const issue: HerdrResumeIssue = { status: "unconfirmed", paneId: target.paneId, name: target.name, reason };
    if (terminalId === null) {
      context.print?.("No in-place resume command available.");
      return issue;
    }
    if (terminalId === undefined) {
      context.print?.("Once Herdr answers, replace <terminal ID> below with terminal_id from this command:");
      context.print?.(paneLookup(target.paneId));
    }
    context.print?.("Run from another terminal with the restored pane at a shell prompt.");
    context.print?.(shellCommandLine(context.platform, [
      "cairn", "lane", "resume", target.name, "--kind", target.kind, "--pane", target.paneId,
      "--terminal", terminalId ?? "<terminal ID>", "--cwd", target.cwd, "--session", target.sessionId,
    ]));
    return issue;
  };
  const paneTerminal = async (target: RestoreTarget): Promise<string | null | undefined> => {
    const reply = await read("pane.get", target.paneId).catch(() => undefined);
    if (reply === undefined) return undefined;
    try { return restoredTerminal(reply, target, context.platform); } catch { return null; }
  };
  const leftOut = async (reason: string): Promise<HerdrResumeIssue[]> => {
    const pending = targets;
    targets = [];
    const issues: HerdrResumeIssue[] = [];
    for (let offset = 0; offset < pending.length; offset += RESUME_BATCH_SIZE) {
      issues.push(...await Promise.all(pending.slice(offset, offset + RESUME_BATCH_SIZE).map(async target => {
        return unconfirmed(target, reason, await paneTerminal(target));
      })));
    }
    return issues;
  };
  const interrupted = async (reason = UPGRADE_INTERRUPTED, over?: AbortSignal): Promise<HerdrResumeIssue[]> => {
    if (targets.length === 0) return [];
    return duringRestore("waiting for Herdr to restore", async (clock, signal, endLine) => {
      const problem = await waitForRestore(clock, signal);
      endLine();
      return leftOut(problem === undefined || signal.aborted ? reason : `${reason}; ${problem}`);
    }, over);
  };
  const preflight = async (running: boolean) => {
    const problem = running ? runningRestoreProblem(plan.priorText, plan.paths, config, context) : undefined;
    if (problem !== undefined) return { problem };
    const captured = running ? await planResumes(read, context.platform).catch(() => undefined) : { targets: [], refused: [] };
    if (captured === undefined) return { problem: "Herdr agent list unreadable." };
    if (captured.refused.length > 0) return { problem: `Cannot safely resume ${captured.refused.join(", ")}. Herdr restart refused.` };
    const unverified = context.platform === "win32" ? captured.targets.filter(target => target.kind === "codex") : [];
    if (unverified.length > 0) return { problem: `Windows Codex hook trust unverified in ${unverified.map(target => `${target.paneId} (${target.name})`).join(", ")}.` };
    const restoreConfig = await readNativeRestore(plan.paths).catch(() => ({ problem: "Cannot verify Herdr restore config.", native: undefined }));
    if (restoreConfig.native === undefined) return { problem: restoreConfig.problem };
    if (captured.targets.length > 0 && restoreConfig.native.session?.resume_agents_on_restore !== false) {
      const uncovered = await uncoveredSessions(read, captured.targets).catch(() => undefined);
      if (uncovered === undefined) return { problem: "Herdr pane inventory unreadable." };
      if (uncovered.length > 0) return { problem: `Cannot safely resume ${uncovered.join(", ")}. Herdr restart refused.` };
    }
    return { captured: captured.targets, native: restoreConfig.native };
  };
  return {
    async prepare(this: void, running: boolean, beforeStop: boolean): Promise<string | undefined> {
      const planned = await preflight(running);
      if (planned.problem !== undefined || !beforeStop) return planned.problem;
      if (planned.captured.length === 0) {
        context.print?.(running ? "No attached agents captured." : "Herdr was stopped. Its restore setting applies.");
        return;
      }
      const withSettings = await Promise.all(planned.captured.map(async target => {
        const process = await read("pane.process_info", target.paneId).catch(() => undefined);
        const info = process?.process_info;
        if (typeof info !== "object" || info === null || !("pane_id" in info) || info.pane_id !== target.paneId) return target;
        const legacySettings = readLegacyLaunchSettings(target.kind, info, target);
        const settings = { ...target, ...(legacySettings === undefined ? {} : { legacySettings }) };
        const pid = agentProcessId(info);
        if (pid === undefined || legacySettings?.permissionMode === "default") return settings;
        const startedAtMs = context.platform === "win32" ? await readWindowsProcessStartedAtMs(pid, HERDR_READ_MILLISECONDS)
          : legacySettings === undefined ? undefined : await readPosixProcessStartedAtMs({ pid, timeoutMs: HERDR_READ_MILLISECONDS,
            maxBufferBytes: connector.uplink.processTableMaxBufferBytes });
        return startedAtMs === undefined ? settings : { ...settings, priorProcess: { pid, startedAtMs } };
      }));
      const confirmed = await preflight(running);
      if (confirmed.problem !== undefined) return confirmed.problem;
      if (!isDeepStrictEqual(confirmed.captured, planned.captured)) return "Attached agents changed. Herdr restart refused.";
      try { await holdNativeRestore(confirmed.native, context); }
      catch { return "Cannot disable Herdr native restore. Herdr restart refused."; }
      targets = withSettings;
      return undefined;
    },
    /** Holds the caller until Herdr has rebuilt its session, so its own readiness checks do not run out meanwhile. */
    async restored(this: void): Promise<void> {
      if (targets.length > 0) await duringRestore("waiting for Herdr to restore", waitForRestore);
    },
    /** `over` replaces the caller's cancel signal, for resumes that must finish after one. */
    async finish(over?: AbortSignal): Promise<HerdrResumeIssue[]> {
      if (targets.length === 0) return [];
      const issues = await duringRestore("resuming saved sessions", async (clock, signal, endLine) => {
        const problem = await waitForRestore(clock, signal);
        if (problem !== undefined) { endLine(); return leftOut(problem); }
        const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
        const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot).catch(() => undefined);
        if (key === undefined) { endLine(); return leftOut("Connector credential unavailable"); }
        try {
          const fenceReady = await waitForConnectorFence(socketPath, key, clock, clock.now() + FENCE_CEILING_MILLISECONDS, signal);
          const issues: HerdrResumeIssue[] = [];
          for (let offset = 0; offset < targets.length; offset += RESUME_BATCH_SIZE) {
            const batch = await Promise.all(targets.slice(offset, offset + RESUME_BATCH_SIZE).map(async target => {
              let terminalId: string | null | undefined;
              let reason = fenceReady ? "Restored shell unconfirmed" : FENCE_NOT_READY;
              try {
                if (!signal.aborted) terminalId = await paneTerminal(target);
                if (fenceReady && typeof terminalId === "string") {
                  const notice = await requestResumeWithRetry(socketPath, key, { ...target, terminalId, priorTerminalId: target.terminalId }, clock, signal);
                  endLine();
                  if (notice !== undefined) return { status: "defaulted", paneId: target.paneId, name: target.name, reason: notice } satisfies HerdrResumeIssue;
                  context.print?.(`Resume sent to ${target.name}.`);
                  return;
                }
              } catch (error: unknown) {
                if (typeof terminalId === "string") reason = error instanceof Error ? error.message : "Session resume failed";
              }
              endLine();
              return unconfirmed(target, signal.aborted ? UPGRADE_INTERRUPTED : reason, terminalId);
            }));
            for (const issue of batch) if (issue !== undefined) issues.push(issue);
          }
          return issues;
        } finally { key.fill(0); }
      }, over);
      targets = [];
      return issues;
    },
    interrupted,
    /** The agents a restart would resume now, by name. */
    async attached(): Promise<string[]> {
      return (await planResumes(read, context.platform)).targets.map(target => target.name);
    },
    /** Why Herdr does not answer yet; clears it, so a restarted old Herdr gets its own wait. */
    async answering(): Promise<string | undefined> {
      const problem = await duringRestore("waiting for Herdr to restore", waitForRestore);
      restoreProblem = undefined;
      return problem;
    },
  };
}
