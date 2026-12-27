import { normalizeRepositoryKey } from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import { REPOSITORY_SOURCES, type TrackedWorkStore } from "./tracked-work-store.ts";

/** Offered for the repository list, from the operator's own choices: tracked projects, and the live crews he ticked. */
export function knownCrewRepositories(ticked: readonly string[], feed: Pick<FeedConsumer, "getRoster">,
  tracked: Pick<TrackedWorkStore, "repositoryReads"> | undefined, onError: (error: Error) => void): string[] {
  const named = new Set(ticked);
  const inputs: string[] = [];
  try {
    inputs.push(...feed.getRoster({ completedOnly: true }).flatMap(({ message }) =>
      named.has(message.agentName ?? message.restoredName ?? "") && message.githubRepo !== undefined ? [message.githubRepo] : []));
    for (const source of REPOSITORY_SOURCES) inputs.push(...tracked?.repositoryReads(source).map(read => read.repository) ?? []);
  } catch (error: unknown) {
    // A partial list is never offered as the whole.
    onError(new Error("The known repositories could not be read", { cause: error }));
    return [];
  }
  return [...new Set(inputs.flatMap(input => normalizeRepositoryKey(input) ?? []))].sort();
}
