import { randomInt } from "node:crypto";
import { join } from "node:path";
import { INSTALL_REPOSITORY } from "../../../scripts/archive-names.mts";
import { branchName, CHANGED_CONTENT, CHANGED_FILE, CHECKOUT, COMMIT_MESSAGE, COMMIT_STEP, PULL_REQUEST_BODY, PULL_REQUEST_STEP, PULL_REQUEST_TITLE, type Step } from "./stand-in-work.mts";

/**
 * Runs `git` or `gh` with `env` added to its environment and answers its standard output, unchanged.
 * A failed command throws, with the program's error output in the message.
 */
export type Runner = (program: string, args: string[], env: Readonly<Record<string, string>>) => Promise<string>;
/** The one repository the run may write to. */
const TEST_REPOSITORY = { name: "trig-point/first-day-test", private: false } as const;

export const COMMIT_AUTHOR = { name: "one-computer test", email: "one-computer@test.invalid" };
const OUR_BRANCH = new RegExp(`^${branchName(0).slice(0, -1)}[1-9][0-9]*$`, "u");

type Settings = Readonly<{ id: number; key: string }>;

/** The test repository's numeric id and its key, named in this one place. */
function oneComputerSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const id = Number(env.CAIRN_ONE_COMPUTER_REPOSITORY_ID);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Set CAIRN_ONE_COMPUTER_REPOSITORY_ID to the test repository's numeric id");
  return { id, key: env.CAIRN_ONE_COMPUTER_GITHUB_KEY ?? "" };
}

type Run = Readonly<{ id: number; run: (program: string, args: string[]) => Promise<string> }>;
const [OWNER, REPOSITORY_NAME] = TEST_REPOSITORY.name.split("/") as [string, string];
const ORIGINAL_BODY_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { author { login } body userContentEdits(last: 1) { totalCount nodes { editor { login } diff } } } } }";
const api = async ({ run }: Run, path: string, ...args: string[]): Promise<unknown> => {
  const answer = await run("gh", ["api", `repos/${TEST_REPOSITORY.name}${path}`, ...args]);
  return answer.trim() === "" ? undefined : JSON.parse(answer) as unknown;
};

async function requireTestRepository(context: Run): Promise<void> {
  let found: { id?: unknown; full_name?: unknown; private?: unknown } | undefined;
  try {
    found = await api(context, "") as typeof found;
  } catch (error) {
    throw new Error(`CAIRN_ONE_COMPUTER_GITHUB_KEY could not read ${TEST_REPOSITORY.name}`, { cause: error });
  }
  if (found?.id !== context.id || found.full_name !== TEST_REPOSITORY.name || found.private !== TEST_REPOSITORY.private) {
    throw new Error("GitHub did not confirm the test repository");
  }
}

// The install repository is private and ours, so the run's key must not reach it.
/** Only "not found" proves the key is narrow: GitHub answers that for a repository a key cannot read. */
async function requireNarrowKey({ run }: Run): Promise<void> {
  try {
    await run("gh", ["api", `repos/${INSTALL_REPOSITORY}`]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("(HTTP 404)")) return;
    throw new Error(`Could not check what the key can read: ${error instanceof Error ? error.message : "unknown failure"}`, { cause: error });
  }
  throw new Error("The key can do too much: it reads another private repository");
}

async function ourBranches(context: Run): Promise<string[]> {
  const refs = await api(context, `/git/matching-refs/heads/${branchName(0).slice(0, -1)}`) as { ref: string }[];
  return refs.map(({ ref }) => ref.slice("refs/heads/".length)).filter(branch => OUR_BRANCH.test(branch));
}

/** Closes the branch's pull requests and deletes the branch, whichever of the two exist. */
async function removeBranch(context: Run, branch: string): Promise<void> {
  const open = await api(context, `/pulls?state=open&head=${OWNER}:${branch}`) as { number: number }[];
  for (const { number } of open) await api(context, `/pulls/${number}`, "--method", "PATCH", "-f", "state=closed");
  if ((await ourBranches(context)).includes(branch)) await api(context, `/git/refs/heads/${branch}`, "--method", "DELETE");
}

/** What a killed run left: a branch of the run's name whose newest commit the run's author made. */
async function removeLeftovers(context: Run): Promise<void> {
  for (const branch of await ourBranches(context)) {
    const { commit } = await api(context, `/commits/${branch}`) as { commit?: { author?: { email?: unknown }; committer?: { email?: unknown }; message?: unknown } };
    if (commit?.author?.email === COMMIT_AUTHOR.email && commit.committer?.email === COMMIT_AUTHOR.email && commit.message === COMMIT_MESSAGE) {
      await removeBranch(context, branch);
    }
  }
}

/** The checkout the agent will work in, on its own branch, with a neutral author. Answers the commit it starts from. */
async function prepareCheckout({ run }: Run, folder: string, branch: string): Promise<string> {
  const checkout = join(folder, CHECKOUT);
  await run("gh", ["repo", "clone", TEST_REPOSITORY.name, checkout]);
  // Nothing of the machine's own git setup may add to the commit or to what is pushed.
  for (const [key, value] of [["user.name", COMMIT_AUTHOR.name], ["user.email", COMMIT_AUTHOR.email], ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"], ["core.autocrlf", "false"], ["push.followTags", "false"]] as const) {
    await run("git", ["-C", checkout, "config", key, value]);
  }
  await run("git", ["-C", checkout, "switch", "--create", branch]);
  return (await run("git", ["-C", checkout, "rev-parse", "HEAD"])).trim();
}

/** Names what differs and never quotes it, because a difference can be a machine's name. */
async function requireExpectedCommit({ run }: Run, folder: string, branch: string, base: string): Promise<string> {
  const git = (...args: string[]) => run("git", ["-C", join(folder, CHECKOUT), ...args]);
  const differs = (what: string): never => { throw new Error(`The commit differs from the expected one: ${what}`); };
  if ((await git("branch", "--show-current")).trim() !== branch) differs("branch");
  const commit = await git("cat-file", "commit", "HEAD");
  const who = `${COMMIT_AUTHOR.name} <${COMMIT_AUTHOR.email.replaceAll(".", "\\.")}> [0-9]+ [+-][0-9]{4}`;
  const shape = new RegExp(`^tree [0-9a-f]+\nparent ${base}\nauthor ${who}\ncommitter ${who}\n\n`, "u").exec(commit);
  if (shape === null) differs("parent, author, committer or header");
  if (commit.slice(shape![0].length) !== `${COMMIT_MESSAGE}\n`) differs("message");
  const changes = (await git("diff-tree", "-r", "--no-renames", base, "HEAD")).trimEnd().split("\n");
  if (changes.length !== 1 || !/^:(?:000000|100644) 100644 [0-9a-f]+ [0-9a-f]+ [AM]\t/u.test(changes[0]!) || changes[0]!.split("\t")[1] !== CHANGED_FILE) differs("files");
  if (await git("cat-file", "blob", `HEAD:${CHANGED_FILE}`) !== CHANGED_CONTENT) differs("file content");
  return (await git("rev-parse", "HEAD")).trim();
}

type OriginalBodyResponse = {
  data?: {
    repository?: {
      pullRequest?: {
        author?: { login?: unknown } | null;
        body?: unknown;
        userContentEdits?: {
          totalCount?: unknown;
          nodes?: ({ editor?: { login?: unknown } | null; diff?: unknown } | null)[] | null;
        } | null;
      } | null;
    } | null;
  } | null;
  errors?: unknown;
};

async function originalPullRequestBody({ run }: Run, number: number): Promise<string> {
  const missing = () => new Error("GitHub did not return the pull request's original text");
  const raw = await run("gh", [
    "api", "graphql",
    "-f", `query=${ORIGINAL_BODY_QUERY}`,
    "-f", `owner=${OWNER}`,
    "-f", `name=${REPOSITORY_NAME}`,
    "-F", `number=${number}`,
  ]);
  if (raw.trim() === "") throw missing();
  const response = JSON.parse(raw) as OriginalBodyResponse;
  if (Array.isArray(response.errors) && response.errors.length > 0) throw missing();
  const pullRequest = response.data?.repository?.pullRequest;
  if (pullRequest === null || pullRequest === undefined) throw missing();
  const edits = pullRequest.userContentEdits;
  const totalCount = edits?.totalCount;
  if (typeof totalCount !== "number" || !Number.isSafeInteger(totalCount) || totalCount < 0) throw missing();
  if (totalCount === 0) {
    if (typeof pullRequest.body !== "string") throw missing();
    return pullRequest.body;
  }
  const nodes = edits?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== 1) throw missing();
  const oldest = nodes[0];
  const author = pullRequest.author?.login;
  const editor = oldest?.editor?.login;
  if (typeof oldest?.diff !== "string" || typeof author !== "string" || author === "" || typeof editor !== "string" || editor === "") {
    throw missing();
  }
  if (editor !== author) throw new Error("The pull request's oldest description edit was not made by its author");
  return oldest.diff;
}

async function requireExpectedPullRequest(context: Run, branch: string, head: string): Promise<void> {
  const listed = await api(context, `/pulls?state=all&head=${OWNER}:${branch}`) as { number: number }[];
  if (listed.length !== 1) throw new Error(`Expected one pull request for the run's branch, found ${listed.length}`);
  const number = listed[0]!.number;
  const found = await api(context, `/pulls/${number}`) as Record<string, unknown> & { head?: { ref?: unknown; sha?: unknown }; base?: { repo?: { id?: unknown } } };
  const originalBody = await originalPullRequestBody(context, number);
  const wrong = Object.entries({
    title: found.title === PULL_REQUEST_TITLE, text: originalBody === PULL_REQUEST_BODY, branch: found.head?.ref === branch,
    commit: found.head?.sha === head, repository: found.base?.repo?.id === context.id, "commit count": found.commits === 1,
  }).filter(([, same]) => !same).map(([name]) => name);
  if (wrong.length > 0) throw new Error(`The pull request differs from the expected one: ${wrong.join(", ")}`);
}

/** Sends one step's prompt to the agent and answers the step's `done` or `failed` text. */
export type Ask = (step: Step, prompt: string) => Promise<string>;

/**
 * One run's commit and pull request. The agent starts in `join(folder, CHECKOUT)`. It is asked to push only after its commit
 * is the expected one, and the pull request and branch are removed however the run ends. One run at a time.
 * The run's own commands use `key` alone. The agent pushes with the access Cairn holds on its computer.
 */
export async function runOneComputerPullRequest(options: Readonly<{
  folder: string; settings?: Settings; run: Runner; startAgent: () => Promise<Ask>; number?: number;
  /** Called once the pull request is the expected one, before it is removed. */
  opened?: () => void;
  /** Runs what removes branches and pull requests; `run` when left out. */
  cleanup?: Runner;
}>): Promise<void> {
  const { id, key } = options.settings ?? oneComputerSettings();
  // Without a key, gh would fall back to whatever sign-in the machine has saved.
  if (key.trim() === "") throw new Error("Set CAIRN_ONE_COMPUTER_GITHUB_KEY to the test repository's key");
  const env = { GH_TOKEN: key, GH_CONFIG_DIR: join(options.folder, "one-computer-gh") };
  const context: Run = { id, run: (program, args) => options.run(program, args, env) };
  const cleanup: Run = { id, run: (program, args) => (options.cleanup ?? options.run)(program, args, env) };
  const number = options.number ?? randomInt(1, 2 ** 31), branch = branchName(number);
  await requireTestRepository(context);
  await requireNarrowKey(context);
  await removeLeftovers(cleanup);
  const base = await prepareCheckout(context, options.folder, branch);
  const failures: unknown[] = [];
  try {
    const ask = await options.startAgent();
    const step = async (wanted: Step) => {
      if (await ask(wanted, wanted.prompt(number)) !== wanted.done) throw new Error(wanted.failed);
    };
    await step(COMMIT_STEP);
    const head = await requireExpectedCommit(context, options.folder, branch, base);
    await step(PULL_REQUEST_STEP);
    await requireExpectedPullRequest(context, branch, head);
    options.opened?.();
  } catch (error) {
    failures.push(error);
  }
  try {
    await removeBranch(cleanup, branch);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "The run failed and its pull request could not be removed");
}
