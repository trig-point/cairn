import { parseArgs } from "node:util";
import { githubPullRequestRequestSchema, pullRequestAgentLines, type PullRequestAgentRequestMessage } from "@cairn/contract";
import { askPullRequestAgent, originRepository, PullRequestAgentError } from "@cairn/host-service/pull-request-agent-client";
import { CALLER_PANE_REFUSALS, callerPane, type PaneCheck } from "@cairn/host-service/plane-client";

export const LANE_PULL_REQUEST_USAGE = [
  "  cairn lane pull-request <number> [<agent> | --self] [--machine <node>] [--repository <owner>/<name>]",
  "  Says who works on the pull request. With an agent or --self, names it for the pull request.",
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
      options: { self: { type: "boolean" }, machine: { type: "string" }, repository: { type: "string" } } });
    const [number, agent] = positionals;
    if (number === undefined || !/^[1-9]\d*$/u.test(number) || positionals.length > 2 || values.self === true && agent !== undefined) return undefined;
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
  const budget = AbortSignal.timeout(COMMAND_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  try {
    const { number, agent, machine, self } = request;
    const repository = request.repository ?? await originRepository(runtime.directory ?? process.cwd(), environment);
    const asked = githubPullRequestRequestSchema.safeParse({ repository, number });
    if (!asked.success) throw new PullRequestAgentError("Name the repository with --repository <owner>/<name>");
    const operation: PullRequestAgentRequestMessage["operation"] = agent === undefined && self !== true ? { action: "read" }
      : { action: "name", ...agent === undefined ? {} : { agent }, ...machine === undefined ? {} : { machine } };
    let paneId: string | undefined;
    if (operation.action === "name") {
      const caller = callerPane(environment);
      // A shell outside Herdr is the operator's own.
      if ("refusal" in caller && caller.refusal !== "no-pane-id") throw new PullRequestAgentError(CALLER_PANE_REFUSALS[caller.refusal]);
      paneId = "paneId" in caller ? caller.paneId : undefined;
    }
    const result = await (runtime.ask ?? askPullRequestAgent)({ environment, ...asked.data, operation, paneId, signal, checkPane: runtime.checkPane });
    for (const line of pullRequestAgentLines(number, result)) (result.kind === "error" ? runtime.warn : runtime.print)(line);
    return result.kind === "error" ? 1 : 0;
  } catch (error) {
    runtime.warn(error instanceof PullRequestAgentError ? `cairn: ${error.message}`
      : `cairn: pull-request failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
