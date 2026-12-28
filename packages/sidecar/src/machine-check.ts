import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SETUP_FINAL_AGENTS, SETUP_FINAL_CHECK_TIMEOUT_MS, type MachineUpdateCheck } from "@cairn/contract";
import { unrefTimer } from "./ask-run.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { AttributedAgentFeedStatusMessage } from "./feed/types.ts";

type CheckTarget = Readonly<{ nodeId: string; build: string; kinds: readonly string[] }>;
/** Aborting stops the check; its answer then counts for nothing. */
export type MachineCheck = (target: CheckTarget, signal: AbortSignal) => Promise<MachineUpdateCheck>;

/** In a release and in a checkout alike, the built cli package lies beside the built sidecar. */
const HELPER = fileURLToPath(new URL("../../cli/dist/setup-plane-check.js", import.meta.url));
/** The helper ends itself at its limit. These are for one that does not. */
const LIMIT_MS = SETUP_FINAL_CHECK_TIMEOUT_MS + 30_000;
const CLEANUP_MS = 35_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
/** After an update the feed can be behind the machine's hello. */
const READY_POLL_MS = 1_000;
const READY_POLLS = 120;

export const uncertain = (code: string, reason: string): MachineUpdateCheck => ({ state: "failed", fault: "uncertain", code, reason });
const NO_RESULT = uncertain("check-unreadable", "The check gave no result");

type Report = Readonly<{
  ok?: unknown;
  results?: readonly Readonly<{ machine?: unknown; kind?: unknown; ok?: unknown }>[];
  failure?: Readonly<{ fault?: unknown; code?: unknown; reason?: unknown }>;
  notices?: unknown;
}>;

type Read = Readonly<{ verdict: MachineUpdateCheck; notices?: readonly string[]; said?: string | undefined }>;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function readOutput(output: string, exitCode: number | null, target: CheckTarget, diagnostics: (message: string) => void): Read {
  const report = reportOf(output, diagnostics);
  const notices = Array.isArray(report?.notices) ? report.notices.filter(isText) : [];
  const reason = report?.failure?.reason;
  return { verdict: verdictOf(report, exitCode, target), notices, said: isText(reason) ? reason : undefined };
}

function reportOf(output: string, diagnostics: (message: string) => void): Report | null {
  try {
    return JSON.parse(output.trimEnd().split("\n").at(-1) ?? "") as Report | null;
  } catch (error: unknown) {
    diagnostics(`Machine check output unreadable: ${String(error)}`);
    return null;
  }
}

/** A pass needs a zero exit and a passed result for the machine and for every expected kind. */
function verdictOf(report: Report | null, exitCode: number | null, { nodeId, kinds }: CheckTarget): MachineUpdateCheck {
  if (report?.ok === true) {
    const results: NonNullable<Report["results"]> = Array.isArray(report.results) ? report.results : [];
    const passed = results.filter(result => result.ok === true && result.machine === nodeId).map(result => result.kind);
    const proven = exitCode === 0 && passed.length > 0 && passed.length === results.length && kinds.every(kind => passed.includes(kind));
    return proven ? { state: "passed" } : NO_RESULT;
  }
  const { fault, code, reason } = report?.failure ?? {};
  if (report?.ok !== false || (fault !== "build" && fault !== "outside" && fault !== "uncertain") || !isText(code) || !isText(reason)) return NO_RESULT;
  return { state: "failed", fault, code, reason };
}

type CheckOptions = Readonly<{
  hostNodeId: string;
  environment: NodeJS.ProcessEnv;
  /** Whether the host's own reading shows the machine connected on that build. */
  ready: (nodeId: string, build: string) => boolean;
  diagnostics: (message: string) => void;
  timer?: FenceReadinessTimer | undefined;
  start?: typeof startHelper | undefined;
}>;

const startHelper = (args: readonly string[], env: NodeJS.ProcessEnv) =>
  spawn(process.execPath, [...args], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });

/** Runs the setup check of one machine in its own program, the one `cairn setup check --machine` runs. */
export function createMachineCheck(options: CheckOptions): MachineCheck {
  const { hostNodeId, environment, ready, diagnostics, timer = unrefTimer, start = startHelper } = options;

  const whenReady = ({ nodeId, build }: CheckTarget, signal: AbortSignal) => new Promise<void>(resolve => {
    let cancel: (() => void) | undefined;
    const done = () => { cancel?.(); signal.removeEventListener("abort", done); resolve(); };
    const poll = (left: number) => {
      if (signal.aborted || left === 0 || ready(nodeId, build)) return done();
      cancel = timer(() => poll(left - 1), READY_POLL_MS);
    };
    signal.addEventListener("abort", done, { once: true });
    poll(READY_POLLS);
  });

  function run(target: CheckTarget, signal: AbortSignal): Promise<MachineUpdateCheck> {
    const { nodeId, build, kinds } = target;
    const flags = ["--machine", hostNodeId, "--host", hostNodeId, "--only", nodeId, "--build", build,
      ...(kinds.length === 0 ? [] : ["--expect-kinds", kinds.join(",")]), "--cancel-via-stdin"];
    return new Promise(resolve => {
      diagnostics(`Machine check of ${nodeId} started: build ${build}, kinds ${kinds.join(", ") || "none"}`);
      const child = start([HELPER, ...flags], environment);
      let output = "";
      let stopped: MachineUpdateCheck | undefined;
      let cancel: () => void;
      // A closed stdin is how the helper learns to clean up and end.
      const stop = (why: MachineUpdateCheck) => {
        if (stopped !== undefined) return;
        stopped = why;
        cancel();
        child.stdin.end();
        // SIGTERM only asks the helper to stop, which the closed stdin already did.
        cancel = timer(() => { child.kill("SIGKILL"); }, CLEANUP_MS);
      };
      const abort = () => stop(uncertain("check-stopped", "The check was stopped"));
      let ended = false;
      const finish = ({ verdict, notices = [], said: reason }: Read) => {
        // A launch that fails is followed by "close".
        if (ended) return;
        ended = true;
        cancel();
        signal.removeEventListener("abort", abort);
        const result = stopped ?? verdict;
        const said = result.state === "passed" ? "passed" : `${String(result.fault)} ${String(result.code)}`;
        // A stopped check's own reason names an agent that may still be running.
        const left = stopped === undefined || reason === undefined ? [] : [reason];
        diagnostics([`Machine check of ${nodeId}: ${said}`, ...notices, ...left].join(". "));
        resolve(result);
      };
      child.stdin.on("error", error => diagnostics(`Machine check input failed: ${error.message}`));
      cancel = timer(() => stop(uncertain("time-limit", "The check reached its time limit")), LIMIT_MS);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (output.length <= MAX_OUTPUT) return;
        output = "";
        stop(uncertain("output-limit", "The check said too much"));
      });
      child.once("error", error => finish({ verdict: uncertain("check-failed", `The check did not start: ${error.message}`) }));
      child.once("close", code => finish(readOutput(output, code, target, diagnostics)));
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  return async (target, signal) => {
    await whenReady(target, signal);
    return signal.aborted ? uncertain("check-stopped", "The check was stopped") : run(target, signal);
  };
}

/** What the updates need from the running host: the kinds a machine has, and the check. */
export function composeMachineCheck(hostNodeId: string, environment: NodeJS.ProcessEnv,
  statuses: () => readonly AttributedAgentFeedStatusMessage[], diagnostics: (message: string) => void) {
  const statusOf = (nodeId: string) => statuses().find(status => status.nodeId === nodeId)?.message;
  return {
    // Only a Gemini on the gateway is named: the check leaves a signed-out one of its own out with a line.
    installedKinds: (nodeId: string): string[] => SETUP_FINAL_AGENTS.filter(kind => statusOf(nodeId)?.agentCliPresence?.[kind] === "present"
      && (kind !== "gemini" || statusOf(nodeId)?.launchRoutes?.gemini?.route === "configured")),
    check: createMachineCheck({ hostNodeId, environment, diagnostics, ready(nodeId, build) {
      const status = statusOf(nodeId);
      return status?.status === "feed-available" && status.build === build && status.agentCliPresence !== undefined;
    } }),
  };
}
