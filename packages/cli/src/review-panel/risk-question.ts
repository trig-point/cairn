import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { withWindowsScriptSignal } from "@cairn/host-service";
import { repositoryOf } from "./repository-of.ts";

export type RiskAsk = (question: { repo: string; commit: string; base: string; baseCommit: string }, signal: AbortSignal) => Promise<void>;

const ANSWER_MILLISECONDS = 10_000;

// Reading the credential starts PowerShell on Windows, which would outlive the command without the signal.
const askHost: RiskAsk = (question, signal) => withWindowsScriptSignal(signal, async () => {
  const { connector } = await loadConfig();
  if (connector === undefined) throw new Error("Connector is not configured");
  const paths = { stateRoot: connector.paths.stateRoot, credentialPath: connector.uplink.credentialPath };
  const reply = await requestLocalReviewHistory(paths, { name: "review_risk_read", arguments: question }, signal);
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError === true) {
    throw new Error("The data host did not take the question");
  }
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
