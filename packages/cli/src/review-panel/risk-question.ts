import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { githubOwnerRepositoryKey } from "../backup/git.ts";

type Git = (...args: string[]) => Promise<string>;
type Ask = (question: { repo: string; commit: string; base: string }, signal: AbortSignal) => Promise<void>;

const ANSWER_MILLISECONDS = 10_000;

const askHost: Ask = async (question, signal) => {
  const { connector } = await loadConfig();
  if (connector === undefined) throw new Error("Connector is not configured");
  const paths = { stateRoot: connector.paths.stateRoot, credentialPath: connector.uplink.credentialPath };
  const reply = await requestLocalReviewHistory(paths, { name: "review_risk_read", arguments: question }, signal);
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError === true) {
    throw new Error("The data host did not take the question");
  }
};

/** Asks the data host how much review the panel's commit needs. Nothing about the panel depends on the answer. */
export async function askRiskQuestion(git: Git, checkout: { head: string; remote: string; base: string },
  signal: AbortSignal, ask: Ask = askHost): Promise<void> {
  try {
    const repo = githubOwnerRepositoryKey((await git("remote", "get-url", checkout.remote)).trim());
    if (repo === undefined) return;
    // GitHub doesn't know a commit that no remote branch holds; the recorded round asks with the real one.
    if ((await git("for-each-ref", "--count=1", "--contains", checkout.head, "refs/remotes")).trim() === "") return;
    await ask({ repo, commit: checkout.head, base: checkout.base }, AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MILLISECONDS)]));
  } catch (error) {
    process.stderr.write(`Review panel: risk question not asked (${error instanceof Error ? error.message : "unknown error"})\n`);
  }
}
