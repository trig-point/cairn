import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { GITHUB_MERGE_DEADLINE_ENV, GITHUB_MERGE_EXPIRED_EXIT, githubPullRequestRequestSchema,
  MAY_MERGE_RULE_VERSION, PULL_REQUEST_MERGE_MAX_REPLY_BYTES, PULL_REQUEST_REPOSITORY_NOT_CONNECTED, GITHUB_MERGE_TIMEOUT_EXIT, GITHUB_MERGE_WINDOW_MS, githubMergeShaSchema, PULL_REQUEST_MERGE_CHECK_DEADLINE_MS, pullRequestAnswerOf, pullRequestConnectReason, pullRequestReasonText, pullTitleBodyDigest, type MergeCheckAnswer } from "@cairn/contract";
import { loadConfig } from "@cairn/contract/config";
import { mergeDecisionLines } from "@cairn/contract/lifted-stops";
import { laneGitHubCli } from "@cairn/connector";
import { transportDebugEnabled } from "@cairn/host-service";
import { loadLanePlaneEndpoint, openPlaneConnection, planeConnectFailure, sendAndWait } from "@cairn/host-service/plane-client";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { escapeUnprintable } from "./setup/cloudflare-client.ts";

export const PULL_REQUEST_MERGE_USAGE = "Usage: cairn pull-request merge <repository> <number> <head-sha> [--method <squash|merge|rebase>] [--json]";
const LEDGER_UNREAD = "Ledger can't be read, merges wait";
const LEDGER_EXPIRED = "Ledger answer expired, run the command again";
const DECISION_LIFETIME_NS = BigInt(GITHUB_MERGE_WINDOW_MS) * 1_000_000n;
const WRAPPER_TIMEOUT_MS = GITHUB_MERGE_WINDOW_MS + 5_000;
const execute = promisify(execFile);
type Context = Pick<ProgressContext, "progress"> & {
  environment: NodeJS.ProcessEnv; print: (line: string) => void; warn: (line: string) => void;
};
type GhResult = { code: number; stdout: string };
type Runtime = {
  now: () => bigint;
  gh: (executable: string, args: string[], env: NodeJS.ProcessEnv) => Promise<GhResult>;
};
type Reading = Extract<MergeCheckAnswer, { kind: "reading" }>;
type Outcome = { outcome: "merged"; sha: string } | { outcome: "refused" | "unknown"; sha: null };
const refused = { outcome: "refused", sha: null } as const;
const unknown = { outcome: "unknown", sha: null } as const;

const runtime: Runtime = { now: () => process.hrtime.bigint(), gh: async (executable, args, env) => {
  const running = execute(executable, args, { env, windowsHide: true, timeout: WRAPPER_TIMEOUT_MS, killSignal: "SIGTERM" });
  const stop = () => { running.child.kill("SIGTERM"); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const { stdout } = await running;
    return { code: 0, stdout };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number" &&
      "stdout" in error && typeof error.stdout === "string") return { code: error.code, stdout: error.stdout };
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
} };

export function parsePullRequestMerge(args: readonly string[]) {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true,
    options: { method: { type: "string", default: "squash" }, json: { type: "boolean", default: false } } });
  const [repository, decimal, headSha] = positionals;
  const number = Number(decimal);
  if (positionals.length !== 3 || decimal === undefined || decimal.trim() !== decimal || !/^\d+$/u.test(decimal) ||
    !githubPullRequestRequestSchema.safeParse({ repository, number }).success || repository === undefined ||
    headSha === undefined || !githubMergeShaSchema.safeParse(headSha).success) throw new Error(PULL_REQUEST_MERGE_USAGE);
  const method = values.method;
  if (method !== "squash" && method !== "merge" && method !== "rebase") throw new Error(PULL_REQUEST_MERGE_USAGE);
  return { repository: repository.toLowerCase(), number, headSha, method, json: values.json };
}

type Request = ReturnType<typeof parsePullRequestMerge>;

async function readLedger(context: Context, { repository, number, headSha }: Request): Promise<MergeCheckAnswer> {
  const signal = AbortSignal.timeout(PULL_REQUEST_MERGE_CHECK_DEADLINE_MS);
  const endpoint = await loadLanePlaneEndpoint(context.environment, signal, PULL_REQUEST_MERGE_MAX_REPLY_BYTES);
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const reply = await sendAndWait(plane, { type: "tracked-work.pull-request.merge-check", requestId: randomUUID(), repository, number, headSha }, signal);
    if (reply.type !== "tracked-work.pull-request.merge-check.result") {
      const answered = pullRequestAnswerOf(reply);
      if (answered.kind === "not-read") return answered;
      throw new Error(LEDGER_UNREAD);
    }
    return reply.answer;
  } finally { plane.close("terminate"); }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function httpReply({ code, stdout }: GhResult) {
  if (code === GITHUB_MERGE_TIMEOUT_EXIT) throw new Error("GitHub request timed out");
  const status = /^HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})(?:[ \t][^\r\n]*)?\r?\n/u.exec(stdout)?.[1];
  const separator = /\r?\n\r?\n/u.exec(stdout);
  if (status === undefined || separator === null) throw new Error("GitHub response has no HTTP status");
  return { status: Number(status), json: (): unknown => JSON.parse(stdout.slice(separator.index + separator[0].length)) };
}

async function matches(body: unknown, reading: Reading): Promise<boolean> {
  const pull = record(body), base = record(pull?.base);
  return pull?.state === "open" && record(pull.head)?.sha === reading.headSha &&
    base?.ref === reading.targetBranch && record(base.repo)?.id === reading.repositoryId &&
    base.sha === reading.baseTip && await pullTitleBodyDigest(pull.title, pull.body) === reading.titleBodyDigest;
}

const definiteRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

function githubEnvironment(environment: NodeJS.ProcessEnv, repository: string, deadline: bigint): NodeJS.ProcessEnv {
  const { HOME, USERPROFILE, TEMP, TMP, TMPDIR, LANG, LC_ALL, LC_CTYPE, LC_MESSAGES } = environment;
  return { HOME, USERPROFILE, TEMP, TMP, TMPDIR, LANG, LC_ALL, LC_CTYPE, LC_MESSAGES, ...windowsChildVariables(environment),
    CAIRN_GITHUB_REPO: repository, GH_PROMPT_DISABLED: "1", [GITHUB_MERGE_DEADLINE_ENV]: String(deadline) };
}

function writeMergeResult(context: Context, json: boolean, reading: Reading | undefined, result: Outcome, message: string, detail?: string): void {
  const reasons = reading?.mayMerge.reasons ?? [];
  const stops = reading?.stops ?? null;
  const { designDecisionExcludedFiles, designDecisionAdvisories } = reading ?? {};
  if (json) {
    context.print(JSON.stringify({ ...result, message: detail === undefined ? message : `${message}\n${detail}`, reasons, stops, designDecisionExcludedFiles, designDecisionAdvisories },
      (_key, value: unknown) => typeof value === "string" ? value.split("\n").map(escapeUnprintable).join("\n") : value));
    return;
  }
  const write = result.outcome === "merged" ? context.print : context.warn;
  write(result.outcome === "merged" ? `Merged ${result.sha}` : escapeUnprintable(message));
  if (result.outcome !== "merged" && detail !== undefined) for (const line of detail.split("\n")) write(escapeUnprintable(line));
  if (result.outcome === "merged" && stops === "off" && reasons.length > 0) write("Would have stopped");
  for (const reason of reasons) {
    const lines = reason.kind === "design-decision" ? mergeDecisionLines(reason) : [`${reason.kind} (${reason.owner}): ${reason.missing}`];
    for (const line of lines) write(`  ${escapeUnprintable(line)}`);
  }
  if (reading?.designDecision === "blocking") write("Change the work, bring the pivot to the operator, or lift the stop on Stops");
  for (const file of designDecisionExcludedFiles ?? []) write(`Excluded from design decision review: ${escapeUnprintable(file)}`);
  for (const advisory of designDecisionAdvisories ?? []) write(escapeUnprintable(advisory));
}

function ledgerRefusal(reading: Reading, args: Request): string | undefined {
  if (reading.repository !== args.repository || reading.pr !== args.number || reading.headSha !== args.headSha ||
    reading.state !== "OPEN") return LEDGER_UNREAD;
  if (reading.designDecision === "none" && reading.mayMerge.ruleVersion < MAY_MERGE_RULE_VERSION) return LEDGER_UNREAD;
  if (reading.designDecision === "blocking") return "A design decision stops this merge";
  if (reading.designDecision === "not-read") {
    return reading.mayMerge.reasons.find(({ kind }) => kind === "design-decision-not-read")?.cause
      ?? reading.diagnostic ?? "Design decisions could not be read";
  }
  if (reading.stops === "not-read" || reading.baseTip === undefined || reading.titleBodyDigest === undefined) return LEDGER_UNREAD;
  return reading.stops === "on" && reading.mayMerge.answer !== "may-merge" ? "The ledger says to wait" : undefined;
}

function ledgerDetail(ledger: MergeCheckAnswer | { kind: "failed"; error: unknown }): string | undefined {
  if (ledger.kind === "not-read") return pullRequestReasonText(ledger.reason);
  if (ledger.kind === "repository-not-connected") return PULL_REQUEST_REPOSITORY_NOT_CONNECTED;
  if (ledger.kind === "failed") {
    const error = ledger.error;
    if (error instanceof Error && error.message === LEDGER_UNREAD) return undefined;
    return pullRequestConnectReason(planeConnectFailure(error));
  }
  return undefined;
}

async function merge(args: Request, context: Context, io: Runtime): Promise<number> {
  const wait = <Result>(label: string, operation: () => Promise<Result>) =>
    installWait({ progress: context.progress, elapsed: true, heartbeat: true }, label, admissionClock, operation);
  const ledger = await wait("Reading the merge ledger", () => readLedger(context, args))
    .catch((error: unknown) => ({ kind: "failed" as const, error }));
  const deadline = io.now() + DECISION_LIFETIME_NS;
  const reading = ledger.kind === "reading" ? ledger : undefined;
  const finish = (result: Outcome, message: string, detail?: string): number => {
    writeMergeResult(context, args.json, reading, result, message, detail);
    return result.outcome === "merged" ? 0 : result.outcome === "refused" ? 1 : 2;
  };
  if (reading === undefined) return finish(refused, LEDGER_UNREAD, ledgerDetail(ledger));
  const refusal = ledgerRefusal(reading, args);
  if (refusal !== undefined) return finish(refused, refusal);

  if (transportDebugEnabled(context.environment)) return finish(refused, "Disable NODE_DEBUG for GitHub requests");
  const env = githubEnvironment(context.environment, reading.repository, deadline);
  const endpoint = `/repos/${reading.repository}/pulls/${args.number}`;
  let executable: string;
  try {
    const { connector } = await loadConfig({ environment: context.environment, onWarning: () => undefined });
    if (connector === undefined) throw new Error("Connector is not configured");
    executable = laneGitHubCli(connector.paths.stateRoot);
    const checked = await wait("Checking the pull request on GitHub", () =>
      io.gh(executable, ["api", "--include", "--method", "GET", endpoint], env));
    if (checked.code === GITHUB_MERGE_EXPIRED_EXIT) return finish(refused, LEDGER_EXPIRED);
    const reply = httpReply(checked);
    if (definiteRefusal(reply.status)) return finish(refused, `GitHub refused the read (HTTP ${reply.status})`);
    if (reply.status !== 200 || checked.code !== 0) return finish(unknown, "Could not read the pull request on GitHub");
    if (!await matches(reply.json(), reading)) return finish(refused, "Pull request head, base, repository or state changed");
  } catch (error) {
    return finish(unknown, new Error("Could not read the pull request on GitHub", { cause: error }).message);
  }

  try {
    // GitHub checks the head again on PUT. The base, repository and ledger can still change after the GET.
    const written = await wait("Merging the pull request on GitHub", () => io.now() >= deadline
      ? Promise.resolve({ code: GITHUB_MERGE_EXPIRED_EXIT, stdout: "" })
      : io.gh(executable, ["api", "--include", "--method", "PUT", `${endpoint}/merge`, "-f", `sha=${args.headSha}`, "-f", `merge_method=${args.method}`],
        env));
    if (written.code === GITHUB_MERGE_EXPIRED_EXIT && written.stdout === "") return finish(refused, LEDGER_EXPIRED);
    const reply = httpReply(written);
    if (definiteRefusal(reply.status)) return finish(refused, `GitHub refused the merge (HTTP ${reply.status})`);
    const body = reply.status === 200 && written.code === 0 ? record(reply.json()) : undefined;
    if (body?.merged === true && typeof body.sha === "string" && githubMergeShaSchema.safeParse(body.sha).success) {
      return finish({ outcome: "merged", sha: body.sha }, "Merged");
    }
  } catch (error) {
    return finish(unknown, new Error("Merge unconfirmed. Read the pull request before retrying", { cause: error }).message);
  }
  return finish(unknown, "Merge unconfirmed. Read the pull request before retrying");
}

export async function runPullRequestCommand(args: readonly string[], context: Context, io: Runtime = runtime): Promise<number> {
  const started = process.hrtime.bigint();
  let exit = 64;
  const usageError = () => {
    if (args.includes("--json")) context.print(JSON.stringify({ ...refused, message: PULL_REQUEST_MERGE_USAGE, reasons: [], stops: null }));
    else context.warn(PULL_REQUEST_MERGE_USAGE);
    return exit;
  };
  try {
    if (args.length === 1 && args[0] === "--help" || args.length === 2 && args[0] === "merge" && args[1] === "--help") {
      context.print(PULL_REQUEST_MERGE_USAGE);
      return exit = 0;
    }
    if (args[0] !== "merge") return usageError();
    const request = await Promise.resolve().then(() => parsePullRequestMerge(args.slice(1))).catch((error: unknown) => ({ error }));
    if ("error" in request) return usageError();
    return exit = await merge(request, context, io);
  } finally { await emitCommandRun("pull-request-merge.ts", started, exit, context.environment); }
}
