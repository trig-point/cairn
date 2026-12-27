#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Readable } from "node:stream";
import { SETUP_PROBE_DIRECTORY, type AgentFeedStatusMessage } from "@cairn/contract";
import { configSchema } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readProtectedText } from "./admission-files.ts";
import { emitHelperRun } from "./command-telemetry.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { listenForStdinCancel } from "./setup-stdin-cancel.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, type SetupFinalAgent, type SetupPlaneReport, type SetupPlaneProgress } from "./setup-final-types.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import { checkPlaneAgent, planeAgentCheckName } from "./setup-plane-agent.ts";
import { hostPlaneCredentialPath, hostPlaneEndpoint, parsePlaneConfigJson } from "./setup-plane-client.ts";
import { openPlaneConnection, type PlaneEndpoint, type OpenPlaneConnection } from "@cairn/host-service/plane-client";

type SetupEndpoint = PlaneEndpoint & { expectedMachines?: readonly string[]; gatewayServesGemini?: boolean };

type Runtime = {
  loadEndpoint?: typeof loadSetupHostEndpoint;
  openPlane?: typeof openPlaneConnection;
  checkAgent?: typeof checkPlaneAgent;
  progress?: (progress: SetupPlaneProgress) => void;
  pause?: (signal: AbortSignal) => Promise<void>;
  only?: string;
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
  const gatewayServesGemini = parsed.data.modelRelay?.balancers.includes("gemini") === true;
  return { ...hostPlaneEndpoint(parsed.data, configPath, credentialPath, credentialText), expectedMachines, gatewayServesGemini };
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

const GEMINI_NOT_SET_UP = "Gemini is not set up on the gateway.";

type InstalledInventory =
  | { kinds: SetupFinalAgent[]; geminiNotSetUp: boolean }
  | { kind: SetupFinalAgent | "unknown"; reason: string };

function gatewayCoversGemini(status: AgentFeedStatusMessage, gatewayServesGemini: boolean | undefined): boolean {
  if (gatewayServesGemini !== undefined) return gatewayServesGemini;
  // Without host config in tests, the machine's own route tells whether the gateway serves Gemini.
  return status.launchRoutes?.gemini !== undefined && status.launchRoutes.gemini.route !== "none";
}

function installedKinds(status: AgentFeedStatusMessage, gatewayServesGemini: boolean | undefined): InstalledInventory {
  if (status.agentCliPresence === undefined) return { kind: "unknown", reason: "Installed agent presence is unreported." };
  const kinds: SetupFinalAgent[] = [];
  for (const kind of ["claude", "codex"] as const) {
    if (status.agentCliPresence[kind] === "present") kinds.push(kind);
  }
  let geminiNotSetUp = false;
  if (status.agentCliPresence.gemini === "present") {
    if (gatewayCoversGemini(status, gatewayServesGemini)) kinds.push("gemini");
    else geminiNotSetUp = true;
  }
  return kinds.length === 0 ? { kind: "unknown", reason: "No installed agent kinds are reported." } : { kinds, geminiNotSetUp };
}

function agentFailure(result: Awaited<ReturnType<typeof checkPlaneAgent>>): NonNullable<SetupPlaneReport["failure"]> {
  const { machine, kind, stage } = result;
  const prefix = `${machine} ${kind} ${stage}: `;
  let reason = result.reason ?? "Agent check failed.";
  if (reason.startsWith(prefix)) reason = reason.slice(prefix.length);
  if (result.cleanup !== "gone") reason += result.cleanup === "unconfirmed"
    ? ` Agent ${result.name} may still be running: ${result.cleanupReason ?? "Cleanup unconfirmed."}` : ` ${result.cleanupReason ?? "No agent was started."}`;
  return { machine, kind, stage, reason };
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
  let machine = only ?? expected[0] ?? "unknown";
  let kind: SetupFinalAgent | "unknown" = "unknown";
  let geminiNotSetUp = false;
  try {
    if (expected.length === 0 || expected.some(node => !node.trim())) throw new Error("Expected machines are required.");
    const endpoint = await (runtime.loadEndpoint ?? loadSetupHostEndpoint)(environment, expected[0]!);
    const open = runtime.openPlane ?? openPlaneConnection;
    const statuses = await readFleetSnapshot(endpoint, open, expected[0]!, signal);
    for (const [nodeId, status] of targetStatuses(statuses, only, [...expected, ...endpoint.expectedMachines ?? []], node => { machine = node; })) {
      machine = nodeId;
      if (status.status !== "feed-available") throw new Error("Machine feed is unavailable.");
      const inventory = installedKinds(status, endpoint.gatewayServesGemini);
      if ("reason" in inventory) { kind = inventory.kind; throw new Error(inventory.reason); }
      if (inventory.geminiNotSetUp) geminiNotSetUp = true;
      report.machines.push({ nodeId, kinds: inventory.kinds });
    }
    if (geminiNotSetUp) report.notices = [GEMINI_NOT_SET_UP];
    for (const target of report.machines) {
      for (const agentKind of target.kinds) {
        machine = target.nodeId; kind = agentKind;
        signal.throwIfAborted();
        const nonce = randomUUID();
        runtime.progress?.({ machine, kind, name: planeAgentCheckName(nonce) });
        const result = await (runtime.checkAgent ?? checkPlaneAgent)({ machine, kind, workingDirectory: SETUP_PROBE_DIRECTORY }, environment, {
          loadEndpoint: () => Promise.resolve(endpoint), openPlane: open, signal, nonce: () => nonce,
          ...pauseOptions(runtime.pause),
        });
        report.results.push(result);
        if (!result.ok) {
          report.failure = agentFailure(result);
          return report;
        }
      }
    }
    report.ok = true;
  } catch (error) {
    report.failure = { machine, kind, stage: "start", reason: error instanceof Error ? error.message : "Cannot check the fleet." };
  }
  return report;
}

export async function runSetupPlaneCli(args: readonly string[], environment: NodeJS.ProcessEnv, print: (line: string) => void, runtime: { clock?: ToolClock; pause?: Runtime["pause"]; input?: Readable } = {}): Promise<number> {
  const started = process.hrtime.bigint();
  const controller = new AbortController();
  const cancel = (): void => { if (!controller.signal.aborted) controller.abort(); };
  let disposeStdin: (() => void) | undefined;
  const clock = runtime.clock ?? SYSTEM_TOOL_CLOCK;
  const ceiling = clock.set(cancel, SETUP_FINAL_CHECK_TIMEOUT_MS);
  process.on("SIGINT", cancel); process.on("SIGTERM", cancel);
  let exitCode = 1;
  try {
    const { values } = parseArgs({ args: [...args], allowPositionals: false, options: { machine: { type: "string" }, host: { type: "string" }, only: { type: "string" }, "cancel-via-stdin": { type: "boolean" } } });
    if (values.machine === undefined || values.host === undefined) throw new Error("Machine and host are required.");
    if (values["cancel-via-stdin"]) disposeStdin = listenForStdinCancel(runtime.input ?? process.stdin, cancel);
    const result = await checkSetupPlane([...new Set([values.machine, values.host])], environment, controller.signal,
      { progress: progress => print(JSON.stringify({ version: 1, progress })), ...pauseOptions(runtime.pause), ...(values.only === undefined ? {} : { only: values.only }) });
    print(JSON.stringify(result));
    exitCode = result.ok ? 0 : 1;
  } catch (error) {
    print(JSON.stringify({ version: 1, ok: false, machines: [], results: [], failure: {
      machine: "unknown", kind: "unknown", stage: "start", reason: error instanceof Error ? error.message : "Cannot check the fleet.",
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
