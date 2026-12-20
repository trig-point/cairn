import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  parseReviewRoundCheckpointCounters, reviewRoundObject, parseReviewRoundCheckpointRequest,
  type ReviewRoundCheckpointRequest, type ReviewRoundCheckpointResult, type ReviewRoundCheckpointRefusal,
} from "@cairn/contract";
import { absentPathIdentity, reviewRoundTokenHome } from "@cairn/contract/config";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { reviewRoundDestination, reviewRoundDirectory } from "./review-round-destination.ts";
import { inspectReviewRoundReceipt, reviewRoundBasename } from "./review-round-writer.ts";

type CheckpointAnswer = ReviewRoundCheckpointRefusal | Omit<Exclude<ReviewRoundCheckpointResult, ReviewRoundCheckpointRefusal>, "nodeId">;
export type ReviewRoundCheckpointQuery = ((request: unknown, budgetMs: number, signal?: AbortSignal) => Promise<CheckpointAnswer>) & { supportsReceiptLookup?: true };

const execFileAsync = promisify(execFile);
const CHECKPOINT_GATE_BUDGET_MS = 20_000;
const GATE_KILL_GRACE_MS = 1_000;
const GATE_DIAGNOSTIC_LIMIT = 160;
const SAFE_GATE_DIAGNOSTICS = new Set([
  "Could not read review runs",
  "Invalid repository or PR",
  "Run from the review checkout on a branch",
]);

function matchingDestinationDigest(tokenDirectory: string, receiptPath: string, request: ReviewRoundCheckpointRequest, home: string): string | undefined {
  try {
    const destination = reviewRoundDestination(tokenDirectory);
    if (destination.kind === "resolved" && reviewRoundTokenHome(destination.directory, home) !== undefined
      && basename(receiptPath) === reviewRoundBasename(request.repository, request.pr)
      && absentPathIdentity(dirname(receiptPath)) === destination.directory) return destination.digest;
  } catch {
    return undefined;
  }
  return undefined;
}

function systemErrorCode(error: unknown): string | undefined {
  const code = reviewRoundObject(error)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/u.test(code) ? code : undefined;
}

async function runCheckpointGate(
  args: string[], home: string, environment: NodeJS.ProcessEnv, timeoutMs: number,
  timeoutDetail: string, clock: RelayClock, signal: AbortSignal | undefined,
): Promise<{ stdout: string } | ReviewRoundCheckpointRefusal> {
  let stdout: string;
  let stopped: string | undefined;
  try {
    const execution = execFileAsync(process.execPath, args, {
      cwd: home,
      env: environment,
      encoding: "utf8",
      maxBuffer: 16_384,
      windowsHide: true,
    });
    const child = execution.child;
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    let escalation: unknown;
    const stop = (detail: string) => {
      if (stopped !== undefined) return;
      stopped = detail;
      child.kill("SIGTERM");
      escalation = clock.setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, GATE_KILL_GRACE_MS);
    };
    const abort = () => stop("Checkpoint query cancelled");
    const timer = clock.setTimeout(() => stop(timeoutDetail), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      ({ stdout } = await execution);
    } finally {
      await closed;
      clock.clearTimeout(timer);
      if (escalation !== undefined) clock.clearTimeout(escalation);
      signal?.removeEventListener("abort", abort);
    }
  } catch (error) {
    if (stopped !== undefined) return { refused: "gate-failed", detail: stopped };
    const failure = reviewRoundObject(error);
    if (typeof failure?.code === "number") {
      const firstLine = typeof failure.stderr === "string" ? failure.stderr.split(/[\r\n]/u, 1)[0]?.trim() : undefined;
      const detail = `exit code ${failure.code}`;
      return { refused: "gate-failed", detail: firstLine && SAFE_GATE_DIAGNOSTICS.has(firstLine) ? `${detail}: ${firstLine.slice(0, GATE_DIAGNOSTIC_LIMIT)}` : detail };
    }
    const code = systemErrorCode(error);
    const childSignal = failure?.signal;
    const detail = code !== undefined ? `Could not run review round gate (${code})`
      : typeof childSignal === "string" ? `Review round gate ended with ${childSignal}` : "Could not run review round gate";
    return { refused: "gate-failed", detail };
  }
  if (stopped !== undefined) return { refused: "gate-failed", detail: stopped };
  return { stdout };
}

export function configuredReviewRoundCheckpoint(
  directory: string | undefined,
  environment: NodeJS.ProcessEnv,
  gatePath = join(environment.HOME || homedir(), ".claude", "hooks", "review-round-gate.mts"),
  clock: RelayClock = systemClock,
): ReviewRoundCheckpointQuery | undefined {
  if (process.platform === "win32") return undefined;
  const installedGate = resolve(gatePath);
  const query: ReviewRoundCheckpointQuery = async (payload, budgetMs, signal) => {
    const request = parseReviewRoundCheckpointRequest(payload);
    if (request === undefined) {
      return { refused: "invalid-request", detail: "Expected owner/repo and a positive PR number" };
    }
    const deadline = clock.now() + budgetMs;
    const home = environment.HOME || homedir();
    const tokenDirectory = directory ?? reviewRoundDirectory(environment, home);
    const scope = { repository: request.repository, pr: request.pr };
    if (request.receipt !== undefined) {
      const { round, checkpoint, destinationDigest } = request.receipt;
      const receiptState = inspectReviewRoundReceipt(tokenDirectory, home, request);
      return receiptState === undefined ? { refused: "runs-unreadable", detail: "Review receipt could not be verified" }
        : { round, checkpoint, destinationDigest, scope, receiptState };
    }
    try {
      if (!(await stat(installedGate)).isFile()) return { refused: "gate-missing", detail: "Review round gate is not installed" };
    } catch (error) {
      const code = systemErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return { refused: "gate-missing", detail: "Review round gate is not installed" };
      return { refused: "gate-failed", detail: code === undefined ? "Could not access review round gate" : `Could not access review round gate (${code})` };
    }
    if (signal?.aborted) return { refused: "gate-failed", detail: "Checkpoint query cancelled" };
    const timeoutMs = Math.min(CHECKPOINT_GATE_BUDGET_MS, Math.max(0, Math.floor(deadline - clock.now())));
    const timeoutDetail = `timed out after ${Math.min(CHECKPOINT_GATE_BUDGET_MS, budgetMs)} ms`;
    if (timeoutMs === 0) return { refused: "gate-failed", detail: timeoutDetail };
    const execution = await runCheckpointGate(
      [installedGate, "--checkpoint", request.repository, String(request.pr)],
      home, environment, timeoutMs, timeoutDetail, clock, signal,
    );
    if ("refused" in execution) return execution;
    const line = execution.stdout.replace(/\r?\n$/u, "");
    let result: Record<string, unknown> | undefined;
    try {
      result = /[\r\n]/u.test(line) ? undefined : reviewRoundObject(JSON.parse(line));
    } catch {
      return { refused: "gate-failed", detail: "unreadable output" };
    }
    const counters = result === undefined ? undefined : parseReviewRoundCheckpointCounters(result);
    const receiptPath = result?.receiptPath;
    if (counters === undefined || typeof receiptPath !== "string" || !isAbsolute(receiptPath)) {
      return { refused: "gate-failed", detail: "unreadable output" };
    }
    const destinationDigest = matchingDestinationDigest(tokenDirectory, receiptPath, request, home);
    if (destinationDigest === undefined) {
      return { refused: "not-review-member", detail: "Gate receipt destination does not match the review round writer" };
    }
    return { ...counters, destinationDigest, scope };
  };
  return Object.assign(query, { supportsReceiptLookup: true as const });
}
