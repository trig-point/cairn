#!/usr/bin/env node
import { addAbortListener } from "node:events";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { SETUP_PROBE_DIRECTORY, USAGE_REQUEST_DEADLINE_MS, type AgentFeedStatusMessage } from "@cairn/contract";
import type { GeminiUsage } from "@cairn/contract/fleet";
import { configSchema } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { GEMINI_ROUTE_UNUSABLE_FAILURE } from "@cairn/sidecar";
import { readProtectedText } from "./admission-files.ts";
import { emitHelperRun } from "./command-telemetry.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { listenForStdinCancel } from "./setup-stdin-cancel.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, SETUP_TOOLS_WAIT_LINE, TOOL_REPORT_POLL_MILLISECONDS, SETUP_TOOL_REPORT_WAIT_MS, readExpectation, SETUP_FINAL_AGENTS, type SetupCheckExpectation, type SetupFinalAgent, type SetupPlaneReport, type SetupPlaneProgress, type SetupToolProof } from "./setup-final-types.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import { SetupCheckFailure } from "./setup-check-fault.ts";
import { checkPlaneAgent, fallbackCode, planeAgentCheckName, type PlaneAgentCheckInput, type PlaneAgentCheckResult } from "./setup-plane-agent.ts";
import { hostPlaneCredentialPath, hostPlaneEndpoint, parsePlaneConfigJson } from "./setup-plane-client.ts";
import { openPlaneConnection, PlaneConnectionError, readPlaneUsage, type PlaneEndpoint, type OpenPlaneConnection } from "@cairn/host-service/plane-client";
import { GATEWAY_LOGIN_COMMAND, GEMINI_ACCOUNT_POLL_MILLISECONDS } from "./model-gateway-record.ts";

const UNREPORTED = "Installed agent presence is unreported.";

type SetupEndpoint = PlaneEndpoint & { expectedMachines?: readonly string[] };

type Runtime = {
  loadEndpoint?: typeof loadSetupHostEndpoint;
  openPlane?: typeof openPlaneConnection;
  checkAgent?: typeof checkPlaneAgent;
  readGeminiUsage?: (environment: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<GeminiUsage | undefined>;
  progress?: (progress: SetupPlaneProgress) => void;
  pause?: (signal: AbortSignal) => Promise<void>;
  clock?: ToolClock;
  /** Called once, when the check starts to wait for the tool reports. */
  toolsWait?: () => void;
  only?: string;
  /** Held against the one machine `only` names. */
  expect?: SetupCheckExpectation;
};

function pauseOptions(pause: Runtime["pause"]): Pick<Runtime, "pause"> {
  return pause === undefined ? {} : { pause };
}

async function loadSetupHostEndpoint(environment: NodeJS.ProcessEnv, machine: string): Promise<SetupEndpoint> {
  const { configPath } = resolveHostInstallPaths(environment, machine);
  const text = await readProtectedText(configPath);
  if (text === undefined) throw new Error("Installed host configuration is missing.");
  const parsed = configSchema.safeParse(parsePlaneConfigJson(text));
  if (!parsed.success) throw new Error("Installed host configuration is invalid.");
  if (parsed.data.daemon.nodeId !== machine) throw new Error("Installed host identity differs from setup.");
  const expectedMachines = parsed.data.sidecar.fleet?.machines.map(row => row.nodeId);
  if (expectedMachines === undefined || expectedMachines.length === 0) throw new Error("Host fleet inventory is missing.");
  const credentialPath = hostPlaneCredentialPath(parsed.data);
  const credentialText = await readProtectedText(credentialPath);
  if (credentialText === undefined) throw new Error("Host fleet credential is unreadable.");
  return { ...hostPlaneEndpoint(parsed.data, configPath, credentialPath, credentialText), expectedMachines };
}

async function readFleetSnapshot(endpoint: PlaneEndpoint, open: OpenPlaneConnection, machine: string, signal: AbortSignal): Promise<Map<string, AgentFeedStatusMessage>> {
  const plane = await open(endpoint, signal);
  const statuses = new Map<string, AgentFeedStatusMessage>();
  try {
    const requestId = `setup-fleet-${randomUUID()}`;
    const fromIndex = plane.history().length;
    await awaitFeedSnapshot(plane, { feedId: `${requestId}-feed`, fenceId: requestId, nodeId: machine, signal, fromIndex });
    const history = plane.history();
    const localNode = history.find(message => message.type === "hello.ack")?.nodeId;
    for (const message of history.slice(fromIndex)) {
      if (message.type !== "agent.feed.status") continue;
      const nodeId = message.nodeId ?? localNode;
      if (nodeId === undefined) throw new Error("Machine identity is unreported.");
      statuses.set(nodeId, message);
    }
  } finally { plane.close(); }
  return statuses;
}

/** Not Gemini: a machine can have agy without a chosen Gemini, and would wait at every check. */
const WAITED_FOR_AGENTS: readonly SetupFinalAgent[] = ["claude", "codex"];

function toolMissing({ status, agentCliPresence, corpusTools }: AgentFeedStatusMessage): boolean {
  return status === "feed-available" && WAITED_FOR_AGENTS.some(kind => agentCliPresence?.[kind] === "present" && corpusTools?.[kind] === "missing");
}

/** Setup registers the tools just before this check, so a machine that still says "missing" gets time for its next heartbeat. */
async function readReportedTools(read: (until: AbortSignal) => Promise<Map<string, AgentFeedStatusMessage>>, signal: AbortSignal, { only, pause, toolsWait, clock = SYSTEM_TOOL_CLOCK }: Runtime): Promise<Map<string, AgentFeedStatusMessage>> {
  const wait = pause ?? (until => delay(TOOL_REPORT_POLL_MILLISECONDS, undefined, { signal: until }));
  let statuses = await read(signal);
  const missing = () => [...statuses].some(([nodeId, status]) => (only === undefined || nodeId === only) && toolMissing(status));
  if (!missing()) return statuses;
  toolsWait?.();
  const limit = new AbortController();
  const timer = clock.set(() => limit.abort(), SETUP_TOOL_REPORT_WAIT_MS);
  const until = AbortSignal.any([signal, limit.signal]);
  try {
    while (missing()) {
      await wait(until);
      statuses = await read(until);
    }
  } catch (error) {
    // At the limit the last report stands, and the check says which tools it did not try.
    if (!limit.signal.aborted || signal.aborted) throw error;
  } finally { clock.clear(timer); }
  return statuses;
}

const ADD_GEMINI_ACCOUNT = `On the gateway machine, run: ${GATEWAY_LOGIN_COMMAND} gemini`;
const GEMINI_NO_ACCOUNT = `Gemini skipped: no account or key. ${ADD_GEMINI_ACCOUNT}`;
const GEMINI_ACCOUNT_UNREAD = "Gemini account unknown; checking it anyway.";
/** The host answers from a cache and says "reading" until its first read of the gateway lands. */
const GEMINI_READ_ATTEMPTS = 15;

type GeminiGateway = "no-account" | "account" | "unread";

function accountIn(usage: GeminiUsage | undefined): GeminiGateway | "reading" {
  if (usage === undefined || usage.status === "not-installed") return "unread";
  if (usage.status === "unavailable") return usage.reason === "reading" ? "reading" : "unread";
  const halves = [usage.accounts, usage.keys];
  if (halves.some(half => half.status === "read" && half.rows.length > 0)) return "account";
  if (halves.every(half => half.status === "read" && !half.stale)) return "no-account";
  return halves.some(half => half.status === "read" ? half.stale : half.reason === "reading") ? "reading" : "unread";
}

async function readGeminiGateway(environment: NodeJS.ProcessEnv, signal: AbortSignal, runtime: Runtime): Promise<GeminiGateway> {
  const read = runtime.readGeminiUsage ?? (async (from, until) => (await readPlaneUsage(from, until)).gemini);
  const pause = runtime.pause ?? (until => delay(GEMINI_ACCOUNT_POLL_MILLISECONDS, undefined, { signal: until }));
  for (let attempt = 1; attempt <= GEMINI_READ_ATTEMPTS; attempt += 1) {
    let found: GeminiGateway | "reading";
    try {
      found = accountIn(await read(environment, AbortSignal.any([signal, AbortSignal.timeout(USAGE_REQUEST_DEADLINE_MS)])));
    } catch (error) {
      if (signal.aborted) throw error;
      return "unread";
    }
    if (found !== "reading") return found;
    await pause(signal);
  }
  return "unread";
}

type InstalledInventory =
  | { kinds: SetupFinalAgent[]; notice: string | undefined }
  | { kind: SetupFinalAgent | "unknown"; reason: string };

/** `gemini` is absent where a new Gemini agent does not start on the gateway. */
function installedKinds(status: AgentFeedStatusMessage, gemini: GeminiGateway | undefined): InstalledInventory {
  if (status.agentCliPresence === undefined) return { kind: "unknown", reason: UNREPORTED };
  const kinds: SetupFinalAgent[] = [];
  for (const kind of ["claude", "codex"] as const) {
    if (status.agentCliPresence[kind] === "present") kinds.push(kind);
  }
  let notice: string | undefined;
  if (status.agentCliPresence.gemini === "present") {
    if (gemini === "no-account") notice = GEMINI_NO_ACCOUNT;
    else kinds.push("gemini");
    if (gemini === "unread") notice = GEMINI_ACCOUNT_UNREAD;
  }
  if (kinds.length === 0) {
    if (notice === undefined) return { kind: "unknown", reason: "No installed agent kinds are reported." };
    return { kind: "gemini", reason: `The Gemini gateway has no account or key, and no other agent is installed. ${ADD_GEMINI_ACCOUNT}` };
  }
  return { kinds, notice };
}

/** The machine reports what its next Gemini start does, so nothing is started to find out. */
async function readInventory(status: AgentFeedStatusMessage, readGateway: () => Promise<GeminiGateway>): Promise<InstalledInventory> {
  if (status.status !== "feed-available") throw new Error("Machine feed is unavailable.");
  const onGateway = status.agentCliPresence?.gemini === "present" && status.launchRoutes?.gemini?.route === "configured";
  return installedKinds(status, onGateway ? await readGateway() : undefined);
}

function agentFailure(result: Awaited<ReturnType<typeof checkPlaneAgent>>): NonNullable<SetupPlaneReport["failure"]> {
  const { machine, kind, stage } = result;
  const prefix = `${machine} ${kind} ${stage}: `;
  let reason = result.reason ?? "Agent check failed.";
  if (reason.startsWith(prefix)) reason = reason.slice(prefix.length);
  if (result.code === "agent-time-limit" && result.stage === "brief" && result.screenKind !== undefined) {
    reason += ` (${result.screenKind.replaceAll("-", " ")})`;
  }
  if (result.cleanup !== "gone") reason += result.cleanup === "unconfirmed"
    ? ` Agent ${result.name} may still be running: ${result.cleanupReason ?? "Cleanup unconfirmed."}` : ` ${result.cleanupReason ?? "No agent was started."}`;
  return { machine, kind, stage, reason, name: result.name, fault: result.fault ?? "uncertain", code: result.code ?? `${stage}-failed` };
}

/** Before any agent starts: the machine runs the named build and has every named kind. */
function requireExpected(status: AgentFeedStatusMessage, inventory: InstalledInventory, expect: SetupCheckExpectation, visit: (kind: SetupFinalAgent) => void): void {
  if (expect.build !== undefined && status.build !== expect.build) {
    if (status.build === undefined || !/^[a-f0-9]{40}$/u.test(status.build)) throw new SetupCheckFailure("uncertain", "build-unreported", "The machine's build is unreported.");
    throw new SetupCheckFailure("uncertain", "build-mismatch", `The machine reports build ${status.build}.`);
  }
  for (const expected of expect.kinds ?? []) {
    if ("kinds" in inventory && inventory.kinds.includes(expected)) continue;
    const why = "notice" in inventory ? inventory.notice : "reason" in inventory ? inventory.reason : undefined;
    visit(expected);
    const presence = status.agentCliPresence?.[expected];
    // The person removing it or a changed PATH reads the same as a build that lost it.
    if (presence === "missing") throw new SetupCheckFailure("uncertain", "kind-missing", `${expected} is missing.`);
    if (presence === undefined) throw new SetupCheckFailure("uncertain", "kind-unconfirmed", UNREPORTED);
    // Only Gemini can be present and still left out here: its gateway has no account.
    throw new SetupCheckFailure("outside", "no-account", why ?? GEMINI_NO_ACCOUNT);
  }
}

/** A kind must answer with Cairn's tool only where the machine says a start gets the server. */
function toolPlan(status: AgentFeedStatusMessage | undefined, kind: SetupFinalAgent): "required" | Exclude<SetupToolProof, "answered" | "answered-locally"> {
  const reported = status?.corpusTools?.[kind];
  if (reported === undefined) return "not-reported";
  if (reported === "registered") return "required";
  if (reported === "disabled") return "disabled";
  // A "missing" that was not waited for can be from before setup registered the tools.
  return WAITED_FOR_AGENTS.includes(kind) ? "not-registered" : "none-reported-yet";
}

function toolNotices(results: SetupPlaneReport["results"]): string[] {
  const kinds = (proof: SetupToolProof) => [...new Set(results.filter(result => result.tools === proof).map(result => result.kind))].join(", ");
  return ([
    ["answered", "Cairn's tools answer", ""], ["answered-locally", "Cairn's tools answer on the host", ""],
    ["not-registered", "Cairn's tools not tried", " (not registered)"], ["not-reported", "Cairn's tools not tried", " (not reported)"],
    ["disabled", "Cairn's tools not tried", " (switched off)"],
    ["none-reported-yet", "Cairn's tools not tried", " (no registration reported yet)"],
  ] as const).flatMap(([proof, line, why]) => kinds(proof) === "" ? [] : [`${line}: ${kinds(proof)}${why}.`]);
}

async function readGeminiAgain(statuses: Map<string, AgentFeedStatusMessage>, machine: string,
  read: (until: AbortSignal) => Promise<Map<string, AgentFeedStatusMessage>>, signal: AbortSignal, clock = SYSTEM_TOOL_CLOCK): Promise<Error | undefined> {
  const first = statuses.get(machine);
  if (first?.corpusTools?.gemini !== "missing") return;
  const limit = new AbortController();
  const until = AbortSignal.any([signal, limit.signal]);
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const stopped = new Promise<undefined>(resolve => {
    listener = addAbortListener(until, () => resolve(undefined));
  });
  const timer = clock.set(() => limit.abort(), TOOL_REPORT_POLL_MILLISECONDS);
  try {
    const next = await Promise.race([stopped, Promise.resolve().then(() => read(until))]);
    signal.throwIfAborted();
    if (limit.signal.aborted) return new Error("Gemini tool registration refresh timed out.");
    const gemini = next?.get(machine)?.corpusTools?.gemini;
    if (gemini === "registered" || gemini === "disabled") {
      statuses.set(machine, { ...first, corpusTools: { ...first.corpusTools, gemini } });
    }
    return undefined;
  } catch (error) {
    if (signal.aborted) throw error;
    return new Error("Could not refresh Gemini tool registration.", { cause: error });
  } finally {
    listener?.[Symbol.dispose]();
    clock.clear(timer);
  }
}

function reportRefreshFailure(report: SetupPlaneReport, machine: string, failure: Error | undefined): void {
  if (failure !== undefined) addNotice(report, `${machine}: ${failure.message}`);
}

// Expectations are held against the one named machine.
function namedExpectation({ only, expect }: Runtime): SetupCheckExpectation {
  return only === undefined || expect === undefined ? {} : expect;
}

function agentInput(machine: string, kind: SetupFinalAgent, plan: ReturnType<typeof toolPlan>): PlaneAgentCheckInput {
  return { machine, kind, workingDirectory: SETUP_PROBE_DIRECTORY, ...(plan === "required" ? { tool: true } : {}) };
}

// The check runs on the host, where the tool's read never leaves the machine.
function withProof(result: PlaneAgentCheckResult, plan: ReturnType<typeof toolPlan>, local: boolean): SetupPlaneReport["results"][number] {
  if (!result.ok) return result;
  const answered = local ? "answered-locally" : "answered";
  return { ...result, tools: plan === "required" ? answered : plan };
}

function passed(report: SetupPlaneReport): void {
  report.ok = true;
  const notices = [...report.notices ?? [], ...toolNotices(report.results)];
  if (notices.length > 0) report.notices = notices;
}

// A machine can drop off, or change its build or its tools, while its agents are checked.
function requireUnchanged(machines: SetupPlaneReport["machines"], before: Map<string, AgentFeedStatusMessage>, after: Map<string, AgentFeedStatusMessage>, visit: (node: string) => void): void {
  for (const { nodeId, kinds } of machines) {
    if (after.get(nodeId)?.status !== "feed-available") {
      visit(nodeId);
      throw new SetupCheckFailure("uncertain", "machine-offline", "The machine went offline during the check.");
    }
    // Gemini's report can still follow its registration here, so it counts only where its tools were tried.
    const tried = kinds.includes("gemini") && before.get(nodeId)?.corpusTools?.gemini === "registered" ? SETUP_FINAL_AGENTS : WAITED_FOR_AGENTS;
    const said = (status: AgentFeedStatusMessage | undefined) => JSON.stringify([status?.build, ...tried.map(kind => status?.corpusTools?.[kind])]);
    if (said(before.get(nodeId)) === said(after.get(nodeId))) continue;
    visit(nodeId);
    throw new SetupCheckFailure("uncertain", "build-changed", "The machine's build or tools changed during the check.");
  }
}

function startFailure(machine: string, kind: SetupFinalAgent | "unknown", name: string | undefined, error: unknown, signal: AbortSignal): NonNullable<SetupPlaneReport["failure"]> {
  return { machine, kind, stage: "start", ...(name === undefined ? {} : { name }), reason: error instanceof Error ? error.message : "Cannot check the fleet.",
    ...(error instanceof SetupCheckFailure ? { fault: error.fault, code: error.code }
      : { fault: "uncertain", code: fallbackCode(signal, error instanceof PlaneConnectionError, "check-failed") }) };
}

/** Why Gemini cannot start there yet, when the machine refused it for that; a Gemini that started and failed has none. */
function geminiNotReady(result: Awaited<ReturnType<typeof checkPlaneAgent>>): string | undefined {
  const refusal = result.cleanup === "not-needed" ? result.evidence.find(message => message.type === "error") : undefined;
  if (refusal?.daemonCode === "gemini-signed-out" || refusal?.daemonCode === GEMINI_ROUTE_UNUSABLE_FAILURE) return refusal.message;
  return undefined;
}

function addNotice(report: SetupPlaneReport, line: string): void {
  report.notices = [...new Set([...report.notices ?? [], line])];
}

/** Beside another agent, a Gemini that nobody named and that cannot start yet is one line and leaves the machine's list. */
function leaveGeminiOut(report: SetupPlaneReport, target: SetupPlaneReport["machines"][number], result: Awaited<ReturnType<typeof checkPlaneAgent>>, expect: SetupCheckExpectation): boolean {
  const named = expect.kinds?.includes("gemini") === true;
  const line = result.kind === "gemini" && target.kinds.length > 1 && !named ? geminiNotReady(result) : undefined;
  if (line === undefined) return false;
  target.kinds = target.kinds.filter(installed => installed !== "gemini");
  addNotice(report, line);
  return true;
}

/** The machines to check: the named one, or every reported one once none expected is missing. */
function targetStatuses(statuses: Map<string, AgentFeedStatusMessage>, only: string | undefined, expected: readonly string[], visit: (node: string) => void): Iterable<[string, AgentFeedStatusMessage]> {
  if (only !== undefined) {
    const named = statuses.get(only);
    if (named === undefined) throw new Error("The fleet does not report this machine.");
    if (named.status !== "feed-available") throw new Error("Machine is offline.");
    return [[only, named]];
  }
  for (const node of new Set(expected)) {
    visit(node);
    if (!statuses.has(node)) throw new Error("Machine is missing from the fleet snapshot.");
  }
  return statuses;
}

export async function checkSetupPlane(expected: readonly string[], environment: NodeJS.ProcessEnv, signal: AbortSignal, runtime: Runtime = {}): Promise<SetupPlaneReport> {
  const report: SetupPlaneReport = { version: 1, ok: false, machines: [], results: [] };
  const { only } = runtime;
  const expect = namedExpectation(runtime);
  let machine = only ?? expected[0] ?? "unknown";
  let kind: SetupFinalAgent | "unknown" = "unknown";
  let name: string | undefined;
  try {
    if (expected.length === 0 || expected.some(node => !node.trim())) throw new Error("Expected machines are required.");
    const endpoint = await (runtime.loadEndpoint ?? loadSetupHostEndpoint)(environment, expected[0]!);
    const open = runtime.openPlane ?? openPlaneConnection;
    const statuses = await readReportedTools(until => readFleetSnapshot(endpoint, open, expected[0]!, until), signal, runtime);
    let gateway: Promise<GeminiGateway> | undefined;
    const readGateway = () => gateway ??= readGeminiGateway(environment, signal, runtime);
    for (const [nodeId, status] of targetStatuses(statuses, only, [...expected, ...endpoint.expectedMachines ?? []], node => { machine = node; })) {
      machine = nodeId;
      const inventory = await readInventory(status, readGateway);
      requireExpected(status, inventory, expect, missing => { kind = missing; });
      if ("reason" in inventory) { kind = inventory.kind; throw new Error(inventory.reason); }
      if (inventory.notice !== undefined) addNotice(report, inventory.notice);
      report.machines.push({ nodeId, kinds: inventory.kinds });
    }
    for (const target of report.machines) {
      for (const agentKind of [...target.kinds]) {
        machine = target.nodeId; kind = agentKind;
        signal.throwIfAborted();
        if (kind === "gemini") {
          await readGeminiAgain(statuses, machine, until => readFleetSnapshot(endpoint, open, expected[0]!, until), signal, runtime.clock)
            .then(refreshFailure => reportRefreshFailure(report, machine, refreshFailure));
          signal.throwIfAborted();
        }
        const nonce = randomUUID();
        const agentName = planeAgentCheckName(nonce);
        name = agentName;
        runtime.progress?.({ machine, kind, name: agentName });
        const plan = toolPlan(statuses.get(machine), kind);
        const result = await (runtime.checkAgent ?? checkPlaneAgent)(agentInput(machine, kind, plan), environment, {
          loadEndpoint: () => Promise.resolve(endpoint), openPlane: open, signal, nonce: () => nonce,
          waitProgress: (step, seconds) => runtime.progress?.({ machine, kind: agentKind, name: agentName, waiting: { step, seconds } }),
          ...pauseOptions(runtime.pause),
        });
        if (leaveGeminiOut(report, target, result, expect)) { name = undefined; continue; }
        report.results.push(withProof(result, plan, machine === expected.at(-1)));
        if (!result.ok) {
          report.failure = agentFailure(result);
          return report;
        }
        name = undefined;
      }
    }
    requireUnchanged(report.machines, statuses, await readFleetSnapshot(endpoint, open, expected[0]!, signal), node => { machine = node; });
    passed(report);
  } catch (error) { report.failure = startFailure(machine, kind, name, error, signal); }
  return report;
}

export async function runSetupPlaneCli(args: readonly string[], environment: NodeJS.ProcessEnv, print: (line: string) => void, runtime: { clock?: ToolClock; pause?: Runtime["pause"]; input?: Readable } = {}): Promise<number> {
  const started = process.hrtime.bigint();
  const controller = new AbortController();
  const cancel = (): void => { if (!controller.signal.aborted) controller.abort(); };
  let disposeStdin: (() => void) | undefined;
  const clock = runtime.clock ?? SYSTEM_TOOL_CLOCK;
  const ceiling = clock.set(() => controller.abort(new DOMException("The check reached its time limit.", "TimeoutError")), SETUP_FINAL_CHECK_TIMEOUT_MS);
  process.on("SIGINT", cancel); process.on("SIGTERM", cancel);
  let exitCode = 1;
  try {
    const { values } = parseArgs({ args: [...args], allowPositionals: false, options: { machine: { type: "string" }, host: { type: "string" }, only: { type: "string" }, "expect-kinds": { type: "string" }, build: { type: "string" }, "cancel-via-stdin": { type: "boolean" } } });
    if (values.machine === undefined || values.host === undefined) throw new Error("Machine and host are required.");
    if (values["cancel-via-stdin"]) disposeStdin = listenForStdinCancel(runtime.input ?? process.stdin, cancel);
    const expect = readExpectation(values["expect-kinds"], values.build);
    if (values.only === undefined && Object.keys(expect).length > 0) throw new Error("Name the machine to check.");
    const result = await checkSetupPlane([...new Set([values.machine, values.host])], environment, controller.signal,
      { progress: progress => print(JSON.stringify({ version: 1, progress })), toolsWait: () => print(SETUP_TOOLS_WAIT_LINE), clock, ...pauseOptions(runtime.pause), ...(values.only === undefined ? {} : { only: values.only, expect }) });
    print(JSON.stringify(result));
    exitCode = result.ok ? 0 : 1;
  } catch (error) {
    print(JSON.stringify({ version: 1, ok: false, machines: [], results: [], failure: {
      machine: "unknown", kind: "unknown", stage: "start", fault: "uncertain", code: "check-failed", reason: error instanceof Error ? error.message : "Cannot check the fleet.",
    } }));
  } finally {
    disposeStdin?.();
    process.off("SIGINT", cancel); process.off("SIGTERM", cancel); clock.clear(ceiling);
    await emitHelperRun("setup-plane-check.mts", started, exitCode, environment);
  }
  return exitCode;
}
if (process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  process.exitCode = await runSetupPlaneCli(process.argv.slice(2), process.env, line => process.stdout.write(`${line}\n`));
}
