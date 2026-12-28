import { z } from "zod";

import { normalizeRepositoryKey } from "./repository-key.ts";

export const WORKFLOW_CHANGE_FOLDER = ".github/workflows/";
export const WORKFLOW_CHANGE_MAX_FILES = 20;
export const WORKFLOW_CHANGE_MAX_TEXT_BYTES = 256 * 1024;
export const WORKFLOW_CHANGE_MAX_TITLE_CHARS = 200;
export const WORKFLOW_CHANGE_MAX_REASON_CHARS = 500;
const MAX_NAME_CHARS = 255;

export type WorkflowChangeFile = Readonly<{ path: string; change: "added" | "changed" | "deleted"; text?: string | undefined }>;
export type WorkflowChange = Readonly<{
  repository: string; branch: string; head: string; title: string;
  ticket?: string | undefined; reason?: string | undefined; files: readonly WorkflowChangeFile[];
}>;

/** A change as the host keeps it. */
export type StoredWorkflowChange = WorkflowChange & Readonly<{
  id: string; version: number; state: "open" | "withdrawn" | "sent"; updatedAt: string; ownerName?: string | undefined;
}>;

/** The refusal for one path, or undefined. The command and the host say the same words. */
export function workflowPathProblem(path: string): string | undefined {
  if (path.includes("\\")) return `${path}: a path cannot hold a backslash`;
  const parts = path.split("/");
  if (parts.includes("..")) return `${path}: a path cannot hold ".."`;
  if (parts.includes("") || parts.includes(".")) return `${path}: a path cannot hold an empty part`;
  if (!path.startsWith(WORKFLOW_CHANGE_FOLDER)) return `${path}: only files under ${WORKFLOW_CHANGE_FOLDER} can be handed in`;
  return undefined;
}

/** Git takes a commit's headline apart from its body, so the host and the press refuse alike. */
export const workflowTitleLineProblem = (title: string): string | undefined => /[\r\n]/u.test(title) ? "The title must be one line" : undefined;

function titleProblem(title: string): string | undefined {
  if (title === "" || title.length > WORKFLOW_CHANGE_MAX_TITLE_CHARS) return `Give a title of at most ${WORKFLOW_CHANGE_MAX_TITLE_CHARS} characters`;
  return workflowTitleLineProblem(title);
}

/** Why a change cannot be taken, or undefined. */
export function workflowChangeProblem(change: WorkflowChange): string | undefined {
  const { repository, branch, head, title, ticket, reason, files } = change;
  if (normalizeRepositoryKey(repository) !== repository) return "The repository must be a GitHub owner/name in lower case";
  if (branch === "" || branch.length > MAX_NAME_CHARS) return "Give the branch's full name";
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) return "The head must be a full commit id";
  const titleRefusal = titleProblem(title);
  if (titleRefusal !== undefined) return titleRefusal;
  if ((ticket?.length ?? 0) > MAX_NAME_CHARS) return "The ticket key is too long";
  if ((reason?.length ?? 0) > WORKFLOW_CHANGE_MAX_REASON_CHARS) return `The reason can have at most ${WORKFLOW_CHANGE_MAX_REASON_CHARS} characters`;
  if (files.length === 0) return "No workflow file differs";
  if (files.length > WORKFLOW_CHANGE_MAX_FILES) return `At most ${WORKFLOW_CHANGE_MAX_FILES} files can be handed in at once`;
  const seen = new Set<string>();
  let bytes = 0;
  for (const { path, change: kind, text } of files) {
    const problem = workflowPathProblem(path);
    if (problem !== undefined) return problem;
    if (seen.has(path)) return `${path}: the same path is given twice`;
    seen.add(path);
    if ((kind === "deleted") !== (text === undefined)) return `${path}: only a file that is not deleted has text`;
    if (text === undefined) continue;
    // A lone surrogate is the one thing a decoded string can hold that UTF-8 cannot.
    if (/\p{Surrogate}/u.test(text)) return `${path}: the text is not UTF-8`;
    bytes += new TextEncoder().encode(text).length;
  }
  return bytes > WORKFLOW_CHANGE_MAX_TEXT_BYTES ? `The files can hold at most ${WORKFLOW_CHANGE_MAX_TEXT_BYTES / 1024} KiB of text together` : undefined;
}

/** What the MCP tool takes: the same words as the command, with the checkout's folder in place of the current one. */
export const workflowChangeToolInputSchema = z.object({
  action: z.enum(["send", "list", "withdraw"]),
  checkout: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  ticket: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  id: z.uuid().optional(),
});
export type WorkflowChangeToolInput = z.infer<typeof workflowChangeToolInputSchema>;
