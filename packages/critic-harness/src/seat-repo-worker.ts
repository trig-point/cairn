import { parentPort } from "node:worker_threads";
import { readPage, RepoReadFailure, runRepoTool } from "./seat-repo-tools.ts";

export interface RepoReadRequest {
  readonly id: number;
  readonly root: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly paged: boolean;
}

export type RepoReadReply = { readonly id: number } & ({ readonly text: string } | { readonly failure: string });

// The reader stops a call by ending this thread, so the signal the tools take never fires here.
const unstopped = new AbortController().signal;

parentPort?.on("message", ({ id, root, name, args, paged }: RepoReadRequest) => {
  let reply: RepoReadReply;
  try {
    reply = { id, text: paged ? readPage(root, args, unstopped) : runRepoTool(root, name, args, unstopped) };
  } catch (error) {
    if (!(error instanceof RepoReadFailure)) throw error;
    reply = { id, failure: error.message };
  }
  parentPort?.postMessage(reply);
});
