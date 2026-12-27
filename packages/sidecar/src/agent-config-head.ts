import { AGENT_CONFIG_REPOSITORY } from "@cairn/contract/config-values";
import type { AgentConfigHead } from "@cairn/contract/fleet";

import type { RepositoryMapSource } from "./architecture-maps.ts";

export const AGENT_CONFIG_HEAD_POLL_MS = 2 * 60_000;
/** Below the interval, so a read has ended before the next one is due. */
export const AGENT_CONFIG_HEAD_READ_MS = 30_000;

/**
 * Keeps the newest commit of agent-config's master. One failed read keeps the last answer; the second in
 * a row drops it, so no machine is judged against a commit that may have moved.
 */
export function startAgentConfigHeadPoll(options: Readonly<{
  source: Pick<RepositoryMapSource, "head"> | undefined;
  stopping: AbortSignal;
  onPoll: () => void;
  diagnostics: (message: unknown) => void;
}>): Readonly<{ head: () => AgentConfigHead | undefined }> {
  const { source, stopping } = options;
  let head: AgentConfigHead | undefined;
  let failures = 0;
  let reading = false;

  const poll = async (): Promise<void> => {
    if (source === undefined || reading || stopping.aborted) return;
    reading = true;
    const requestedAt = Date.now();
    const limit = new AbortController();
    const deadline = setTimeout(() => limit.abort(), AGENT_CONFIG_HEAD_READ_MS).unref();
    let failure: string | undefined;
    try {
      const read = await source.head(AGENT_CONFIG_REPOSITORY, AbortSignal.any([stopping, limit.signal]));
      if (read.kind === "commit") head = { commit: read.commit, requestedAt };
      else failure = read.reason;
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(deadline);
      reading = false;
    }
    if (stopping.aborted) return;
    failures = failure === undefined ? 0 : failures + 1;
    // Once per run of failures: it repeats every two minutes.
    if (failures === 1) options.diagnostics(`agent-config master could not be read: ${failure}`);
    if (failures >= 2) head = undefined;
    options.onPoll();
  };
  const run = (): void => { void poll().catch(options.diagnostics); };

  if (!stopping.aborted) {
    const timer = setInterval(run, AGENT_CONFIG_HEAD_POLL_MS).unref();
    stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
    run();
  }
  return { head: () => head };
}
