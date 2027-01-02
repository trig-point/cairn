import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { normalizeRepositoryKey, type PullRequestAgentFindMessage, type PullRequestAgentRequestMessage, type PullRequestAgentResultMessage } from "@cairn/contract";
import { CALLER_PANE_REFUSALS, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PANE_CHECK_MILLISECONDS, sendAndWait, type PaneCheck } from "./plane-client.ts";

const run = promisify(execFile);
const MAX_REPLY_BYTES = 1024 * 1024;

/** A refusal the person can act on; its message is shown as it is. */
export class PullRequestAgentError extends Error {}

type PullRequestAgentAsk = Readonly<{
  environment: NodeJS.ProcessEnv; repository: string; number: number;
  operation: PullRequestAgentRequestMessage["operation"];
  /** Undefined only for a read, or for the operator's own shell. */
  paneId: string | undefined;
  signal: AbortSignal; checkPane?: PaneCheck | undefined;
}>;

/** Who works on the pull request that has this head commit and base branch. */
export async function findPullRequestAgentByHead(environment: NodeJS.ProcessEnv,
  asked: Readonly<{ repository: string; headOid: string; baseBranch: string }>, signal: AbortSignal):
Promise<PullRequestAgentResultMessage["result"]> {
  const connection = await connect(environment, signal);
  try {
    return await resultOf(connection, { type: "pull-request-agent.find", requestId: randomUUID(), ...asked }, signal);
  } finally { connection.close("terminate"); }
}

async function connect(environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  return openPlaneConnectionWithRetry(await loadLanePlaneEndpoint(environment, signal, MAX_REPLY_BYTES), signal);
}

async function resultOf(connection: Awaited<ReturnType<typeof connect>>,
  message: PullRequestAgentFindMessage | PullRequestAgentRequestMessage, signal: AbortSignal) {
  const reply = await sendAndWait(connection, message, signal);
  if (reply.type === "error") {
    throw new PullRequestAgentError(reply.fieldPath === "type" || reply.code === "unknown-message-type"
      ? "Update Cairn on the host to use this command" : reply.message);
  }
  if (reply.type !== "pull-request-agent.result") throw new PullRequestAgentError("Unexpected reply from the host");
  return reply.result;
}

export async function askPullRequestAgent({ environment, repository, number, operation, paneId, signal, checkPane }: PullRequestAgentAsk):
Promise<PullRequestAgentResultMessage["result"]> {
  const connection = await connect(environment, signal);
  try {
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = paneId === undefined ? undefined : await (checkPane
      // The caller's limit covers the pane check too.
      ?? createPaneCheck(environment, { limit: () => AbortSignal.any([signal, AbortSignal.timeout(PANE_CHECK_MILLISECONDS)]) }))(paneId);
    if (refused !== undefined) throw new PullRequestAgentError(CALLER_PANE_REFUSALS[refused.refusal]);
    return await resultOf(connection, { type: "pull-request-agent.request", requestId: randomUUID(),
      repository, number, operation, ...paneId === undefined ? {} : { paneId } }, signal);
  } finally { connection.close("terminate"); }
}

/** `owner/name` of the checkout's origin, also when it points at the lane's Git relay. */
export async function originRepository(directory: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  let url: string;
  try {
    url = (await run("git", ["-C", directory, "config", "--get", ["remote", "origin", "url"].join(".")],
      { env: { ...environment, GIT_DIR: undefined, GIT_WORK_TREE: undefined }, windowsHide: true })).stdout.trim();
  } catch (error) {
    throw new PullRequestAgentError("No GitHub origin here; add --repository <owner>/<name>", { cause: error });
  }
  return normalizeRepositoryKey(/^http:\/\/127\.0\.0\.1:\d+\/.*?([^/]+\/[^/]+?)\/?$/u.exec(url)?.[1] ?? url);
}
