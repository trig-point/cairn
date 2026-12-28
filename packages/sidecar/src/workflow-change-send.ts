/** Sends one approved workflow change to GitHub with a right that lasts for this one press. */
import {
  GITHUB_WEB_ORIGIN, githubBranchRulesSchema, githubBranchSchema, githubCommitOnBranchSchema, githubMadeCommitSchema,
  githubInstallationRepositoriesSchema, githubRefusedCommitSchema, githubRefusedRightSchema, githubSendRepositorySchema, githubUserInstallationsSchema,
  githubUserRightSchema, githubUserSchema, workflowTitleLineProblem, type WorkflowChangeFile,
} from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import type { GitHubAppDependencies } from "./github-app.ts";
import { gitBlobId } from "./workflow-change-view.ts";

export const WORKFLOW_SEND_REQUEST_LIMIT_MS = 7000;
const COMMIT_LIMIT_MS = 20_000;
const PAGES = 10;
const COMMIT_MUTATION = `mutation SendWorkflowChange($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;

type App = Readonly<{ clientId: string; clientSecret: string }>;
type Code = Readonly<{ code: string; codeVerifier: string; callback: string; app: App }>;
export type WorkflowSendInput = Code & Readonly<{
  accountId: number; repository: string; repositoryNumber: number; branch: string; head: string;
  commitMessage: string; files: readonly WorkflowChangeFile[];
}>;
export type WorkflowSendResult = Readonly<{
  outcome: "sent" | "not-sent" | "unknown"; reason: string | null; commit: string | null; handedBack: boolean;
  /** A right of another account may be left, which the expected account can't take back. */
  otherAccount?: boolean | undefined;
}>;
type Outcome = Omit<WorkflowSendResult, "handedBack" | "otherAccount">;

const UNREADABLE = "GitHub could not be read.";
const NO_RIGHT = "GitHub gave no access.";
const UNKNOWN_RIGHT = "Not known whether GitHub gave access.";
const OTHER_ACCOUNT = "GitHub gave access for another account.";
const NOT_BACK = "Not known whether GitHub took the access back.";
const NOT_MADE = "GitHub didn't make the commit.";
const UNKNOWN = "Not known whether GitHub took the commit.";

const nativeDependencies: GitHubAppDependencies = {
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
  deadline: (milliseconds) => AbortSignal.timeout(milliseconds),
  diagnostics: (message) => process.stderr.write(`${message}\n`),
};

const unsent = (reason: string): Outcome => ({ outcome: "not-sent", reason, commit: null });
const unknown: Outcome = { outcome: "unknown", reason: UNKNOWN, commit: null };
const sent = (commit: string): Outcome => ({ outcome: "sent", reason: null, commit });

/** A refused read, already written with its status. */
class RefusedRead extends Error {}

/** The name only: a fetch or parse message can quote what it was given. */
function report(dependencies: GitHubAppDependencies, step: string, error: unknown): void {
  if (error instanceof RefusedRead) return;
  dependencies.diagnostics(`Workflow change ${step} failed: ${error instanceof Error ? error.name : "unknown"}`);
}

/** The status only: a body can quote what was sent. */
function reportRefusal(dependencies: GitHubAppDependencies, step: string, status: number): void {
  dependencies.diagnostics(`Workflow change ${step} refused: ${String(status)}`);
}

const headers = (authorization: string) => ({
  accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "cairn", authorization,
});

function call(dependencies: GitHubAppDependencies, url: URL, init: RequestInit, limit = WORKFLOW_SEND_REQUEST_LIMIT_MS): Promise<Response> {
  return dependencies.fetch(url, { ...init, redirect: "error", signal: dependencies.deadline(limit) });
}

async function read<T>(dependencies: GitHubAppDependencies, token: string, step: string, path: string, schema: { parse: (body: unknown) => T }): Promise<{ body: T; more: boolean }> {
  const response = await call(dependencies, new URL(path, GITHUB_API_ORIGIN), { headers: headers(`Bearer ${token}`) });
  if (!response.ok) {
    reportRefusal(dependencies, `${step} read`, response.status);
    throw new RefusedRead();
  }
  return { body: schema.parse(await response.json()), more: response.headers.get("link")?.includes('rel="next"') ?? false };
}

async function readPages<T, Item>(dependencies: GitHubAppDependencies, token: string, step: string, path: string, schema: { parse: (body: unknown) => T }, items: (body: T) => Item[]): Promise<Item[]> {
  const all: Item[] = [];
  for (let page = 1; page <= PAGES; page++) {
    const { body, more } = await read(dependencies, token, step, `${path}?per_page=100&page=${String(page)}`, schema);
    all.push(...items(body));
    if (!more) return all;
  }
  throw new Error("GitHub's list is too long");
}

type Right =
  | Readonly<{ kind: "given"; token: string; ends: boolean }>
  /** Refused: GitHub said so, so no right exists. Unclear: one may. */
  | Readonly<{ kind: "refused" | "unclear" }>;

async function exchange({ code, codeVerifier, callback, app }: Code, repositoryNumber: number | undefined, dependencies: GitHubAppDependencies): Promise<Right> {
  try {
    const response = await call(dependencies, new URL("/login/oauth/access_token", GITHUB_WEB_ORIGIN), {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "cairn" },
      body: JSON.stringify({
        client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: callback, code_verifier: codeVerifier,
        repository_id: repositoryNumber,
      }),
    });
    const body: unknown = await response.json();
    const right = githubUserRightSchema.safeParse(body);
    if (right.success) return { kind: "given", token: right.data.access_token, ends: right.data.expires_in !== undefined };
    reportRefusal(dependencies, "code exchange", response.status);
    // A server failure proves nothing, whatever its body says.
    return { kind: response.status < 500 && githubRefusedRightSchema.safeParse(body).success ? "refused" : "unclear" };
  } catch (error) {
    report(dependencies, "code exchange", error);
    return { kind: "unclear" };
  }
}

/** Deletes the grant with all its rights. True only when GitHub showed that it is gone. */
async function handBack(app: App, token: string, dependencies: GitHubAppDependencies): Promise<boolean> {
  const url = new URL(`/applications/${encodeURIComponent(app.clientId)}/grant`, GITHUB_API_ORIGIN);
  const authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
  let answerLost = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { status } = await call(dependencies, url, { method: "DELETE", headers: headers(authorization), body: JSON.stringify({ access_token: token }) });
      if (status === 204) return true;
      // Not found after a lost answer: the first deletion arrived.
      if (status === 404 && answerLost) return true;
      reportRefusal(dependencies, "handing back", status);
      if (status < 500) return false;
    } catch (error) {
      report(dependencies, "handing back", error);
      answerLost = true;
    }
  }
  return false;
}

/** Why the right must not be used, or undefined. GitHub drops `repository_id` silently, so the reach is read. */
async function accountProblem(accountId: number, token: string, dependencies: GitHubAppDependencies): Promise<string | undefined> {
  const user = await read(dependencies, token, "account", "/user", githubUserSchema);
  return user.body.id === accountId ? undefined : OTHER_ACCOUNT;
}

async function rightProblem({ accountId, repository, repositoryNumber }: WorkflowSendInput, token: string, dependencies: GitHubAppDependencies): Promise<string | undefined> {
  const other = await accountProblem(accountId, token, dependencies);
  if (other !== undefined) return other;
  const installations = await readPages(dependencies, token, "installations", "/user/installations", githubUserInstallationsSchema, (body) => body.installations);
  let found = false;
  for (const { id } of installations) {
    const repositories = await readPages(dependencies, token, "repositories", `/user/installations/${String(id)}/repositories`, githubInstallationRepositoriesSchema, (body) => body.repositories);
    for (const one of repositories) {
      if (one.id !== repositoryNumber || one.full_name.toLowerCase() !== repository) return "The access reaches another repository.";
      found = true;
    }
  }
  return found ? undefined : "The access doesn't reach this repository.";
}

const repositoryPath = (repository: string) => `/repos/${repository.split("/").map(encodeURIComponent).join("/")}`;

async function branchProblem({ repository, repositoryNumber, branch, head }: WorkflowSendInput, token: string, dependencies: GitHubAppDependencies): Promise<string | undefined> {
  const path = repositoryPath(repository);
  const name = encodeURIComponent(branch);
  const found = await read(dependencies, token, "repository", path, githubSendRepositorySchema);
  if (found.body.id !== repositoryNumber) return "This is no longer the approved repository.";
  if (found.body.default_branch === branch) return "Workflow changes can't go to the default branch.";
  const rules = await read(dependencies, token, "rules", `${path}/rules/branches/${name}`, githubBranchRulesSchema);
  if (rules.body.length > 0 || rules.more) return "The branch has a rule.";
  const current = await read(dependencies, token, "branch", `${path}/branches/${name}`, githubBranchSchema);
  if (current.body.protected) return "The branch is protected.";
  return current.body.commit.sha === head ? undefined : "The branch has moved.";
}

/** What the branch shows after a commit without an id. Unchanged proves nothing unless GitHub refused: it may still be at work. */
async function lookAtBranch({ repository, branch, head, files }: WorkflowSendInput, refused: boolean, token: string, dependencies: GitHubAppDependencies): Promise<Outcome> {
  try {
    const path = repositoryPath(repository);
    const tip = (await read(dependencies, token, "branch", `${path}/branches/${encodeURIComponent(branch)}`, githubBranchSchema)).body.commit.sha;
    if (tip === head) return refused ? unsent(NOT_MADE) : unknown;
    const { body: commit, more } = await read(dependencies, token, "commit", `${path}/commits/${tip}`, githubMadeCommitSchema);
    if (more || commit.parents.length !== 1 || commit.parents[0]!.sha !== head) return unknown;
    // GitHub can report a deletion and an addition of similar texts as one rename.
    const changed = new Map(commit.files.flatMap((file) => [
      [file.filename, file.status === "removed" ? null : file.sha ?? undefined] as const,
      ...(file.status === "renamed" && file.previous_filename !== undefined ? [[file.previous_filename, null] as const] : []),
    ]));
    const exact = changed.size === files.length && files.every((file) => {
      const id = changed.get(file.path);
      if (file.text === undefined) return id === null;
      return typeof id === "string" && id === gitBlobId(file.text, id.length === 40 ? "sha1" : "sha256");
    });
    return exact ? sent(tip) : unknown;
  } catch (error) {
    report(dependencies, "branch check", error);
    return unknown;
  }
}

/** Git shows the headline, an empty line, then the body. */
function commitMessage(message: string): { headline: string; body: string } {
  const gap = message.indexOf("\n\n");
  const headline = gap === -1 ? message : message.slice(0, gap);
  return { headline, body: gap === -1 ? "" : message.slice(gap + 2) };
}

async function commit(input: WorkflowSendInput, message: { headline: string; body: string }, token: string, dependencies: GitHubAppDependencies): Promise<Outcome> {
  const { repository, branch, head, files } = input;
  const fileChanges = {
    additions: files.flatMap(({ path, text }) => text === undefined ? [] : [{ path, contents: Buffer.from(text, "utf8").toString("base64") }]),
    deletions: files.flatMap(({ path, text }) => text === undefined ? [{ path }] : []),
  };
  let refused = false;
  try {
    const response = await call(dependencies, new URL("/graphql", GITHUB_API_ORIGIN), {
      method: "POST", headers: headers(`Bearer ${token}`),
      body: JSON.stringify({
        query: COMMIT_MUTATION,
        variables: { input: { branch: { repositoryNameWithOwner: repository, branchName: branch }, expectedHeadOid: head, message, fileChanges } },
      }),
    }, COMMIT_LIMIT_MS);
    if (!response.ok) reportRefusal(dependencies, "commit", response.status);
    refused = response.status >= 400 && response.status < 500 && response.status !== 408;
    const body: unknown = await response.json();
    const made = githubCommitOnBranchSchema.safeParse(body);
    if (made.success) return sent(made.data.data.createCommitOnBranch.commit.oid);
    if (response.ok) {
      reportRefusal(dependencies, "commit", response.status);
      refused = githubRefusedCommitSchema.safeParse(body).success;
    }
  } catch (error) {
    report(dependencies, "commit", error);
  }
  return lookAtBranch(input, refused, token, dependencies);
}

async function checkAndCommit(input: WorkflowSendInput, token: string, dependencies: GitHubAppDependencies): Promise<Outcome> {
  const message = commitMessage(input.commitMessage);
  const line = workflowTitleLineProblem(message.headline);
  if (line !== undefined) return unsent(line);
  try {
    const problem = await rightProblem(input, token, dependencies) ?? await branchProblem(input, token, dependencies);
    if (problem !== undefined) return unsent(problem);
  } catch (error) {
    report(dependencies, "check", error);
    return unsent(UNREADABLE);
  }
  return commit(input, message, token, dependencies);
}

/** One commit or none, and the right is handed back either way. Never throws. */
export async function sendWorkflowChange(input: WorkflowSendInput, dependencies: GitHubAppDependencies = nativeDependencies): Promise<WorkflowSendResult> {
  const right = await exchange(input, input.repositoryNumber, dependencies);
  if (right.kind !== "given") return { ...unsent(right.kind === "refused" ? NO_RIGHT : UNKNOWN_RIGHT), handedBack: right.kind === "refused" };
  let outcome = unknown;
  let handedBack = false;
  try {
    outcome = right.ends ? await checkAndCommit(input, right.token, dependencies) : unsent("The access would never end.");
  } finally {
    handedBack = await handBack(input.app, right.token, dependencies);
  }
  return { ...outcome, handedBack, ...(!handedBack && outcome.reason === OTHER_ACCOUNT ? { otherAccount: true } : {}) };
}

/** For a press whose handing back was never proven. Only the same account's right clears it; nothing is sent. */
export async function handBackWorkflowAccess(input: Code & Readonly<{ accountId: number }>, dependencies: GitHubAppDependencies = nativeDependencies): Promise<Pick<WorkflowSendResult, "handedBack" | "otherAccount"> & Readonly<{ reason: string | null }>> {
  const right = await exchange(input, undefined, dependencies);
  if (right.kind !== "given") return { handedBack: false, reason: right.kind === "refused" ? NO_RIGHT : UNKNOWN_RIGHT };
  let reason: string | null = UNREADABLE;
  let deleted = false;
  try {
    reason = await accountProblem(input.accountId, right.token, dependencies) ?? null;
  } catch (error) {
    report(dependencies, "account check", error);
  } finally {
    deleted = await handBack(input.app, right.token, dependencies);
  }
  const otherAccount = !deleted && reason === OTHER_ACCOUNT;
  if (!deleted) reason ??= NOT_BACK;
  return { handedBack: reason === null, reason, ...(otherAccount ? { otherAccount } : {}) };
}
