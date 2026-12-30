import { chmod, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isValidAgentName, RESTART_UNFINISHED_REASONS, supportedAgentKindFor, SWITCH_OPEN_REASON } from "@cairn/contract";
import { HERDR_DEFAULT_SESSION_LABEL, parseExistingConfig, resolveDispatchRosterPath, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { AgentNotBack, RawAgentSnapshot } from "@cairn/contract/fleet";
import { askAgentRestarts, HERDR_CONFIG_BACKUP, herdrUpgradeLockPath, hasMuseProofReader, isKeptHerdrBackup, loadSpawnRelayKey, LOCAL_RESUME_BUDGET_MS, museBack, readAgentIdentities, resolveAgentIdentitiesPath, rewriteIdentityHints, type AgentIdentityRecord } from "@cairn/connector";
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
import { shellCommandLine } from "./setup-tool-platform.ts";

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

/** An agent Cairn brings back, from the connector's own record of it. */
type Expected = Readonly<{ cairnAgentId: string; paneId: string; kind: string; name: string | undefined; label: string; cwd: string; sessionId: string }>;
/** Reasons that mean the connector is still at work, so only the end of the wait makes them an answer. */
const STILL_GOING = new Set([...RESTART_UNFINISHED_REASONS, "started but not seen"]);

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
    const saved = await readHerdrConfig(backup);
    // A kept backup holds the value to put back at uninstall, so an upgrade must not consume it.
    if (kept === "leave" && isKeptHerdrBackup(saved ?? "")) return;
    await checkHerdrDirectory(paths);
    if (platform !== "win32" && (entry.mode & 0o077) !== 0) throw new Error("Herdr config backup is not private");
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

function expectedFrom(record: AgentIdentityRecord, listed: readonly RawAgentSnapshot[]): Expected {
  // A pane ID can move, so Herdr's own list comes before the record's.
  const paneId = listed.find(agent => agent.agent_session?.value === record.tuple.value)?.pane_id
    ?? record.lastBoundPaneId ?? record.launchPaneId ?? `agent ${record.cairnAgentId}`;
  return { cairnAgentId: record.cairnAgentId, paneId, kind: record.agentKind, name: record.lastName,
    label: record.lastName ?? `${record.agentKind} in ${paneId}`, cwd: record.attached!.cwd, sessionId: record.tuple.value };
}

function isRecorded(agent: RawAgentSnapshot, records: readonly AgentIdentityRecord[]): boolean {
  return records.some(record => supportedAgentKindFor(agent.agent) === record.agentKind
    && (record.tuple.value === agent.agent_session?.value
      || record.lastBoundPaneId === agent.pane_id && record.lastBoundTerminalId === agent.terminal_id));
}

function isListed(expected: Expected, agents: readonly RawAgentSnapshot[]): boolean {
  return agents.some(agent => supportedAgentKindFor(agent.agent ?? undefined) === expected.kind
    && (agent.agent_session?.value === undefined ? expected.name !== undefined && agent.name === expected.name : agent.agent_session.value === expected.sessionId));
}

function readAnswer(answer: Awaited<ReturnType<typeof askAgentRestarts>>) {
  const result = answer.state === "answered" ? answer.result : undefined;
  const entries: readonly AgentNotBack[] = result?.state === "listed" ? result.entries : [];
  const cause = answer.state === "waiting" ? "the connector is still waiting for Herdr" : answer.state === "no-answer" ? `the connector did not answer: ${answer.reason}` : undefined;
  let fixed: string | undefined;
  if (result?.state === "off") fixed = "this connector restarts nothing";
  else if (result?.refused?.startsWith("herdr-native-restore-unverified") === true) fixed = `the connector refuses to restart agents: ${result.refused}`;
  return { result, entries, cause, fixed };
}

/** What the install knows about an agent that is not back. */
type NotBack =
  | Readonly<{ kind: "entry"; reason: string; command: string | undefined }>
  | Readonly<{ kind: "nothing-restarts" | "working" | "not-started"; reason: string }>;

/** What the end of the wait knows about an agent still pending. */
function lateFate({ entry, fixed, cause, silent, cancelled, keyRead }: Readonly<{ entry: AgentNotBack | undefined; fixed: string | undefined;
  cause: string | undefined; silent: boolean; cancelled: boolean; keyRead: boolean }>): NotBack {
  if (fixed !== undefined) {
    if (entry !== undefined) return { kind: "entry", reason: fixed, command: entry.command };
    // An unread key says nothing about the connector.
    return { kind: keyRead ? "nothing-restarts" : "not-started", reason: fixed };
  }
  if (cancelled) return { kind: "working", reason: UPGRADE_INTERRUPTED };
  return { kind: silent ? "not-started" : "working", reason: entry?.reason ?? cause ?? `not back in ${String(HERDR_RESTORE_CEILING_MILLISECONDS / 1_000)} s` };
}

export function memberHerdrRestore(plan: { priorText?: string | undefined; paths: RestorePaths }, config: CairnConfig, context: RestoreContext) {
  const connector = config.connector;
  if (connector === undefined) return;
  const read = context.herdrRead ?? daemonReader(config, connector);
  const readsMuse = hasMuseProofReader(context.platform);
  const identitiesPath = resolveAgentIdentitiesPath(resolveDispatchRosterPath(config.fleet.dispatchRosterPath, context.environment));
  const herdrSession = config.daemon.session ?? HERDR_DEFAULT_SESSION_LABEL;
  const readMuse = async (agent: RawAgentSnapshot): Promise<string | false | undefined> => {
    const first = await read("pane.get", agent.pane_id);
    if ((first.pane as { terminal_id?: unknown } | undefined)?.terminal_id !== agent.terminal_id) return false;
    const info = await read("pane.process_info", agent.pane_id);
    const held = await museBack(info.process_info, { platform: context.platform,
      dataHome: context.environment.XDG_DATA_HOME || join(plan.paths.home, ".local", "share") });
    if (typeof held !== "string") return held;
    const last = await read("pane.get", agent.pane_id);
    return (last.pane as { terminal_id?: unknown } | undefined)?.terminal_id === agent.terminal_id ? held : false;
  };
  const unreadMusePanes = new Set<string>();
  const museIn = async (agents: readonly RawAgentSnapshot[]) => {
    const proven = new Map<string, RawAgentSnapshot>();
    for (const agent of agents) {
      if (supportedAgentKindFor(agent.agent) !== "muse") continue;
      const held = await readMuse(agent).catch((error: unknown) => {
        if (!unreadMusePanes.has(agent.pane_id)) {
          context.print?.(`Muse in ${agent.pane_id} could not be checked (${error instanceof Error ? error.message : "pane unreadable"}).`);
        }
        unreadMusePanes.add(agent.pane_id);
        return undefined;
      });
      if (held === undefined) {
        if (!unreadMusePanes.has(agent.pane_id)) context.print?.(`Muse in ${agent.pane_id} could not be checked.`);
        unreadMusePanes.add(agent.pane_id);
        continue;
      }
      unreadMusePanes.delete(agent.pane_id);
      if (typeof held === "string") proven.set(held, agent);
    }
    return proven;
  };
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
  const issue = ({ paneId, label }: Expected, reason: string, status: HerdrResumeIssue["status"] = "unconfirmed"): HerdrResumeIssue =>
    ({ status, paneId, name: label, reason });
  /** The command that resumes one agent by hand, with the terminal its pane has now where Herdr says. */
  const printResume = async (agent: Expected): Promise<void> => {
    // A record that never had a pane has no terminal to resume into.
    if (agent.name === undefined || !isValidAgentName(agent.name) || agent.paneId === `agent ${agent.cairnAgentId}`) return;
    const panes = await read("pane.list").then(reply => reply.panes, () => undefined);
    const pane = Array.isArray(panes) ? (panes as readonly Readonly<{ pane_id?: string; terminal_id?: string }>[]).find(found => found.pane_id === agent.paneId) : undefined;
    context.print?.(shellCommandLine(context.platform, ["cairn", "lane", "resume", agent.name, "--kind", agent.kind, "--pane", agent.paneId,
      "--terminal", pane?.terminal_id ?? "<terminal ID>", "--cwd", agent.cwd, "--session", agent.sessionId]));
  };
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
  /** Old connectors never attached Muse records. Admit a live registry proof before stopping Herdr. */
  const captureOldMuse = async (records: readonly AgentIdentityRecord[], listed: readonly RawAgentSnapshot[]) => {
    const candidates = records.filter(record => record.agentKind === "muse" && record.attached === undefined);
    if (candidates.length === 0) return records;
    const proved = await museIn(listed);
    const updates = candidates.flatMap(record => {
      const agent = proved.get(record.tuple.value);
      if (agent?.cwd == null || agent.cwd === "" || agent.name == null || !isValidAgentName(agent.name)) return [];
      return [{ record, mark: { cairnAgentId: record.cairnAgentId, lastBoundPaneId: agent.pane_id,
        lastBoundTerminalId: agent.terminal_id, lastName: agent.name },
        attached: { cwd: agent.cwd, working: agent.agent_status === "working" || agent.agent_status === "blocked" } }];
    });
    if (updates.length === 0) return records;
    await rewriteIdentityHints(identitiesPath, [(current) => updates.flatMap(({ record, mark, attached }) => {
      const latest = current.find(item => item.cairnAgentId === record.cairnAgentId);
      return latest?.attached === undefined && latest?.launchId === record.launchId
        && latest?.tuple.value === record.tuple.value && latest?.herdrSession === herdrSession ? [mark, { cairnAgentId: mark.cairnAgentId, attached }] : [];
    })]);
    const after = await readAgentIdentities(identitiesPath);
    if (after.kind !== "ok") throw new Error(after.reason);
    return after.records.filter(record => record.herdrSession === herdrSession);
  };
  /** Every agent the connector holds as attached, and a line for each listed one it does not know. */
  const capture = async (running: boolean, say: boolean) => {
    const stored = await readAgentIdentities(identitiesPath);
    if (stored.kind !== "ok") throw new Error(stored.reason);
    const listed = running ? await listAgents() : [];
    const own = stored.records.filter(record => record.herdrSession === herdrSession && (readsMuse || record.agentKind !== "muse"));
    const captured = readsMuse && running && say ? await captureOldMuse(own, listed) : own;
    const attached = captured.filter(record => record.attached !== undefined);
    const restores = captured.filter(record => record.agentKind !== "muse" || record.attached !== undefined);
    for (const agent of say ? listed : []) {
      if (!isRecorded(agent, restores)) context.print?.(`${agent.name ?? agent.agent ?? "agent"} in ${agent.pane_id} comes back as a shell${agent.agent_session?.value === undefined ? "" : ` (session ${agent.agent_session.value})`}.`);
    }
    return attached.map(record => expectedFrom(record, listed));
  };
  const preflight = async (running: boolean): Promise<string | undefined> => {
    if (!running) return;
    const problem = runningRestoreProblem(plan.priorText, plan.paths, config, context);
    if (problem !== undefined) return problem;
    return await listAgents().then(() => undefined, () => "Herdr agent list unreadable.");
  };
  const unfit = (error: unknown) => `Cannot tell which agents Cairn restarts: ${error instanceof Error ? error.message : String(error)}. Herdr restart refused.`;
  // Read here: importing the switch module would close an import cycle.
  const switchOnDisk = async () => (await readOptionalBytes(plan.paths.configPath).catch((error: unknown) => String(error)))?.includes('"restartResume"') === true;
  /** The one place that says what becomes of an agent that is not back. */
  const notBack = async (agent: Expected, fate: NotBack): Promise<HerdrResumeIssue> => {
    // The connector withholds its command for a cause, so none of our own goes beside an entry.
    if (fate.kind === "entry") {
      if (fate.command !== undefined) context.print?.(fate.command);
      return issue(agent, fate.reason);
    }
    // Without the switch on disk, no connector restarts anything.
    if (fate.kind === "nothing-restarts" || !await switchOnDisk()) {
      await printResume(agent);
      return issue(agent, fate.reason);
    }
    if (fate.kind === "not-started") return issue(agent, `${fate.reason}; run the same install again`, "rerun");
    return issue(agent, `${fate.reason}; Cairn is still bringing it back`, "restarting");
  };
  const returnCheck = async (pending: readonly Expected[], agents: readonly RawAgentSnapshot[]) => {
    const muse = pending.some(agent => agent.kind === "muse") ? await museIn(agents) : undefined;
    return (agent: Expected) => agent.kind === "muse" ? muse?.has(agent.sessionId) === true : isListed(agent, agents);
  };
  /** Waits until the connector has each agent back or says why it will not; a cause that cannot change ends it at once. */
  const waitForReturn = async (clock: AdmissionClock, signal: AbortSignal): Promise<HerdrResumeIssue[]> => {
    // Without the switch on disk Herdr restores by itself, and its list also names an agent that is not running.
    if (!await switchOnDisk()) {
      context.print?.(`Herdr restarts these itself: ${expected.map(agent => agent.label).join(", ")}. Check them.`);
      return [];
    }
    const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
    const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const cutoff = clock.now() + HERDR_RESTORE_CEILING_MILLISECONDS;
    const issues: HerdrResumeIssue[] = [];
    let pending = expected;
    let entries: readonly AgentNotBack[] = [];
    let cause: string | undefined;
    let silent = false;
    const entryFor = (agent: Expected) => entries.find(entry => entry.cairnAgentId === agent.cairnAgentId);
    let fixed = typeof key === "string" ? `the connector's key could not be read (${key})` : undefined;
    try {
      while (fixed === undefined && typeof key !== "string" && pending.length > 0 && !signal.aborted && clock.now() < cutoff) {
        const agents = await listAgents().catch(() => []);
        const answer = await askAgentRestarts(socketPath, key, AbortSignal.any([signal, AbortSignal.timeout(HERDR_READ_MILLISECONDS)]));
        const read = readAnswer(answer);
        ({ entries, cause, fixed } = read);
        silent = answer.state === "no-answer" && !signal.aborted;
        const { result } = read;
        const returned = await returnCheck(pending, agents);
        const still: Expected[] = [];
        for (const agent of pending) {
          const entry = entryFor(agent);
          // Herdr's list can be left from before the restart, so the connector must also have dropped the agent.
          // A running agent with an open switch has a row too; an away one's says why it is not back.
          if (result?.state === "listed" && (entry === undefined || entry.reason === SWITCH_OPEN_REASON) && returned(agent)) context.print?.(`${agent.label} is back.`);
          else if (entry !== undefined && !STILL_GOING.has(entry.reason) && entry.reason !== SWITCH_OPEN_REASON) issues.push(await notBack(agent, { kind: "entry", reason: entry.reason, command: entry.command }));
          else still.push(agent);
        }
        pending = still;
        if (pending.length > 0 && fixed === undefined) await clock.wait(RETURN_POLL_MILLISECONDS, signal);
      }
    } finally { if (typeof key !== "string") key.fill(0); }
    for (const agent of pending) issues.push(await notBack(agent, lateFate({ entry: entryFor(agent), fixed, cause, silent, cancelled: signal.aborted, keyRead: typeof key !== "string" })));
    return issues;
  };
  return {
    async prepare(this: void, running: boolean, beforeStop: boolean): Promise<string | undefined> {
      const problem = await preflight(running);
      if (problem !== undefined || !beforeStop) return problem;
      try {
        // A stopped Herdr with no recorded agent needs no lock, which a first install has nowhere to put.
        if (!running && (await capture(false, false)).length === 0) return;
        if (lock === undefined && !await takeLock()) return context.signal?.aborted === true ? UPGRADE_INTERRUPTED : UPGRADE_LOCK_BUSY;
      } catch (error) {
        return error instanceof Error && error.message.startsWith("upgrade lock unread") ? error.message : unfit(error);
      }
      try { expected = await capture(running, true); }
      catch (error) {
        release();
        return unfit(error);
      }
      if (running && expected.length === 0) context.print?.("No agents to bring back.");
      return undefined;
    },
    release,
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
        const found = problem === undefined ? await waitForReturn(clock, signal)
          : await Promise.all(expected.map(agent => notBack(agent, { kind: "working", reason: problem })));
        endLine();
        return found;
      }, over);
      expected = [];
      return issues;
    },
    /** What a failed way out leaves as shells, with the one thing that brings them back. */
    async interrupted(reason = UPGRADE_INTERRUPTED): Promise<HerdrResumeIssue[]> {
      release();
      const left = expected;
      expected = [];
      if (left.length === 0) return [];
      const issues: HerdrResumeIssue[] = [];
      for (const agent of left) issues.push(await notBack(agent, { kind: "not-started", reason }));
      return issues;
    },
    /** The agents a restart would bring back now, by name. */
    async attached(): Promise<string[]> {
      return (await capture(true, false)).map(agent => agent.label);
    },
    /** Why Herdr does not answer yet; clears it, so a restarted old Herdr gets its own wait. */
    async answering(): Promise<string | undefined> {
      const problem = await duringRestore("waiting for Herdr to restore", waitForRestore);
      restoreProblem = undefined;
      return problem;
    },
  };
}
