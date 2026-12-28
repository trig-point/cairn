import { randomUUID } from "node:crypto";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { installProgressClock, installWait, type ProgressContext } from "./install-progress.ts";
import { connectLanePlane } from "./lane-set-parent.ts";
import { messageOf, type LaneCommandRuntime } from "./lane-target.ts";

export const REPOSITORY_USAGE = [
  "  cairn repository renamed <old owner/name> <new owner/name>",
  "  cairn repository forget <old owner/name>",
  "  Run renamed right after renaming the repository on GitHub, before you change a configured name and before the old name is used again.",
  "  Whoever takes the old name later shares the history of reviews that are written by name.",
  "  forget takes out that one name; the others stay one history. Reviews keep the name they were written under, and a saved correction stays.",
].join("\n");

const REPLY_MILLISECONDS = 60_000;
const EXIT = { done: 0, usage: 2, unreachable: 4, refused: 5 };

export type RepositoryCommandRuntime = Readonly<{
  environment: NodeJS.ProcessEnv; signal?: AbortSignal | undefined; progress?: ProgressContext["progress"];
  print: (line: string) => void; warn: (line: string) => void; connect?: LaneCommandRuntime["connect"];
}>;

export async function runRepositoryCommand(args: readonly string[], runtime: RepositoryCommandRuntime): Promise<number> {
  const [action, first, second] = args;
  if (args.length === 1 && action === "--help") {
    runtime.print(REPOSITORY_USAGE);
    return EXIT.done;
  }
  const operation = action === "renamed" && args.length === 3 ? { action, from: first!, to: second! } as const
    : action === "forget" && args.length === 2 ? { action, name: first! } as const : undefined;
  if (operation === undefined) {
    runtime.warn(REPOSITORY_USAGE);
    return EXIT.usage;
  }
  const signal = AbortSignal.any([AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS + REPLY_MILLISECONDS),
    ...runtime.signal === undefined ? [] : [runtime.signal]]);
  const progress = { progress: runtime.progress, elapsed: true };
  const connect = runtime.connect ?? ((aborted, report) => connectLanePlane(runtime.environment, aborted, report));
  let sent = false;
  try {
    const { plane } = await installWait(progress, "connecting to the host", installProgressClock, () => connect(signal, runtime.warn));
    try {
      const requestId = `repository-${randomUUID()}`;
      const from = plane.history().length;
      plane.send({ type: "repository.rename.request", requestId, operation });
      sent = true;
      const reply = await installWait(progress, "waiting for the host", installProgressClock, () => plane.waitFor(
        (message) => (message.type === "error" || message.type === "repository.rename.result") && message.requestId === requestId ? message : undefined,
        signal, from));
      if (reply.type === "error") {
        const old = reply.code === "unknown-message-type" || reply.fieldPath === "type";
        runtime.warn(`cairn repository: ${old ? "update Cairn on the host" : reply.message}; nothing changed`);
        return EXIT.refused;
      }
      if (reply.outcome === "refused") {
        runtime.warn(`cairn repository: ${reply.reason}`);
        return EXIT.refused;
      }
      runtime.print(reply.reason);
      return EXIT.done;
    } finally { plane.close(); }
  } catch (error) {
    runtime.warn(`cairn repository: no answer from the host${sent ? ", so the change is not confirmed; run it again" : ""}: ${messageOf(error)}`);
    return EXIT.unreachable;
  }
}
