import { Worker } from "node:worker_threads";
import { RepoReadFailure } from "./seat-repo-tools.ts";
import type { RepoReadReply, RepoReadRequest } from "./seat-repo-worker.ts";

export type OpenRepoWorker = () => Worker;

function openRepoWorker(): Worker {
  return new Worker(new URL(import.meta.url.endsWith(".ts") ? "./seat-repo-worker.ts" : "./seat-repo-worker.js", import.meta.url));
}

interface Thread {
  readonly worker: Worker;
  readonly pending: Map<number, (reply?: RepoReadReply) => void>;
}

/** Runs one seat's search and file tools on a thread of its own, so the process keeps answering meanwhile. */
export function createRepoReader(signal: AbortSignal, openWorker: OpenRepoWorker = openRepoWorker) {
  let current: Thread | undefined;
  let calls = 0;

  function drop(thread: Thread): void {
    if (current === thread) current = undefined;
    for (const settle of thread.pending.values()) settle();
    thread.pending.clear();
  }

  function start(): Thread {
    const thread: Thread = { worker: openWorker(), pending: new Map() };
    thread.worker.on("message", (reply: RepoReadReply) => {
      thread.pending.get(reply.id)?.(reply);
      thread.pending.delete(reply.id);
      if (thread.pending.size === 0) thread.worker.unref();
    });
    thread.worker.on("error", error => { process.emitWarning(`Review read thread failed: ${error.message}`); });
    thread.worker.on("exit", () => drop(thread));
    return thread;
  }

  async function close(): Promise<void> {
    signal.removeEventListener("abort", stop);
    const thread = current;
    if (!thread) return;
    drop(thread);
    await thread.worker.terminate();
  }

  function stop(): void {
    close().catch((error: unknown) => { process.emitWarning(`Could not stop the review read thread: ${String(error)}`); });
  }

  function run(root: string, name: string, args: Record<string, unknown>, paged: boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      // A stopped or dead thread answers the same way a failed read does.
      function settle(reply?: RepoReadReply): void {
        if (reply && "text" in reply) resolve(reply.text);
        else if (paged) reject(new RepoReadFailure(reply?.failure ?? `${name} failed`));
        else resolve(`ERROR: ${name} failed`);
      }
      if (signal.aborted) { settle(); return; }
      if (!current) {
        current = start();
        signal.addEventListener("abort", stop, { once: true });
      }
      const request: RepoReadRequest = { id: ++calls, root, name, args, paged };
      current.pending.set(request.id, settle);
      current.worker.ref();
      current.worker.postMessage(request);
    });
  }

  return { run, close };
}
