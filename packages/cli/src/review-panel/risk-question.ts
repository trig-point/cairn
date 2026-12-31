import { setTimeout as delay } from "node:timers/promises";
import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { riskReadReply, type RiskReadReply } from "@cairn/contract/review-history-tools";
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

/**
 * Asks the data host how much review the panel's commit needs. Nothing about the panel depends on the answer.
 * Takes what the panel has read: a Git child whose end can't be proved would stop the whole panel.
 */
export async function askRiskQuestion(checkout: { head: string; remote: string; base: string; baseCommit: string; originUrl: string },
  ended: AbortSignal, ask: RiskAsk = askHost): Promise<void> {
  try {
    // The panel has read only origin's address.
    if (checkout.remote !== "origin") throw new Error(`base remote ${checkout.remote} is not origin`);
    const repo = await repositoryOf(() => Promise.resolve(checkout.originUrl), checkout.remote);
    await ask({ repo, commit: checkout.head, base: checkout.base, baseCommit: checkout.baseCommit }, AbortSignal.any([ended, AbortSignal.timeout(ANSWER_MILLISECONDS)]));
  } catch (error) {
    if (ended.aborted) return;
    process.stderr.write(`Review panel: risk question not asked (${error instanceof Error ? error.message : "unknown error"})\n`);
  }
}

/** The host's answer for `--panel auto`. The first ask only starts the calculation, so it asks again until the time is up. */
export async function readRiskAnswer(question: RiskQuestion, ended: AbortSignal, ask: RiskAsk = askHost,
  limit: AbortSignal = AbortSignal.timeout(ANSWER_MILLISECONDS),
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void> = (milliseconds, signal) => delay(milliseconds, undefined, { signal })): Promise<RiskReadReply> {
  const signal = AbortSignal.any([ended, limit]);
  const began = performance.now();
  const progress = setInterval(() => process.stderr.write(
    `Asking how much review the commit needs, ${Math.floor((performance.now() - began) / 1_000)}s elapsed\n`), 2_000).unref();
  try {
    for (;;) {
      const answer = riskReadReply.safeParse(await ask(question, signal));
      if (!answer.success) throw new Error("the host's answer is not known here");
      // With the switch off no level matters, so nobody waits for it.
      if (answer.data.state !== "calculating" || !answer.data.picksPanel) return answer.data;
      await wait(ASK_AGAIN_MILLISECONDS, signal);
    }
  } catch (error) {
    if (limit.aborted && !ended.aborted) throw new Error("the host gave no answer in time", { cause: error });
    throw error;
  } finally { clearInterval(progress); }
}
