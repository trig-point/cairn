/** What the operator needs to see of a handed-in workflow change, read from GitHub by the host. */
import { createHash } from "node:crypto";
import type { WorkflowChangeView, WorkflowText } from "@cairn/contract/workflow-change-view";
import { createRepositoryLookUp, readRepository, type Fields, type LookUpOptions, type Read, type Refused } from "./github-lookup.ts";
import { record } from "./tracked-work-github.ts";
import { WORKFLOW_CHANGE_FOLDER, type StoredWorkflowChange } from "@cairn/contract";

const WORKFLOWS = WORKFLOW_CHANGE_FOLDER.slice(0, -1);
const GITHUB = WORKFLOWS.slice(0, WORKFLOWS.indexOf("/"));
const ACTIONS = `${GITHUB}/actions`;
const FILE_MODES: ReadonlySet<number> = new Set([0o100644, 0o100755]);

// A tree query does not recurse; a folder below this depth is compared by its id.
const QUERY = `query WorkflowChangeView($owner: String!, $name: String!, $branch: String!,
    $headGithub: String!, $mainGithub: String!, $headWorkflows: String!, $headActions: String!, $mainWorkflows: String!, $mainActions: String!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner databaseId defaultBranchRef { name target { oid } } ref(qualifiedName: $branch) { target { oid } }
    headGithub: object(expression: $headGithub) { ...Top }
    mainGithub: object(expression: $mainGithub) { ...Top }
    headWorkflows: object(expression: $headWorkflows) { ...Workflows }
    headActions: object(expression: $headActions) { ...Actions }
    mainWorkflows: object(expression: $mainWorkflows) { ...Workflows }
    mainActions: object(expression: $mainActions) { ...Actions }
  }
}
fragment Top on Tree { entries { name type } }
fragment Workflows on Tree { entries { name type mode oid object { ... on Blob { text isBinary isTruncated } } } }
fragment Actions on Tree { entries { name type mode oid object { ... on Tree {
  entries { name type mode oid object { ... on Tree { entries { name type mode oid } } } } } } } }`;

type Entry = Readonly<{ oid: string; mode: number; folder: boolean; blob: Fields | undefined }>;
/** Undefined when the folder could not be read; empty when GitHub has no such folder. */
type Folder = ReadonlyMap<string, Entry> | undefined;
type Side = Readonly<{ workflows: Folder; actions: Folder }>;
type Facts = Readonly<{
  repositoryNumber: number;
  defaultBranch: Readonly<{ name: string; commit: string }>;
  branchCommit: string | undefined;
  head: Side;
  main: Side;
}>;

function readEntries(tree: unknown, path: string, into: Map<string, Entry>): boolean {
  const entries = record(tree)?.entries;
  if (!Array.isArray(entries)) return false;
  return entries.every((raw) => {
    const entry = record(raw);
    if (typeof entry?.name !== "string" || typeof entry.oid !== "string" || typeof entry.mode !== "number") return false;
    const object = record(entry.object);
    const child = `${path}/${entry.name}`;
    const folder = entry.type === "tree";
    if (folder && object?.entries !== undefined) return readEntries(object, child, into);
    into.set(child, { oid: entry.oid, mode: entry.mode, folder, blob: entry.type === "blob" ? object : undefined });
    return true;
  });
}

/** A symlink, a submodule or another casing would make a folder GitHub can't find look absent. */
function folderHidden(github: unknown, name: string): boolean {
  if (github === null) return false;
  const entries = record(github)?.entries;
  if (!Array.isArray(entries)) return true;
  return entries.some((raw) => {
    const entry = record(raw);
    if (typeof entry?.name !== "string") return true;
    return entry.name.toLowerCase() === name && (entry.name !== name || entry.type !== "tree");
  });
}

function readFolder(github: unknown, tree: unknown, path: string): Folder {
  if (folderHidden(github, path.slice(GITHUB.length + 1))) return undefined;
  if (tree === null) return new Map();
  const into = new Map<string, Entry>();
  return readEntries(tree, path, into) ? into : undefined;
}

function interpret(entry: unknown, errors: readonly Fields[], repository: string): Read<Facts> {
  const fail = (reason: string): Read<Facts> => ({ kind: "failed", reason });
  const read = readRepository(entry, errors, repository);
  if (read.kind !== "found") return read;
  if (errors.length > 0) return fail("read-error");
  const { found } = read;
  const main = record(found.defaultBranchRef);
  const commit = record(main?.target)?.oid;
  if (typeof found.databaseId !== "number" || typeof main?.name !== "string" || typeof commit !== "string") return fail("malformed-response");
  const branchCommit = found.ref === null ? undefined : record(record(found.ref)?.target)?.oid;
  if (found.ref !== null && typeof branchCommit !== "string") return fail("malformed-response");
  const side = (github: unknown, workflows: unknown, actions: unknown): Side =>
    ({ workflows: readFolder(github, workflows, WORKFLOWS), actions: readFolder(github, actions, ACTIONS) });
  return { kind: "read", facts: {
    repositoryNumber: found.databaseId,
    defaultBranch: { name: main.name, commit },
    branchCommit: branchCommit as string | undefined,
    // Without the branch, its empty folders would look like missing files.
    head: branchCommit === undefined ? { workflows: undefined, actions: undefined } : side(found.headGithub, found.headWorkflows, found.headActions),
    main: side(found.mainGithub, found.mainWorkflows, found.mainActions),
  } };
}

export const gitBlobId = (text: string, algorithm: "sha1" | "sha256"): string => {
  const bytes = Buffer.from(text, "utf8");
  return createHash(algorithm).update(`blob ${String(bytes.length)}\0`).update(bytes).digest("hex");
};

/** The text only when git's blob id over its bytes is the one GitHub names. */
function provenText(entry: Entry): WorkflowText {
  const { blob, oid } = entry;
  if (typeof blob?.text !== "string" || blob.isTruncated !== false || blob.isBinary !== false) return { kind: "unreadable" };
  return gitBlobId(blob.text, "sha1") === oid ? { kind: "text", text: blob.text } : { kind: "unreadable" };
}

function textAt(folder: Folder, path: string): WorkflowText {
  if (folder === undefined) return { kind: "unreadable" };
  const entry = folder.get(path);
  if (entry !== undefined) return provenText(entry);
  // Anything listed above the path hides what is below it.
  const hidden = [...folder.keys()].some((listed) => path.startsWith(`${listed}/`));
  return { kind: hidden ? "unreadable" : "absent" };
}

type OtherFile = WorkflowChangeView["otherFiles"][number];
type Compared = Readonly<{ file: OtherFile; headId: string | null; defaultId: string | null }>;

function differing(head: Folder, main: Folder, handedIn: ReadonlySet<string>, withTexts: boolean): Compared[] {
  if (head === undefined || main === undefined) return [];
  return [...new Set([...head.keys(), ...main.keys()])].flatMap((path) => {
    const here = head.get(path);
    const there = main.get(path);
    if (handedIn.has(path) || (here?.oid === there?.oid && here?.mode === there?.mode)) return [];
    const folder = (here?.folder ?? false) || (there?.folder ?? false);
    const change = here === undefined ? "deleted" : there === undefined ? "added" : "changed";
    // A file with the name of a folder on the other side still shows; the folder's side reads as unreadable.
    const texts = withTexts && (here?.folder === false || there?.folder === false) ? { texts: { head: textAt(head, path), default: textAt(main, path) } } : {};
    return [{
      file: { path, change, folder, headMode: here?.mode ?? null, defaultMode: there?.mode ?? null, ...texts },
      headId: here?.oid ?? null, defaultId: there?.oid ?? null,
    }];
  });
}

const byPath = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

const workflowCommitMessage = ({ title, reason, ticket }: Pick<StoredWorkflowChange, "title" | "reason" | "ticket">): string =>
  [title, reason, ticket === undefined || ticket === "" ? undefined : `Ticket: ${ticket}`]
    .filter((part) => part !== undefined && part !== "").join("\n\n");

type DigestFacts = Readonly<{
  id: string; version: number; repositoryNumber: number; branch: string; head: string; commitMessage: string;
  files: readonly Readonly<{ path: string; change: string; text?: string | undefined }>[];
  otherFiles: readonly Compared[];
}>;

/** @public For the press too. The default branch's commit stays out, or every merge would void the digest. */
export function workflowChangeDigest(facts: DigestFacts): string {
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  return sha256(JSON.stringify({
    format: 1,
    id: facts.id, version: facts.version, repositoryNumber: facts.repositoryNumber, branch: facts.branch, head: facts.head,
    files: [...facts.files].sort((left, right) => byPath(left.path, right.path))
      .map(({ path, change, text }) => [path, change, text === undefined ? null : sha256(text)]),
    commitMessage: facts.commitMessage,
    otherFiles: [...facts.otherFiles].sort((left, right) => byPath(left.file.path, right.file.path))
      .map(({ file, headId, defaultId }) => [file.path, headId, file.headMode, defaultId, file.defaultMode]),
  }));
}

const REFUSALS: Readonly<Record<Refused["reason"], string>> = {
  "not-connected": "The repository is not connected to this host.",
  "no-access": "The repository owner's GitHub key has no access to it.",
  quota: "GitHub's request limit is used up. Try again later.",
  "not-found": "GitHub did not find the repository.",
  failed: "GitHub could not be read.",
  unavailable: "GitHub can't be read from this host right now.",
};

/** Why the bytes at the branch head can't be replaced, or undefined. */
function modeProblem(path: string, entry: Entry | undefined): string | undefined {
  if (entry === undefined || FILE_MODES.has(entry.mode)) return undefined;
  if (entry.mode === 0o120000) return `${path} is a symlink on the branch.`;
  if (entry.mode === 0o160000) return `${path} is a submodule on the branch.`;
  return `${path} is not a plain file on the branch.`;
}

/** What GitHub did not give, as sentences. */
function unreadParts(read: Facts, files: readonly Readonly<{ path: string; head: WorkflowText; default: WorkflowText }>[], others: readonly Compared[]): string[] {
  const unlisted = ({ workflows, actions }: Side, where: string) =>
    ([[WORKFLOWS, workflows], [ACTIONS, actions]] as const).flatMap(([path, folder]) => folder === undefined ? [`${path} could not be read ${where}.`] : []);
  const onMain = unlisted(read.main, "on the default branch");
  // A deleted branch is already named, and all its files are unreadable.
  if (read.branchCommit === undefined) return onMain;
  const texts = [...files, ...others.flatMap(({ file }) => file.texts === undefined ? [] : [{ path: file.path, ...file.texts }])];
  return [...unlisted(read.head, "on the branch"), ...onMain, ...texts
    .filter((file) => file.head.kind === "unreadable" || file.default.kind === "unreadable")
    .map(({ path }) => `${path} could not be read.`)];
}

/** The view of one change, or why there is none. `facts` is a sentence when GitHub gave nothing to compare. */
function buildView(change: StoredWorkflowChange, facts: Facts | string): WorkflowChangeView | string {
  const read = typeof facts === "string" ? undefined : facts;
  if (read?.defaultBranch.name === change.branch) return "Workflow changes can't go to the default branch.";
  const missing: string[] = [];
  if (typeof facts === "string") missing.push(facts);
  else if (facts.branchCommit === undefined) missing.push("The branch is gone.");
  else if (facts.branchCommit !== change.head) missing.push("The branch has moved.");

  const files = [...change.files].sort((left, right) => byPath(left.path, right.path)).map(({ path, change: kind, text }) => {
    const entry = read?.head.workflows?.get(path);
    const problem = modeProblem(path, entry);
    if (problem !== undefined) missing.push(problem);
    return {
      path, change: kind, headMode: entry?.mode ?? null, newText: text ?? null,
      head: textAt(read?.head.workflows, path), default: textAt(read?.main.workflows, path),
    };
  });
  const handedIn = new Set(files.map(({ path }) => path));
  const others = read === undefined ? [] : [
    ...differing(read.head.workflows, read.main.workflows, handedIn, true),
    ...differing(read.head.actions, read.main.actions, handedIn, false),
  ].sort((left, right) => byPath(left.file.path, right.file.path));

  if (read !== undefined) missing.push(...unreadParts(read, files, others));

  const { id, version, repository, branch, head, title, ticket, reason, ownerName, updatedAt } = change;
  const commitMessage = workflowCommitMessage(change);
  const complete = read !== undefined && missing.length === 0;
  return {
    id, version, repository, branch, head, title, ticket, reason, handedInBy: ownerName, handedInAt: updatedAt,
    repositoryNumber: read?.repositoryNumber ?? null, defaultBranch: read?.defaultBranch ?? null,
    commitMessage, files, otherFiles: others.map(({ file }) => file), complete, missing,
    digest: !complete ? null : workflowChangeDigest({
      id, version, repositoryNumber: read.repositoryNumber, branch, head, commitMessage, files: change.files, otherFiles: others,
    }),
  };
}

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export type LookUpWorkflowChange = (change: StoredWorkflowChange) =>
  Promise<() => Readonly<{ outcome: "view"; view: WorkflowChangeView }> | Readonly<{ outcome: "refused"; reason: string }>>;

export function createWorkflowChangeLookUp(options: Omit<LookUpOptions, "allows">): LookUpWorkflowChange {
  const lookUp = createRepositoryLookUp<Readonly<{ repository: string; branch: string; head: string }>, Facts, Readonly<{ outcome: "read"; facts: Facts }>>({
    ...options,
    // A change outlives its agent, so no live agent has to be in the repository. Only the operator asks.
    allows: () => true,
  }, {
    noun: "workflow folders",
    query: QUERY,
    // A kept answer would give a changed branch the old digest.
    keptMilliseconds: 0,
    // The branch side is read at the handed-in commit, so a push during the read can't mix two trees.
    variables: ({ branch, head }) => ({
      branch: `refs/heads/${branch}`,
      headGithub: `${head}:${GITHUB}`, headWorkflows: `${head}:${WORKFLOWS}`, headActions: `${head}:${ACTIONS}`,
      mainGithub: `HEAD:${GITHUB}`, mainWorkflows: `HEAD:${WORKFLOWS}`, mainActions: `HEAD:${ACTIONS}`,
    }),
    id: (repository, { branch, head }) => `${repository}@${branch}@${head}`,
    interpret: (entry, errors, repository) => interpret(entry, errors, repository),
    reply: (facts) => ({ outcome: "read", facts }),
  });
  return async (change) => {
    const settle = await lookUp(change);
    return () => {
      const answer = settle();
      const view = buildView(change, answer.outcome === "read" ? answer.facts : REFUSALS[answer.reason]);
      return typeof view === "string" ? { outcome: "refused", reason: view } : { outcome: "view", view };
    };
  };
}
