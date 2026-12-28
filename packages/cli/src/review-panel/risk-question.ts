import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { repositoryOf } from "./repository-of.ts";

export type RiskAsk = (question: { repo: string; commit: string; base: string }, signal: AbortSignal) => Promise<void>;

const ANSWER_MILLISECONDS = 10_000;

const askHost: RiskAsk = async (question, signal) => {
  const { connector } = await loadConfig();
  if (connector === undefined) throw new Error("Connector is not configured");
  const paths = { stateRoot: connector.paths.stateRoot, credentialPath: connector.uplink.credentialPath };
  const reply = await requestLocalReviewHistory(paths, { name: "review_risk_read", arguments: question }, signal);
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError === true) {
    throw new Error("The data host did not take the question");
  }
};

/**
 * Asks the data host how much review the panel's commit needs. Nothing about the panel depends on the answer.
 * Starts no process: a child whose end can't be proved would stop the whole panel.
 */
export async function askRiskQuestion(checkout: { head: string; remote: string; base: string; originUrl: string },
  ended: AbortSignal, ask: RiskAsk = askHost): Promise<void> {
  try {
    // The panel has read only origin's address.
    if (checkout.remote !== "origin") throw new Error(`base remote ${checkout.remote} is not origin`);
    const repo = await repositoryOf(() => Promise.resolve(checkout.originUrl), checkout.remote);
    await ask({ repo, commit: checkout.head, base: checkout.base }, AbortSignal.any([ended, AbortSignal.timeout(ANSWER_MILLISECONDS)]));
  } catch (error) {
    if (ended.aborted) return;
    process.stderr.write(`Review panel: risk question not asked (${error instanceof Error ? error.message : "unknown error"})\n`);
  }
}
