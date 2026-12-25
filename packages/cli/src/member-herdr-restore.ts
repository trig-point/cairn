import { chmod, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { herdrAgentKindFor, isValidAgentName } from "@cairn/contract";
import { parseExistingConfig, resolveDispatchRosterPath, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { AgentNotBack, RawAgentSnapshot } from "@cairn/contract/fleet";
import { askAgentRestarts, HERDR_CONFIG_BACKUP, herdrUpgradeLockPath, isKeptHerdrBackup, loadSpawnRelayKey, LOCAL_RESUME_BUDGET_MS, readAgentIdentities, resolveAgentIdentitiesPath, type AgentIdentityRecord } from "@cairn/connector";
import { HerdrDaemonClient, parseHerdrAgentListResponse } from "@cairn/herdr-client";
import { herdrWindowsSocketPath, type RunLock } from "@cairn/host-service";
import { parse, type TomlTable } from "smol-toml";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { installWait } from "./install-progress.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { checkMemberPathAncestors, type MemberPaths } from "./member-install-materials.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { HerdrResumeIssue, MemberHerdrRead } from "./install-shared-types.ts";

type RestoreContext = Pick<ResolvedMemberContext, "clock" | "environment" | "herdrRead" | "phases" | "platform" | "print" | "progress" | "signal" | "writeOperations">;
type RestorePaths = Pick<MemberPaths, "home" | "herdr" | "configPath">;
const HERDR_READ_MILLISECONDS = 2_000;
const STARTUP_POLL_MILLISECONDS = 100;
const RETURN_POLL_MILLISECONDS = 1_000;
// Room for hundreds of saved workspaces: 347 took Herdr about 40 s to rebuild.
export const HERDR_RESTORE_CEILING_MILLISECONDS = 300_000;
// The connector holds the upgrade lock while any start of it runs, one resume budget at a time.
export const UPGRADE_LOCK_CEILING_MILLISECONDS = 3 * LOCAL_RESUME_BUDGET_MS;
const UPGRADE_INTERRUPTED = "Upgrade interrupted";
const UPGRADE_LOCK_BUSY = "Cairn is still restarting agents. Retry in a few minutes.";
const TOML_READ = { integersAsBigInt: "asNeeded" } as const;

export class MemberHerdrConfigRecoveryError extends Error {}

/** An agent Cairn brings back, as it ran before Herdr stopped. */
type Expected = Readonly<{ paneId: string; kind: string; name: string | undefined; label: string; sessionId: string | undefined }>;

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

function expectedFrom(agent: RawAgentSnapshot, record: AgentIdentityRecord): Expected {
  const name = agent.name != null && isValidAgentName(agent.name) ? agent.name : record.lastName;
  return { paneId: agent.pane_id, kind: record.agentKind, name, label: name ?? `${record.agentKind} in ${agent.pane_id}`, sessionId: record.tuple.value };
}

/** The connector starts only what it has an attached record of; anything else comes back as a shell. */
function recordOf(agent: RawAgentSnapshot, records: readonly AgentIdentityRecord[]): AgentIdentityRecord | undefined {
  return records.find(record => record.attached !== undefined && (record.tuple.value === agent.agent_session?.value
    || record.lastBoundPaneId === agent.pane_id && record.lastBoundTerminalId === agent.terminal_id));
}

function isBack(expected: Expected, agents: readonly RawAgentSnapshot[]): boolean {
  return agents.some(agent => agent.pane_id === expected.paneId && agent.agent === herdrAgentKindFor(expected.kind as "claude")
    && (agent.agent_session?.value === undefined ? agent.name === expected.name : agent.agent_session.value === expected.sessionId));
}

/** The connector's final word on an agent; while it is still working on one there is none. */
function givenUp(expected: Expected, entries: readonly AgentNotBack[]): AgentNotBack | undefined {
  return entries.find(entry => (entry.paneId === expected.paneId || expected.name !== undefined && entry.name === expected.name)
    && entry.reason !== "restarting" && entry.reason !== "waiting");
}

export function memberHerdrRestore(plan: { priorText?: string | undefined; paths: RestorePaths }, config: CairnConfig, context: RestoreContext) {
  const connector = config.connector;
  if (connector === undefined) return;
  const read = context.herdrRead ?? daemonReader(config, connector);
  let expected: readonly Expected[] = [];
  let lock: RunLock | undefined;
  let restoreProblem: string | undefined;
  const release = () => { lock?.release(); lock = undefined; };
  const listAgents = async () => parseHerdrAgentListResponse({ result: await read("agent.list") });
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
  const issue = ({ paneId, label }: Expected, reason: string): HerdrResumeIssue => ({ status: "unconfirmed", paneId, name: label, reason });
  const takeLock = async (): Promise<boolean> => duringRestore("waiting for Cairn to finish restarting agents", async (clock, signal, endLine) => {
    const cutoff = clock.now() + UPGRADE_LOCK_CEILING_MILLISECONDS;
    while (!signal.aborted) {
      const attempt = await tryTakeRunLock(herdrUpgradeLockPath(connector.paths.stateRoot));
      if (attempt.kind === "held") { lock = attempt.lock; endLine(); return true; }
      if (attempt.kind !== "busy") throw new Error(`upgrade lock unread: ${attempt.message}`);
      if (clock.now() >= cutoff) break;
      await clock.wait(RETURN_POLL_MILLISECONDS, signal);
    }
    return false;
  });
  const capture = async () => {
    const stored = await readAgentIdentities(resolveAgentIdentitiesPath(resolveDispatchRosterPath(config.fleet.dispatchRosterPath, context.environment)));
    if (stored.kind !== "ok") throw new Error(stored.reason);
    const { records } = stored;
    const returning: Expected[] = [];
    for (const agent of await listAgents()) {
      const record = recordOf(agent, records);
      if (record !== undefined) returning.push(expectedFrom(agent, record));
      else context.print?.(`${agent.name ?? agent.agent ?? "agent"} in ${agent.pane_id} comes back as a shell${agent.agent_session?.value === undefined ? "" : ` (session ${agent.agent_session.value})`}.`);
    }
    return returning;
  };
  const preflight = async (running: boolean): Promise<string | undefined> => {
    if (!running) return;
    const problem = runningRestoreProblem(plan.priorText, plan.paths, config, context);
    if (problem !== undefined) return problem;
    return await listAgents().then(() => undefined, () => "Herdr agent list unreadable.");
  };
  /** Waits until each agent runs again or the connector says why it will not. */
  const waitForReturn = async (clock: AdmissionClock, signal: AbortSignal): Promise<HerdrResumeIssue[]> => {
    const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
    const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot).catch(() => undefined);
    const cutoff = clock.now() + HERDR_RESTORE_CEILING_MILLISECONDS;
    const issues: HerdrResumeIssue[] = [];
    let pending = expected;
    try {
      while (pending.length > 0 && !signal.aborted && clock.now() < cutoff) {
        const agents = await listAgents().catch(() => []);
        const answer = key === undefined ? undefined : await askAgentRestarts(socketPath, key, AbortSignal.any([signal, AbortSignal.timeout(HERDR_READ_MILLISECONDS)]));
        const entries = answer?.state === "answered" && answer.result.state === "listed" ? answer.result.entries : [];
        pending = pending.filter(agent => {
          if (isBack(agent, agents)) { context.print?.(`${agent.label} is back.`); return false; }
          const entry = givenUp(agent, entries);
          if (entry === undefined) return true;
          issues.push(issue(agent, entry.reason));
          if (entry.command !== undefined) context.print?.(entry.command);
          return false;
        });
        if (pending.length > 0) await clock.wait(RETURN_POLL_MILLISECONDS, signal);
      }
    } finally { key?.fill(0); }
    const late = signal.aborted ? UPGRADE_INTERRUPTED : `not back in ${String(HERDR_RESTORE_CEILING_MILLISECONDS / 1_000)} s`;
    return [...issues, ...pending.map(agent => issue(agent, late))];
  };
  return {
    async prepare(this: void, running: boolean, beforeStop: boolean): Promise<string | undefined> {
      const problem = await preflight(running);
      if (problem !== undefined || !beforeStop) return problem;
      if (!running) return;
      if (!await takeLock()) return UPGRADE_LOCK_BUSY;
      try { expected = await capture(); }
      catch (error) {
        release();
        return `Cannot tell which agents Cairn restarts: ${error instanceof Error ? error.message : String(error)}. Herdr restart refused.`;
      }
      if (expected.length === 0) context.print?.("No agents to bring back.");
      return undefined;
    },
    /** Holds the caller until Herdr has rebuilt its session, so its own readiness checks do not run out meanwhile. */
    async restored(this: void): Promise<void> {
      if (expected.length > 0) await duringRestore("waiting for Herdr to restore", waitForRestore);
    },
    /** `over` replaces the caller's cancel signal, for a wait that must finish after one. */
    async finish(over?: AbortSignal): Promise<HerdrResumeIssue[]> {
      // The connector starts nothing while this is held, and it is running by now.
      release();
      if (expected.length === 0) return [];
      const issues = await duringRestore("waiting for agents to come back", async (clock, signal, endLine) => {
        const problem = await waitForRestore(clock, signal);
        const found = problem === undefined ? await waitForReturn(clock, signal) : expected.map(agent => issue(agent, problem));
        endLine();
        return found;
      }, over);
      expected = [];
      return issues;
    },
    interrupted(reason = UPGRADE_INTERRUPTED): Promise<HerdrResumeIssue[]> {
      release();
      const left = expected.map(agent => issue(agent, `${reason}; Cairn restarts it once the connector runs`));
      expected = [];
      return Promise.resolve(left);
    },
    /** The agents a restart would bring back now, by name. */
    async attached(): Promise<string[]> {
      return (await capture()).map(agent => agent.label);
    },
    /** Why Herdr does not answer yet; clears it, so a restarted old Herdr gets its own wait. */
    async answering(): Promise<string | undefined> {
      const problem = await duringRestore("waiting for Herdr to restore", waitForRestore);
      restoreProblem = undefined;
      return problem;
    },
  };
}
