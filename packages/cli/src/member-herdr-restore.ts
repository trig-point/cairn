import { chmod, lstat, unlink } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { herdrAgentKindFor, herdrSessionSourceFor, isValidAgentName, supportedAgentKindFor } from "@cairn/contract";
import { parseExistingConfig, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { agentProcessId, loadSpawnRelayKey, LOCAL_RESUME_BUDGET_MS, parseLocalResume, readLegacyLaunchSettings, readPosixProcessStartedAtMs, readWindowsProcessStartedAtMs, requestLocalResume, UnwrittenResumeFenceError } from "@cairn/connector";
import { decodeUnixSocketPath, HerdrDaemonClient, parseHerdrAgentListResponse } from "@cairn/herdr-client";
import { parse, stringify, type TomlTable } from "smol-toml";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { FENCE_CEILING_MILLISECONDS, FENCE_NOT_READY, retryAfterFenceRefusal, waitForConnectorFence } from "./fence-retry.ts";
import { installWait } from "./install-progress.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { checkMemberPathAncestors, type MemberPaths } from "./member-install-materials.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { MemberHerdrRead } from "./install-shared-types.ts";
import { shellCommandLine } from "./setup-tool-platform.ts";

type RestoreTarget = NonNullable<ReturnType<typeof parseLocalResume>>;
type RestoreContext = Pick<ResolvedMemberContext, "clock" | "environment" | "herdrRead" | "phases" | "platform" | "print" | "progress" | "signal" | "writeOperations">;
type RestorePaths = Pick<MemberPaths, "home" | "herdr" | "configPath">;
const HERDR_READ_MILLISECONDS = 2_000;
const STARTUP_POLL_MILLISECONDS = 100;
const STARTUP_CEILING_MILLISECONDS = 15_000;
const RESUME_BATCH_SIZE = 4;
const UPGRADE_INTERRUPTED = "Upgrade interrupted";
const TOML_READ = { integersAsBigInt: "asNeeded" } as const;
const HERDR_CONFIG_BACKUP = "config.toml.cairn-member-restore.json";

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
  return parseLocalResume({ type: "session.resume", name: agent.name, kind, paneId: agent.pane_id,
    terminalId: agent.terminal_id, cwd: agent.cwd, sessionId: session.value, duringUpgrade: true });
}

function agentLabel(agent: RawAgentSnapshot): string {
  return agent.name != null && isValidAgentName(agent.name) ? agent.name : `${agent.agent ?? "agent"} in ${agent.pane_id}`;
}

function sessionLabel(target: RestoreTarget): string {
  return `${target.name} (${target.kind} session ${target.sessionId})`;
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

async function herdrConfigFile(path: string) {
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (file !== undefined && (!file.isFile() || process.getuid !== undefined && file.uid !== process.getuid())) {
    throw new Error("Herdr config is not safely writable");
  }
  return file;
}

async function readHerdrConfig(path: string): Promise<string | null> {
  await herdrConfigFile(path);
  const bytes = await readOptionalBytes(path);
  if (bytes === undefined) return null;
  const text = decodeConfigBytes(bytes);
  if (text === undefined) throw new Error("Herdr config is not UTF-8");
  return text;
}

type HerdrSessionTable = TomlTable & { resume_agents_on_restore?: boolean };

function sessionTable(document: TomlTable): HerdrSessionTable | undefined {
  const session = document.session;
  if (session !== undefined && (typeof session !== "object" || session instanceof Date || Array.isArray(session))) throw new Error("Invalid Herdr session config");
  if (session?.resume_agents_on_restore !== undefined && typeof session.resume_agents_on_restore !== "boolean") throw new Error("Invalid Herdr restore setting");
  return session;
}

async function holdNativeRestore(paths: RestorePaths, context: RestoreContext, checkCoverage: () => Promise<string[]>): Promise<string | undefined> {
  await checkHerdrDirectory(paths);
  const path = join(paths.herdr, "config.toml");
  const backup = join(paths.herdr, HERDR_CONFIG_BACKUP);
  const previous = await herdrConfigFile(path);
  if (previous !== undefined && previous.nlink !== 1) throw new Error("Herdr config is hard-linked");
  const original = await readHerdrConfig(path);
  const document = parse(original ?? "", TOML_READ);
  const session = sessionTable(document);
  if (session?.resume_agents_on_restore === false) return;
  const uncovered = await checkCoverage();
  if (uncovered.length > 0) return `Cannot safely resume ${uncovered.join(", ")}. Herdr restart refused.`;

  // A replacement can boot the previous definition on failure, so both definitions must read the opt-out.
  const disabled = stringify({ ...document, session: { ...session, resume_agents_on_restore: false } });
  const mode = previous === undefined ? 0o600 : previous.mode & 0o777;
  const saved = JSON.stringify({ original, disabled, mode });
  // Persist the previous setting before publishing the opt-out so a stopped installer can recover it.
  await writeConfigFileAtomically(backup, saved, { replaceExisting: false }, context.writeOperations);
  if (await readHerdrConfig(backup) !== saved || await readHerdrConfig(path) !== original) throw new Error("Herdr config backup unconfirmed");
  await writeConfigFileAtomically(path, disabled, { replaceExisting: original !== null }, context.writeOperations);
  if (await readHerdrConfig(path) !== disabled) throw new Error("Native Herdr restore opt-out unconfirmed");
  return undefined;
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

export async function recoverMemberHerdrConfig(paths: RestorePaths, platform: NodeJS.Platform,
  writeOperations: ResolvedMemberContext["writeOperations"]): Promise<void> {
  const backup = join(paths.herdr, HERDR_CONFIG_BACKUP);
  try {
    const entry = await herdrConfigFile(backup);
    if (entry === undefined) return;
    await checkHerdrDirectory(paths);
    if (platform !== "win32" && (entry.mode & 0o077) !== 0) throw new Error("Herdr config backup is not private");
    const saved = await readHerdrConfig(backup);
    const { original, disabled, mode } = (JSON.parse(saved ?? "") as { original?: unknown; disabled?: unknown; mode?: unknown } | null) ?? {};
    if ((original !== null && typeof original !== "string") || typeof disabled !== "string"
      || typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new Error("Invalid Herdr config backup");
    }
    const path = join(paths.herdr, "config.toml");
    const current = await readHerdrConfig(path);
    const restored = current === disabled || current === null ? original : restoreEditedConfig(current, original);
    if (restored !== current) {
      if (await readHerdrConfig(path) !== current) throw new Error("Herdr config changed during recovery");
      if (restored === null) await unlink(path);
      else await writeConfigFileAtomically(path, restored, { replaceExisting: current !== null }, writeOperations);
    }
    if (await readHerdrConfig(path) !== restored) throw new Error("Herdr config restore readback failed");
    const file = await herdrConfigFile(path);
    if (original !== null && platform !== "win32" && file?.nlink === 1 && (file.mode & 0o777) === 0o600 && mode !== 0o600) await chmod(path, mode);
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

export function memberHerdrRestore(plan: { priorText?: string | undefined; paths: RestorePaths }, config: CairnConfig, context: RestoreContext) {
  const connector = config.connector;
  if (connector === undefined) throw new Error("Local connector configuration is missing");
  const read = context.herdrRead ?? daemonReader(config, connector);
  let targets: readonly RestoreTarget[] = [];
  const unconfirmed = (target: RestoreTarget, reason: string, terminalId?: string) => {
    context.print?.(`Resume unconfirmed for ${sessionLabel(target)} [${reason.replace(/\.$/u, "")}].`);
    if (terminalId === undefined) {
      context.print?.("No in-place resume command available.");
      return;
    }
    context.print?.("Run from another terminal with the restored pane at a shell prompt.");
    context.print?.(shellCommandLine(context.platform, [
      "cairn", "lane", "resume", target.name, "--kind", target.kind, "--pane", target.paneId, "--terminal", terminalId,
      "--cwd", target.cwd, "--session", target.sessionId,
    ]));
  };
  const interrupted = async (reason = UPGRADE_INTERRUPTED): Promise<void> => {
    const pending = targets;
    targets = [];
    for (let offset = 0; offset < pending.length; offset += RESUME_BATCH_SIZE) {
      await Promise.all(pending.slice(offset, offset + RESUME_BATCH_SIZE).map(async target => {
        const terminalId = await read("pane.get", target.paneId)
          .then(result => restoredTerminal(result, target, context.platform))
          .catch(() => undefined);
        unconfirmed(target, reason, terminalId);
      }));
    }
  };
  return {
    async prepare(this: void, running: boolean): Promise<string | undefined> {
      if (!running) {
        context.print?.("Herdr was stopped. Its restore setting applies.");
        return;
      }
      const before = plan.priorText === undefined ? undefined : parseExistingConfig(plan.priorText, plan.paths.configPath);
      if (before?.daemon.stateFeedUrl !== config.daemon.stateFeedUrl) return "Herdr socket would change. Stop Herdr and retry.";
      const { HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socket } = context.environment;
      if (context.platform === "win32" && pane && socket
        && decodeUnixSocketPath(config.daemon.stateFeedUrl).replaceAll("/", "\\").toLowerCase()
          === (socket.startsWith("\\\\.\\pipe\\") ? socket : `\\\\.\\pipe\\${socket}`).toLowerCase()) {
        return "Run the installer outside this Herdr session.";
      }
      const captured = await planResumes(read, context.platform);
      if (captured.refused.length > 0) return `Cannot safely resume ${captured.refused.join(", ")}. Herdr restart refused.`;
      const unverified = context.platform === "win32" ? captured.targets.filter(target => target.kind === "codex") : [];
      if (unverified.length > 0) return `Windows Codex hook trust unverified for ${unverified.map(sessionLabel).join(", ")}: the managed probe cannot resolve the pane's Codex executable, working directory and CODEX_HOME on Windows. Herdr restart refused.`;
      if (captured.targets.length === 0) {
        context.print?.("No attached agents captured. Herdr's restore setting applies.");
        return;
      }
      const withSettings = await Promise.all(captured.targets.map(async target => {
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
      const confirmed = await planResumes(read, context.platform);
      if (!isDeepStrictEqual(confirmed, captured)) return "Attached agents changed. Herdr restart refused.";
      try {
        const problem = await holdNativeRestore(plan.paths, context, () => uncoveredSessions(read, captured.targets));
        if (problem !== undefined) return problem;
      }
      catch { return "Cannot disable Herdr native restore. Herdr restart refused."; }
      targets = withSettings;
      return undefined;
    },
    async finish(): Promise<void> {
      if (targets.length === 0) return;
      const clock = context.clock ?? admissionClock;
      await installWait({
        phases: context.phases, print: line => context.print?.(line), progress: context.progress, signal: context.signal, heartbeat: true,
      }, "resuming saved sessions", clock, async endLine => {
        const signal = context.signal ?? new AbortController().signal;
        const cutoff = clock.now() + STARTUP_CEILING_MILLISECONDS;
        while (!signal.aborted) {
          try { await read("agent.list"); break; }
          catch {
            if (clock.now() >= cutoff) { endLine(); return interrupted("Herdr did not become ready"); }
            await clock.wait(STARTUP_POLL_MILLISECONDS, signal);
          }
        }
        if (signal.aborted) { endLine(); return interrupted(); }
        const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
        const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot).catch(() => undefined);
        if (key === undefined) { endLine(); return interrupted("Connector credential unavailable"); }
        try {
          const fenceReady = await waitForConnectorFence(socketPath, key, clock, clock.now() + FENCE_CEILING_MILLISECONDS, signal);
          for (let offset = 0; offset < targets.length; offset += RESUME_BATCH_SIZE) {
            await Promise.all(targets.slice(offset, offset + RESUME_BATCH_SIZE).map(async target => {
              let terminalId: string | undefined;
              let reason = fenceReady ? "Restored shell unconfirmed" : FENCE_NOT_READY;
              try {
                if (!signal.aborted) terminalId = restoredTerminal(await read("pane.get", target.paneId), target, context.platform);
                if (fenceReady && terminalId !== undefined) {
                  const notice = await requestResumeWithRetry(socketPath, key, { ...target, terminalId, priorTerminalId: target.terminalId }, clock, signal);
                  endLine();
                  const detail = notice === "launch-settings-unavailable" ? " with defaults (launch settings missing)"
                    : notice === "permission-defaulted" ? " with default permissions (launch evidence missing)"
                      : notice === "bypass-denied" ? " with default permissions (bypass disabled)" : "";
                  context.print?.(`Resume sent to ${target.name}${detail}.`);
                  return;
                }
              } catch (error: unknown) {
                if (terminalId !== undefined) reason = error instanceof Error ? error.message : "Session resume failed";
              }
              endLine();
              unconfirmed(target, signal.aborted ? UPGRADE_INTERRUPTED : reason, terminalId);
            }));
          }
        } finally { key.fill(0); }
      });
      targets = [];
    },
    interrupted,
  };
}
