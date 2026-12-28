import type { Readable, Writable } from "node:stream";
import { nameAgentCommand, namePullRequestCommand } from "@cairn/contract";
import { GITHUB_HOST } from "@cairn/contract/config";
import { askPullRequestAgent } from "@cairn/host-service/pull-request-agent-client";
import { callerPane } from "@cairn/host-service/plane-client";

/** How long `gh` waits for the host after it has done its work. */
const REPORT_LIMIT_MS = 2_000;
/** The address is the last thing `gh pr create` prints. */
const TAIL_CHARACTERS = 4_096;
const ADDRESS = new RegExp(String.raw`^https://${GITHUB_HOST.replaceAll(".", String.raw`\.`)}/([\w.-]+/[\w.-]+)/pull/([1-9]\d*)\s*$`, "gmu");

export type OpenedPullRequest = Readonly<{ repository: string; number: number }>;

/** Watches `gh pr create` for the address it prints; returns undefined for any other command. */
export function watchForPullRequest(command: string, parameters: readonly string[], stdout: Readable): (() => OpenedPullRequest | undefined) | undefined {
  if (command !== "pr" || parameters[0] !== "create" && parameters[0] !== "new") return undefined;
  let tail = "";
  stdout.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-TAIL_CHARACTERS); });
  return () => {
    const match = [...tail.matchAll(ADDRESS)].at(-1);
    return match === undefined ? undefined : { repository: match[1]!, number: Number(match[2]) };
  };
}

export type ReportDependencies = Readonly<{ ask: typeof askPullRequestAgent; signal(milliseconds: number): AbortSignal }>;

/** Tells the host who opened the pull request. It never throws: `gh` has done its work by now. */
export async function reportOpenedPullRequest(opened: OpenedPullRequest, environment: NodeJS.ProcessEnv, stderr: Writable,
  { ask, signal }: ReportDependencies = { ask: askPullRequestAgent, signal: milliseconds => AbortSignal.timeout(milliseconds) }): Promise<void> {
  const caller = callerPane(environment);
  let problem: string | undefined;
  let retry = true;
  try {
    if ("refusal" in caller) problem = "this session has no pane Cairn can trust";
    else {
      const result = await ask({ environment, ...opened, operation: { action: "opened" }, paneId: caller.paneId, signal: signal(REPORT_LIMIT_MS) });
      if (result.kind === "error") {
        problem = result.detail;
        // Sending it again can't change who was named since.
        retry = result.code !== "already-named";
      }
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (problem !== undefined) {
    // Without a pane the host can't tell who opened it, so the retry has to name the agent.
    const command = "refusal" in caller ? nameAgentCommand : namePullRequestCommand;
    stderr.write(`Cairn did not record who works on this pull request: ${problem}\n`
      + (retry ? `Retry: ${command(opened.repository, opened.number)}\n` : ""));
  }
}
