import { parseArgs } from "node:util";
import { githubPullRequestRequestSchema, pullRequestAgentLines, type PullRequestAgentRequestMessage } from "@cairn/contract";
import { askPullRequestAgent, originRepository, PullRequestAgentError } from "@cairn/host-service/pull-request-agent-client";
import { CALLER_PANE_REFUSALS, callerPane, type PaneCheck } from "@cairn/host-service/plane-client";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";

export const LANE_PULL_REQUEST_USAGE = [
  "  cairn lane pull-request <number> [<agent> | --self | --opened] [--machine <node>] [--repository <owner>/<name>]",
  "  Says who works on the pull request. With an agent or --self, names it for the pull request.",
  "  --opened reports that this session opened it.",
].join("\n");

const COMMAND_MILLISECONDS = 30_000;

export type LanePullRequestRuntime = Readonly<{
  environment: NodeJS.ProcessEnv;
  directory?: string;
  print(line: string): void;
  warn(line: string): void;
  signal?: AbortSignal | undefined;
  checkPane?: PaneCheck;
  ask?: typeof askPullRequestAgent;
}>;

function parsed(args: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, strict: true,
      options: { opened: { type: "boolean" }, self: { type: "boolean" }, machine: { type: "string" }, repository: { type: "string" } } });
    const [number, agent] = positionals;
    if (number === undefined || !/^[1-9]\d*$/u.test(number) || positionals.length > 2
      || [agent !== undefined, values.self === true, values.opened === true].filter(Boolean).length > 1) return undefined;
    if (values.machine !== undefined && agent === undefined) return undefined;
    return { ...values, number: Number(number), agent };
  } catch (error) {
    // An unknown flag; the reason goes above the usage.
    return error instanceof Error ? error.message : String(error);
  }
}

export async function runLanePullRequestCommand(args: readonly string[], runtime: LanePullRequestRuntime): Promise<number> {
  const request = parsed(args);
  if (request === undefined || typeof request === "string") {
    runtime.warn(`cairn: ${request ?? "invalid lane pull-request command"}\n${LANE_PULL_REQUEST_USAGE}`);
    return 2;
  }
  const { environment } = runtime;
  const began = process.hrtime.bigint();
  const ended = async (exitCode: number) => {
    await emitCommandRun("lane-pull-request.ts", began, exitCode, environment);
    return exitCode;
  };
  const budget = AbortSignal.timeout(COMMAND_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  try {
    const { number, agent, machine, self, opened } = request;
    const repository = request.repository ?? await originRepository(runtime.directory ?? process.cwd(), environment);
    const asked = githubPullRequestRequestSchema.safeParse({ repository, number });
    if (!asked.success) throw new PullRequestAgentError("Name the repository with --repository <owner>/<name>");
    const operation: PullRequestAgentRequestMessage["operation"] = opened === true ? { action: "opened" }
      : agent === undefined && self !== true ? { action: "read" }
      : { action: "name", ...agent === undefined ? {} : { agent }, ...machine === undefined ? {} : { machine } };
    let paneId: string | undefined;
    if (operation.action !== "read") {
      const caller = callerPane(environment);
      // A shell outside Herdr is the operator's own.
      if ("refusal" in caller && caller.refusal !== "no-pane-id") throw new PullRequestAgentError(CALLER_PANE_REFUSALS[caller.refusal]);
      paneId = "paneId" in caller ? caller.paneId : undefined;
    }
    const started = admissionClock.now();
    const progress = admissionClock.schedule(() => {
      runtime.warn(`cairn lane pull-request: waiting for the host (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
    }, 2_000);
    let result;
    try {
      result = await (runtime.ask ?? askPullRequestAgent)({ environment, ...asked.data, operation, paneId, signal, checkPane: runtime.checkPane });
    } catch (error) {
      if (operation.action === "read" || error instanceof PullRequestAgentError) throw error;
      throw new PullRequestAgentError(`The host did not confirm (${error instanceof Error ? error.message : String(error)}); the same command is safe to run again`, { cause: error });
    } finally { progress(); }
    for (const line of pullRequestAgentLines(number, result)) (result.kind === "error" ? runtime.warn : runtime.print)(line);
    return await ended(result.kind === "error" ? 1 : 0);
  } catch (error) {
    runtime.warn(error instanceof PullRequestAgentError ? `cairn: ${error.message}`
      : `cairn: pull-request failed: ${error instanceof Error ? error.message : String(error)}`);
    return await ended(1);
  }
}
