import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  checkAgentLaunchArgs, herdrAgentKindFor, herdrSessionSourceFor, isAgentEffortLevel,
  isValidAgentName, supportedAgentKindFor,
} from "@cairn/contract";
import {
  agentProcessId, agyPaneConversation, buildLaunchFlags, bypassLaunchFlags, herdrHookSequence, listedTupleOfAgentRecord,
  prepareLaunchIdentity, readLegacyLaunchSettings, type AgentIdentityRecord, type LaunchIdentity, type ProviderTuple,
} from "@cairn/connector";
import { Deadline, HerdrDaemonResponseError, isInsideRoot, type DaemonRequestOptions } from "@cairn/herdr-client";
import { emitCommandRun } from "./command-telemetry.ts";
import { directWait, openDirectRuntime, type DirectOptions, type DirectRuntime, type DirectStart } from "./lane-direct-runtime.ts";

export const LANE_DIRECT_USAGE = [
  "  cairn lane direct start <name> --kind claude|codex|agy|gemini [--pane <id>] [--cwd <dir>] [--model <model>] [--effort <effort>] [--bypass]",
  "  cairn lane direct register --kind claude|codex|agy|gemini --pane <id> [--cwd <dir>]",
  "  Degraded mode only. Standalone agent with no brief or parent. Answer trust prompts in Terminal.",
].join("\n");

type WireRow = Readonly<Record<string, unknown>>;
type Pane = Readonly<{ id: string; terminal: string; cwd: string; row: WireRow }>;
type Kind = DirectStart["kind"];
type Target = Pick<DirectStart, "kind" | "cwd" | "paneId">;
type DirectCommand = (DirectStart & { action: "start" }) | (Target & { action: "register"; paneId: string });

const START_MILLISECONDS = 15_000;
const READBACK_MILLISECONDS = 6_000;
const POLL_MILLISECONDS = 100;

function parseDirect(args: readonly string[]): DirectCommand {
  const [action, ...flags] = args;
  const separator = flags.indexOf("--");
  const extra = separator < 0 ? [] : flags.slice(separator + 1);
  const { values, positionals } = parseArgs({
    args: separator < 0 ? flags : flags.slice(0, separator), allowPositionals: true,
    options: { kind: { type: "string" }, cwd: { type: "string" }, pane: { type: "string" },
      model: { type: "string" }, effort: { type: "string" }, bypass: { type: "boolean" } },
  });
  const { cwd, pane, model, effort, bypass = false } = values;
  const kind = supportedAgentKindFor(values.kind);
  if (kind === undefined || kind === "muse") throw new Error("Choose Claude, Codex or agy.");
  if (pane === "" || cwd === "" || model === "") throw new Error("Options require nonempty values.");
  const target = { kind, ...(cwd === undefined ? {} : { cwd: resolve(cwd) }), ...(pane === undefined ? {} : { paneId: pane }) };
  if (action === "register" && pane && positionals.length === 0 && extra.length === 0
    && model === undefined && effort === undefined && values.bypass === undefined) {
    return { ...target, action, paneId: pane };
  }
  const [name] = positionals;
  if (action !== "start" || positionals.length !== 1 || !name || !isValidAgentName(name) || (!pane && !cwd)) {
    throw new Error("Invalid direct lane command. See cairn lane direct --help.");
  }
  if (effort !== undefined && !isAgentEffortLevel(effort)) throw new Error("Invalid effort.");
  const settings = { permissionMode: bypass ? "bypass" as const : "default" as const,
    ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
  const checked = checkAgentLaunchArgs(kind, extra, settings.permissionMode);
  if (!checked.accepted) throw new Error(checked.reason);
  const launch = buildLaunchFlags({ kind, ...settings });
  if (!launch.accepted) throw new Error(launch.reason);
  return { ...target, action, name, args: extra, settings, bypass, flags: [...launch.flags, ...(bypass ? bypassLaunchFlags(kind)! : [])] };
}

function row(value: unknown): WireRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid Herdr reply.");
  return value as WireRow;
}

async function list(runtime: DirectRuntime, options?: DaemonRequestOptions): Promise<WireRow[]> {
  const { agents } = await runtime.request("agent.list", {}, "agent_list", options);
  if (!Array.isArray(agents)) throw new Error("Invalid Herdr agent list.");
  return agents.map(row);
}

function tuples(rows: readonly WireRow[]): ProviderTuple[] {
  return rows.flatMap(entry => {
    const tuple = listedTupleOfAgentRecord(entry);
    return tuple === undefined ? [] : [tuple];
  });
}

function sameTuple(listed: ProviderTuple | undefined, expected: ProviderTuple): boolean {
  return listed?.agent === expected.agent && listed.source === expected.source &&
    listed.kind === expected.kind && listed.value === expected.value;
}

function providerTuple(kind: Kind, value: string): ProviderTuple {
  return { agent: herdrAgentKindFor(kind), source: herdrSessionSourceFor(kind), kind: "id", value };
}

async function paneReading(runtime: DirectRuntime, id: string, options?: DaemonRequestOptions): Promise<WireRow> {
  return row((await runtime.request("pane.get", { pane_id: id }, "pane_info", options)).pane);
}

async function readPane(runtime: DirectRuntime, target: Target, id: string): Promise<Pane> {
  const reading = await paneReading(runtime, id);
  const { pane_id: paneId, terminal_id: terminal, cwd } = reading;
  if (paneId !== id || typeof terminal !== "string" || terminal.length === 0 || typeof cwd !== "string" || !isAbsolute(cwd)) {
    throw new Error("Herdr pane identity or working directory is unavailable.");
  }
  if (target.cwd !== undefined && !(isInsideRoot(target.cwd, cwd) && isInsideRoot(cwd, target.cwd))) {
    throw new Error(`Herdr pane folder is ${cwd}.`);
  }
  return { id, terminal, cwd, row: reading };
}

function inPane(entry: WireRow, pane: Pane): boolean {
  return entry.pane_id === pane.id && entry.terminal_id === pane.terminal;
}

const NO_START_CODES = new Set([
  "agent_pane_busy", "agent_pane_not_found", "agent_name_taken", "invalid_agent_name",
  "unsupported_agent_kind", "invalid_agent_argument", "invalid_agent_timeout",
  "agent_start_input_failed", "agent_pane_unavailable",
]);

async function startAgent(runtime: DirectRuntime, command: DirectStart, pane: Pane, expected: ProviderTuple,
  args: readonly string[], progress: { written: boolean }, options: DirectOptions): Promise<boolean> {
  const deadline = Deadline.after(START_MILLISECONDS, runtime.now);
  for (;;) {
    const live = await paneReading(runtime, pane.id, { deadline });
    if (!inPane(live, pane) || live.cwd !== pane.cwd) throw new Error("Herdr pane changed before start.");
    options.signal?.throwIfAborted();
    try {
      const { agent } = await runtime.request("agent.start", {
        name: command.name, kind: expected.agent, pane_id: pane.id, args,
      }, "agent_started", { deadline, onAdmitted: () => { progress.written = true; } });
      progress.written = true;
      return inPane(row(agent), pane);
    } catch (error: unknown) {
      const code = error instanceof HerdrDaemonResponseError ? error.daemonError.code : undefined;
      if (code === "agent_pane_busy" && command.paneId === undefined && deadline.remainingMs() > POLL_MILLISECONDS) {
        progress.written = false;
        await runtime.wait(POLL_MILLISECONDS);
        continue;
      }
      if (code !== undefined && NO_START_CODES.has(code)) progress.written = false;
      if (!progress.written) throw error;
      options.warn(`Herdr start reply was uncertain (${message(error)}).`);
      return false;
    }
  }
}

async function startPane(runtime: DirectRuntime, command: DirectStart, workspaceEnv: Awaited<ReturnType<DirectRuntime["prepareStart"]>>["workspaceEnv"]): Promise<Pane> {
  if (command.paneId !== undefined) return await readPane(runtime, command, command.paneId);
  const cwd = command.cwd!;
  const env = await workspaceEnv(cwd);
  const { root_pane } = await runtime.request("workspace.create", { cwd, label: command.name, focus: false, env }, "workspace_created");
  const { pane_id: paneId, terminal_id: terminal } = row(root_pane);
  if (typeof paneId !== "string" || !paneId) throw new Error("Herdr workspace has no root pane.");
  const pane = await readPane(runtime, command, paneId);
  if (terminal !== pane.terminal) throw new Error("Herdr workspace terminal changed.");
  return pane;
}

async function start(runtime: DirectRuntime, command: DirectStart, options: DirectOptions): Promise<void> {
  const launch = await runtime.prepareStart(command);
  const pane = await startPane(runtime, command, launch.workspaceEnv);
  await launch.trust(pane.cwd);
  const settings = await launch.settings(pane.id);
  if (!settings.accepted) throw new Error(settings.reason);
  const cairnAgentId = randomUUID();
  const progress: Parameters<typeof prepareLaunchIdentity>[0]["progress"] = { recorded: false, written: false };
  let launchId: LaunchIdentity["recordedLaunchId"];
  let expected: ProviderTuple;
  let report: boolean;
  try {
    const identity = await prepareLaunchIdentity({
      cairnAgentId, kind: command.kind, name: command.name, paneId: pane.id, workingDirectory: pane.cwd,
      attemptTerminalId: pane.terminal, settings: command.settings, identities: runtime.identities, progress,
      ...(command.bypass ? { bypass: { paneTerminalId: () => Promise.resolve(pane.terminal) } } : {}),
      openThread: cwd => directWait(options, "Opening Codex thread", () => launch.openThread(cwd)),
      openGeminiSession: cwd => directWait(options, "Opening agy session", () => launch.openGemini(cwd)),
      openMuseSession: () => Promise.reject(new Error("Muse is unavailable in direct mode.")),
      threadRefusal: error => new Error(message(error)), museSessionRefusal: error => new Error(message(error)),
      listTuples: async () => tuples(await list(runtime)), assertRunnable: () => options.signal?.throwIfAborted(),
      refuse: (_code, reason) => new Error(reason), onDiagnostic: options.warn,
    });
    launchId = identity.recordedLaunchId;
    if (identity.result.identity !== "recorded" || identity.recordedId !== cairnAgentId
      || launchId === undefined || !identity.reportSession) throw new Error("Identity was not recorded.");
    expected = providerTuple(command.kind, identity.reportSession);
    report = await directWait(options, "Starting Herdr agent", () => startAgent(runtime, command, pane, expected, [
      ...identity.prefixArgs, ...launch.routeFlags, ...(command.kind === "claude" ? settings.flags : []),
      ...command.args, ...command.flags, ...(command.kind === "gemini" ? settings.flags : []), ...identity.launchFlags,
    ], progress, options));
  } catch (error: unknown) {
    if (progress.written) settings.settle?.();
    else {
      const threadId = progress.threadId;
      const results = await Promise.allSettled([
        launchId === undefined ? undefined : runtime.identities.forget(cairnAgentId, launchId),
        threadId === undefined ? undefined : runtime.identities.archiveCodexThread({ threadId, signal: new AbortController().signal }),
        Promise.resolve().then(() => settings.release?.()),
      ]);
      for (const result of results) if (result.status === "rejected") options.warn(`Launch cleanup failed (${message(result.reason)}).`);
    }
    throw error;
  }
  settings.settle?.();
  await directWait(options, "Confirming Herdr registration", () => confirm(runtime, pane, {
    cairnAgentId, herdrSession: runtime.identities.herdrSession, agentKind: command.kind, tuple: expected,
    ...(command.bypass ? { permissionMode: "bypass", launchTerminalId: pane.terminal } : {}) }, report, options));
  printDirectRoute(command.kind, options);
}

// A direct start never asks the plane, so it cannot take the gateway.
function printDirectRoute(kind: DirectStart["kind"], options: DirectOptions): void {
  if (kind === "gemini") options.print("route: own sign-in (direct start)");
}

async function register(runtime: DirectRuntime, target: Target & { paneId: string }, options: DirectOptions): Promise<void> {
  const pane = await readPane(runtime, target, target.paneId);
  const agent = herdrAgentKindFor(target.kind);
  if (pane.row.agent !== agent) throw new Error(`Herdr pane does not list ${agent}.`);
  const prior = await runtime.identities.read();
  const process = await directWait(options, "Reading Herdr process", () =>
    runtime.request("pane.process_info", { pane_id: pane.id }, "pane_process_info").then(result => result.process_info, () => undefined));
  const agents = await list(runtime);
  const own = agents.filter(entry => inPane(entry, pane));
  const paneTuple = listedTupleOfAgentRecord(pane.row);
  const agentTuple = listedTupleOfAgentRecord(own[0] ?? {});
  const listed = paneTuple ?? agentTuple;
  const value = listed?.value ?? (target.kind === "gemini" ? agyPaneConversation(process, pane.id) : undefined);
  if (!value) throw new Error(target.kind === "codex" ? "No Codex session. Run one turn or use direct start." : "No proven session in this pane.");
  const tuple = providerTuple(target.kind, value);
  if (own.length !== 1 || own[0]?.agent !== agent || [paneTuple, agentTuple].some(entry => entry !== undefined && !sameTuple(entry, tuple))) {
    throw new Error("Herdr pane and agent list disagree.");
  }
  const launchSettings = readLegacyLaunchSettings(target.kind, process, { paneId: pane.id, sessionId: value });
  const pid = agentProcessId(process);
  const startedAtMs = pid === undefined ? undefined
    : await directWait(options, "Reading process start time", () => runtime.startedAtMs(pid));
  const record = await runtime.register({
    cairnAgentId: randomUUID(), herdrSession: runtime.identities.herdrSession, agentKind: target.kind, tuple,
    launchPaneId: pane.id, launchTerminalId: pane.terminal,
    // An adopted agent was never launched here: its process start is when it was.
    ...(startedAtMs === undefined ? {} : { launchedAtMs: startedAtMs }),
    ...(launchSettings === undefined ? {} : { launchSettings, launchId: randomUUID() }),
    ...(launchSettings?.permissionMode === "bypass" ? { permissionMode: "bypass" } : {}),
  }, tuples(agents.filter(entry => entry.pane_id !== pane.id)),
  prior.kind === "ok" ? prior.records.find(entry => sameTuple(entry.tuple, tuple))?.launchId : undefined, agentProcessId(process));
  await directWait(options, "Confirming Herdr registration", () => confirm(runtime, pane, record, paneTuple === undefined, options));
}

async function confirm(runtime: DirectRuntime, pane: Pane, expected: AgentIdentityRecord, report: boolean, options: DirectOptions): Promise<void> {
  const deadline = Deadline.after(READBACK_MILLISECONDS, runtime.now);
  const tuple = expected.tuple;
  let detail: unknown;
  let error: string | undefined;
  while (!deadline.expired()) {
    options.signal?.throwIfAborted();
    try {
      const [live, listed, store] = await Promise.all([
        paneReading(runtime, pane.id, { deadline }), list(runtime, { deadline }), runtime.identities.read(),
      ]);
      if (report && inPane(live, pane) && live.agent === tuple.agent &&
        (live.agent_session == null || sameTuple(listedTupleOfAgentRecord(live), tuple))) {
        report = false;
        await runtime.request("pane.report_agent_session", {
          pane_id: pane.id, agent: tuple.agent, source: tuple.source, agent_session_id: tuple.value,
          seq: herdrHookSequence(process.platform, Date.now()),
        }, "ok", { deadline });
        continue;
      }
      const matches = listed.filter(entry => sameTuple(listedTupleOfAgentRecord(entry), tuple));
      const records = store.kind === "ok" ? store.records.filter(entry => sameTuple(entry.tuple, tuple)) : [];
      const [record] = records;
      if (inPane(live, pane) && sameTuple(listedTupleOfAgentRecord(live), tuple) &&
        matches.length === 1 && inPane(matches[0]!, pane) && records.length === 1 && record !== undefined &&
        record.cairnAgentId === expected.cairnAgentId && record.agentKind === expected.agentKind &&
        record.herdrSession === expected.herdrSession &&
        (expected.permissionMode !== "bypass" || (record.permissionMode === "bypass" && record.launchTerminalId === pane.terminal))) {
        options.print(`Registered ${tuple.agent} ${tuple.value} in ${pane.id} (${pane.terminal}) as ${record.cairnAgentId}.`);
        return;
      }
      detail = { pane: describeRow(live), agents: listed.filter(entry => entry.pane_id === pane.id || matches.includes(entry)).map(describeRow),
        records, ...(store.kind === "unreadable" ? { store: store.reason } : {}) };
    } catch (cause: unknown) { error = message(cause); }
    await runtime.wait(Math.min(POLL_MILLISECONDS, deadline.remainingMs()));
  }
  throw new Error(`Registration mismatch. Expected ${JSON.stringify({ ...expected, pane: pane.id, terminal: pane.terminal })}; listed ${JSON.stringify(detail ?? null)}${error === undefined ? "" : `; ${error}`}.`);
}

function describeRow(entry: WireRow): WireRow {
  return { pane: entry.pane_id, terminal: entry.terminal_id, agent: entry.agent, session: entry.agent_session };
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export async function runLaneDirectCommand(args: readonly string[], options: DirectOptions): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try { exitCode = await executeDirect(args, options); return exitCode; }
  finally { await emitCommandRun("lane-direct", started, exitCode, options.environment); }
}

async function executeDirect(args: readonly string[], options: DirectOptions): Promise<number> {
  let command: DirectCommand;
  try { command = parseDirect(args); }
  catch (error: unknown) { options.warn(message(error)); return 2; }
  try {
    const runtime = options.runtime ?? await openDirectRuntime(options);
    if (command.action === "start" && command.bypass && !runtime.allowBypass) throw new Error("Bypass is disabled.");
    options.print("Using the degraded lane path.");
    await directWait(options, "Checking Herdr", () => list(runtime)
      .catch((error: unknown) => { throw new Error(`Herdr unavailable at ${runtime.socket} (${message(error)}).`); }));
    if (command.action === "start") await start(runtime, command, options);
    else await register(runtime, command, options);
    return 0;
  } catch (error: unknown) {
    options.warn(message(error));
    return 1;
  }
}
