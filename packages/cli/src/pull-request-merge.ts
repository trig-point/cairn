import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { GITHUB_MERGE_DEADLINE_ENV, GITHUB_MERGE_EXPIRED_EXIT, githubPullRequestRequestSchema,
  githubMergeShaSchema, PULL_REQUEST_READ_DEADLINE_MS, type MergeCheckAnswer } from "@cairn/contract";
import { loadConfig } from "@cairn/contract/config";
import { laneGitHubCli } from "@cairn/connector";
import { loadLanePlaneEndpoint, openPlaneConnection, sendAndWait } from "@cairn/host-service/plane-client";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { escapeUnprintable } from "./setup/cloudflare-client.ts";

const USAGE = "Usage: cairn pull-request merge <repository> <number> <head-sha> [--method <squash|merge|rebase>] [--json]";
const LEDGER_UNREAD = "Ledger can't be read, merges wait";
const DECISION_LIFETIME_NS = 30_000_000_000n;
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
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
  try {
    const { stdout } = await execute(executable, args, { env, windowsHide: true, timeout: GITHUB_REQUEST_TIMEOUT_MS, killSignal: "SIGKILL" });
    return { code: 0, stdout };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number" &&
      "stdout" in error && typeof error.stdout === "string") return { code: error.code, stdout: error.stdout };
    throw error;
  }
} };

function parse(args: readonly string[]) {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true,
    options: { method: { type: "string", default: "squash" }, json: { type: "boolean", default: false } } });
  const [repository, decimal, headSha] = positionals;
  const number = Number(decimal);
  if (positionals.length !== 3 || decimal === undefined || decimal.trim() !== decimal || !/^\d+$/u.test(decimal) ||
    !githubPullRequestRequestSchema.safeParse({ repository, number }).success || repository === undefined ||
    headSha === undefined || !githubMergeShaSchema.safeParse(headSha).success) throw new Error(USAGE);
  const method = values.method;
  if (method !== "squash" && method !== "merge" && method !== "rebase") throw new Error(USAGE);
  return { repository: repository.toLowerCase(), number, headSha, method, json: values.json };
}

async function readLedger(context: Context, { repository, number, headSha }: ReturnType<typeof parse>): Promise<MergeCheckAnswer> {
  const signal = AbortSignal.timeout(PULL_REQUEST_READ_DEADLINE_MS);
  const endpoint = await loadLanePlaneEndpoint(context.environment, signal, 256 * 1024);
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const reply = await sendAndWait(plane, { type: "tracked-work.pull-request.merge-check", requestId: randomUUID(), repository, number, headSha }, signal);
    if (reply.type !== "tracked-work.pull-request.merge-check.result") throw new Error(LEDGER_UNREAD);
    return reply.answer;
  } finally { plane.close("terminate"); }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function httpReply({ stdout }: GhResult) {
  const status = /^HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})(?:[ \t][^\r\n]*)?\r?\n/u.exec(stdout)?.[1];
  const separator = /\r?\n\r?\n/u.exec(stdout);
  if (status === undefined || separator === null) throw new Error("GitHub response has no HTTP status");
  return { status: Number(status), json: (): unknown => JSON.parse(stdout.slice(separator.index + separator[0].length)) };
}

function matches(body: unknown, reading: Reading): boolean {
  const pull = record(body), base = record(pull?.base);
  return pull?.state === "open" && record(pull.head)?.sha === reading.headSha &&
    base?.ref === reading.targetBranch && record(base.repo)?.id === reading.repositoryId;
}

async function merge(args: ReturnType<typeof parse>, context: Context, io: Runtime): Promise<number> {
  const wait = <Result>(label: string, operation: () => Promise<Result>) =>
    installWait({ progress: context.progress, elapsed: true, heartbeat: true }, label, admissionClock, operation);
  const deadline = io.now() + DECISION_LIFETIME_NS;
  const ledger = await wait("Reading the merge ledger", () => readLedger(context, args))
    .catch((error: unknown) => ({ kind: "failed" as const, error }));
  const reading = ledger.kind === "reading" ? ledger : undefined;
  const finish = (result: Outcome, message: string): number => {
    const reasons = reading?.mayMerge.reasons ?? [];
    const stops = reading?.stops ?? null;
    if (args.json) context.print(JSON.stringify({ ...result, message, reasons, stops }));
    else {
      const write = result.outcome === "merged" ? context.print : context.warn;
      write(result.outcome === "merged" ? `Merged ${result.sha}` : message);
      if (reasons.length > 0) {
        if (result.outcome === "merged" && stops === "off") write("Would have stopped");
        for (const reason of reasons) write(escapeUnprintable(`  ${reason.kind} (${reason.owner}): ${reason.missing}`));
      }
    }
    return result.outcome === "merged" ? 0 : result.outcome === "refused" ? 1 : 2;
  };
  if (reading === undefined) return finish(refused, LEDGER_UNREAD);
  if (reading.repository !== args.repository || reading.pr !== args.number || reading.headSha !== args.headSha ||
    reading.state !== "OPEN" || reading.stops === "not-read" || reading.designDecision !== "none") return finish(refused, LEDGER_UNREAD);
  if (reading.stops === "on" && reading.mayMerge.answer !== "may-merge") return finish(refused, "The ledger says to wait");

  const env = { ...context.environment, CAIRN_GITHUB_REPO: reading.repository, GH_PROMPT_DISABLED: "1", [GITHUB_MERGE_DEADLINE_ENV]: undefined };
  const endpoint = `/repos/${reading.repository}/pulls/${args.number}`;
  let executable: string;
  try {
    const { connector } = await loadConfig({ environment: context.environment, onWarning: () => undefined });
    if (connector === undefined) throw new Error("Connector is not configured");
    executable = laneGitHubCli(connector.paths.stateRoot);
    const checked = await wait("Checking the pull request on GitHub", () =>
      io.gh(executable, ["api", "--include", "--method", "GET", endpoint], env));
    const reply = httpReply(checked);
    if (reply.status >= 400 && reply.status < 500) return finish(refused, `GitHub refused the read (HTTP ${reply.status})`);
    if (reply.status !== 200 || checked.code !== 0) return finish(unknown, "Could not read the pull request on GitHub");
    if (!matches(reply.json(), reading)) return finish(refused, "Pull request head, base, repository or state changed");
  } catch (error) {
    return finish(unknown, new Error("Could not read the pull request on GitHub", { cause: error }).message);
  }

  const expired = "Ledger answer expired, run the command again";
  try {
    // GitHub checks the head again on PUT. The base, repository and ledger can still change after the GET.
    const written = await wait("Merging the pull request on GitHub", () => io.now() >= deadline
      ? Promise.resolve({ code: GITHUB_MERGE_EXPIRED_EXIT, stdout: "" })
      : io.gh(executable, ["api", "--include", "--method", "PUT", `${endpoint}/merge`, "-f", `sha=${args.headSha}`, "-f", `merge_method=${args.method}`],
        { ...env, [GITHUB_MERGE_DEADLINE_ENV]: String(deadline) }));
    if (written.code === GITHUB_MERGE_EXPIRED_EXIT && written.stdout === "") return finish(refused, expired);
    const reply = httpReply(written);
    if (reply.status >= 400 && reply.status < 500 && reply.status !== 408) return finish(refused, `GitHub refused the merge (HTTP ${reply.status})`);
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
  try {
    if (args.length === 1 && args[0] === "--help" || args.length === 2 && args[0] === "merge" && args[1] === "--help") {
      context.print(USAGE);
      return exit = 0;
    }
    if (args[0] !== "merge") { context.warn(USAGE); return exit; }
    const request = await Promise.resolve().then(() => parse(args.slice(1))).catch((error: unknown) => ({ error }));
    if ("error" in request) { context.warn(USAGE); return exit; }
    return exit = await merge(request, context, io);
  } finally { await emitCommandRun("pull-request-merge.ts", started, exit, context.environment); }
}
