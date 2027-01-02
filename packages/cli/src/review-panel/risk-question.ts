import { setTimeout as delay } from "node:timers/promises";
import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { riskReadReply, type AskedRisk, type RiskReadReply } from "@cairn/contract/review-history-tools";
import { withWindowsScriptSignal } from "@cairn/host-service";
import { repositoryOf } from "./repository-of.ts";

type RiskQuestion = Readonly<{ repo: string; commit: string; base: string; baseCommit: string; pr?: number; mergeBase?: string }>;
/** Gives the host's answer as sent; the caller checks it. */
export type RiskAsk = (question: RiskQuestion, signal: AbortSignal) => Promise<unknown>;

const ANSWER_MILLISECONDS = 10_000;
const ASK_AGAIN_MILLISECONDS = 500;

// Reading the credential starts PowerShell on Windows, which would outlive the command without the signal.
const askHost: RiskAsk = (question, signal) => withWindowsScriptSignal(signal, async () => {
  const { connector } = await loadConfig();
  if (connector === undefined) throw new Error("Connector is not configured");
  const paths = { stateRoot: connector.paths.stateRoot, credentialPath: connector.uplink.credentialPath };
  const reply = await requestLocalReviewHistory(paths, { name: "review_risk_read", arguments: question }, signal);
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError === true) {
    throw new Error("The data host did not take the question");
  }
  const body = reply.result.result.content[0]?.text;
  return typeof body === "string" ? JSON.parse(body) as unknown : undefined;
});

/** Converts a risk service reply into the pre-round answer stored with the run. */
export function askedRiskFromReply(answer: RiskReadReply, commit: string, askedAt: string,
  scope?: Readonly<{ pr?: number | undefined; mergeBase?: string | undefined }>): AskedRisk {
  if (scope?.pr !== undefined && answer.state !== "calculating" && answer.pr !== scope.pr) {
    return { state: "no-answer", cause: "the risk level was read for another pull request", commit, askedAt };
  }
  if (answer.fromHead) return { state: "no-answer", cause: "the risk level was read at another commit", commit, askedAt };
  if (scope?.mergeBase !== undefined && answer.mergeBase !== scope.mergeBase) {
    return { state: "no-answer", cause: "the risk level was read against another merge base", commit, askedAt };
  }
  if (answer.state === "answered" && answer.level !== undefined && answer.reasons !== undefined &&
    answer.scoreVersion !== undefined && answer.rulesVersion !== undefined) {
    return {
      state: "answered", level: answer.level, reasons: [...answer.reasons],
      commit: answer.commit ?? commit, answeredAt: answer.answeredAt ?? askedAt,
      scoreVersion: answer.scoreVersion, rulesVersion: answer.rulesVersion,
    };
  }
  if (answer.state === "could-not-decide") {
    return {
      state: "could-not-decide", reasons: [...answer.reasons ?? []],
      commit: answer.commit ?? commit, answeredAt: answer.answeredAt ?? askedAt,
      ...(answer.scoreVersion !== undefined && { scoreVersion: answer.scoreVersion }),
      ...(answer.rulesVersion !== undefined && { rulesVersion: answer.rulesVersion }),
    };
  }
  return { state: "no-answer", cause: "the host gave no answer in time", commit, askedAt };
}

/**
 * Asks the data host how much review the panel's commit needs before reviewers start, within the existing limit.
 * Never stops the panel on failure; records a no-answer with its cause instead.
 */
export async function askRiskQuestion(
  checkout: { head: string; remote: string; base: string; baseCommit: string; originUrl: string; pr?: number; mergeBase?: string },
  ended: AbortSignal,
  ask: RiskAsk = askHost,
  limit: AbortSignal = AbortSignal.timeout(ANSWER_MILLISECONDS),
): Promise<AskedRisk> {
  const askedAt = new Date().toISOString();
  try {
    // The panel has read only origin's address.
    if (checkout.remote !== "origin") throw new Error(`base remote ${checkout.remote} is not origin`);
    const repo = await repositoryOf(() => Promise.resolve(checkout.originUrl), checkout.remote);
    const scope = checkout.pr !== undefined && checkout.mergeBase !== undefined ? { pr: checkout.pr, mergeBase: checkout.mergeBase } : undefined;
    const reply = await readRiskAnswer({ repo, commit: checkout.head, base: checkout.base, baseCommit: checkout.baseCommit, ...scope }, ended, ask, limit);
    return askedRiskFromReply(reply, checkout.head, askedAt, scope);
  } catch (error) {
    const cause = error instanceof Error ? error.message : "unknown error";
    if (!ended.aborted && !limit.aborted && cause !== "the host's answer is not known here") {
      process.stderr.write(`Review panel: risk question not asked (${cause})\n`);
    }
    return { state: "no-answer", cause, commit: checkout.head, askedAt };
  }
}

/** The host's answer before a round starts. The first ask only starts the calculation, so it asks again until the time is up. */
export async function readRiskAnswer(question: RiskQuestion, ended: AbortSignal, ask: RiskAsk = askHost,
  limit: AbortSignal = AbortSignal.timeout(ANSWER_MILLISECONDS),
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void> = (milliseconds, signal) => delay(milliseconds, undefined, { signal })): Promise<RiskReadReply> {
  const signal = AbortSignal.any([ended, limit]);
  const began = performance.now();
  const progress = setInterval(() => process.stderr.write(
    `Asking how much review the commit needs, ${Math.floor((performance.now() - began) / 1_000)}s elapsed\n`), 2_000).unref();
  try {
    for (;;) {
      signal.throwIfAborted();
      const answer = riskReadReply.safeParse(await ask(question, signal));
      if (!answer.success) throw new Error("the host's answer is not known here");
      if (answer.data.state !== "calculating") return answer.data;
      await wait(ASK_AGAIN_MILLISECONDS, signal);
    }
  } catch (error) {
    if (limit.aborted && !ended.aborted) throw new Error("the host gave no answer in time", { cause: error });
    throw error;
  } finally { clearInterval(progress); }
}
