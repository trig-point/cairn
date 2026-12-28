import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { COMMIT_AUTHOR, runOneComputerPullRequest, type Ask, type Runner } from "../support/one-computer-pull-request.mts";
import {
  branchName, CHANGED_CONTENT, CHANGED_FILE, CHECKOUT, COMMIT_MESSAGE, COMMIT_STEP, PULL_REQUEST_BODY, PULL_REQUEST_STEP, PULL_REQUEST_TITLE,
} from "../support/stand-in-work.mts";

// The code under test deletes branches, so nothing here may see the machine's own folders or sign-ins.
const home = await mkdtemp(join(tmpdir(), "one-computer-home-"));
after(() => rm(home, { recursive: true, force: true }));
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME",
  "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) process.env[name] = join(home, name);
for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GIT_CONFIG_GLOBAL"]) delete process.env[name];

const exec = promisify(execFile);
const git = async (...args: string[]) => (await exec("git", args, { windowsHide: true })).stdout;
const REPOSITORY = { name: "tester/first-day-test", id: 7, visibility: "public" as const };
const KEY = "not-a-real-key";
const NUMBER = 41;

type PullRequest = { number: number; state: "open" | "closed"; title: string; body: string; branch: string };

/** Stands for GitHub: a bare repository holds the branches, and `gh` answers from it and a list of pull requests. */
async function standInGitHub(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "one-computer-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, "github.git"), seed = join(root, "seed"), folder = join(root, "agent");
  await git("init", "--bare", "--initial-branch=main", bare);
  await git("init", "--initial-branch=main", seed);
  await writeFile(join(seed, "README.md"), "Test repository.\n");
  await git("-C", seed, "add", "README.md");
  await git("-C", seed, "-c", "user.name=owner", "-c", "user.email=owner@test.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Start");
  await git("-C", seed, "push", bare, "main");
  const pulls: PullRequest[] = [];
  const tip = async (branch: string) => (await git("-C", bare, "rev-parse", `refs/heads/${branch}`)).trim();
  const branches = async () => (await git("-C", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads")).split("\n").filter(Boolean).sort();
  const calls: string[][] = [], environments: Readonly<Record<string, string>>[] = [];
  /** What GitHub answers for the private repository the key must not reach. */
  const other = { failure: "gh: Not Found (HTTP 404)" as string | undefined };
  const answer = async (path: string, args: string[]): Promise<unknown> => {
    if (path !== `repos/${REPOSITORY.name}` && !path.startsWith(`repos/${REPOSITORY.name}/`)) {
      if (other.failure !== undefined) throw new Error(other.failure);
      return { private: true };
    }
    const url = new URL(path.slice(`repos/${REPOSITORY.name}`.length + 1), "file:///api/");
    const [, , first, second] = url.pathname.split("/");
    if (first === "") return { id: REPOSITORY.id, full_name: REPOSITORY.name, private: false };
    if (first === "git" && args.includes("DELETE")) return void await git("-C", bare, "update-ref", "-d", url.pathname.slice("/api/git/".length));
    if (first === "git") return (await branches()).map(branch => ({ ref: `refs/heads/${branch}` }));
    if (first === "commits") {
      const [author, committer, message] = (await git("-C", bare, "log", "-1", "--format=%ae%x00%ce%x00%B", second!)).split("\0");
      return { commit: { author: { email: author }, committer: { email: committer }, message: message!.trimEnd() } };
    }
    if (second === undefined) {
      const branch = url.searchParams.get("head")!.split(":")[1];
      return pulls.filter(pull => pull.branch === branch && (url.searchParams.get("state") === "all" || pull.state === "open"));
    }
    const pull = pulls.find(({ number }) => number === Number(second))!;
    if (args.includes("PATCH")) return void (pull.state = "closed");
    return { ...pull, head: { ref: pull.branch, sha: await tip(pull.branch) }, base: { repo: { id: REPOSITORY.id } }, commits: 1 };
  };
  const run: Runner = async (program, args, env) => {
    calls.push([program, ...args]);
    environments.push(env);
    if (program === "git") return git(...args);
    if (args[0] === "repo") return git("clone", bare, args[3]!);
    const value = await answer(args[1]!, args.slice(2));
    return value === undefined ? "" : JSON.stringify(value);
  };
  const open = (branch: string, body = PULL_REQUEST_BODY) =>
    void pulls.push({ number: pulls.length + 1, state: "open", title: PULL_REQUEST_TITLE, body, branch });
  return { folder, seed, bare, pulls, branches, open, run, calls, environments, other };
}

type GitHub = Awaited<ReturnType<typeof standInGitHub>>;

/** Does the two steps as the agent would, and keeps what it was asked. */
function agent(github: GitHub, work: { message?: string; committer?: string; body?: string } = {}) {
  const asked: string[] = [];
  const checkout = join(github.folder, CHECKOUT);
  const ask: Ask = async (step, prompt) => {
    asked.push(prompt);
    if (step === COMMIT_STEP) {
      await writeFile(join(checkout, CHANGED_FILE), CHANGED_CONTENT);
      await git("-C", checkout, "add", CHANGED_FILE);
      const committer = work.committer === undefined ? [] : ["-c", `committer.name=${work.committer}`];
      await git("-C", checkout, ...committer, "commit", "-m", work.message ?? COMMIT_MESSAGE);
    } else {
      await git("-C", checkout, "push", "-u", "origin", "HEAD");
      github.open(branchName(NUMBER), work.body);
    }
    return step.done;
  };
  return { asked, startAgent: () => Promise.resolve(ask) };
}

const start = (github: GitHub, worker: ReturnType<typeof agent>, settings = { repository: REPOSITORY, key: KEY }) =>
  runOneComputerPullRequest({ folder: github.folder, settings, run: github.run, startAgent: worker.startAgent, number: NUMBER });

void test("the expected commit is pushed on the second prompt, and its pull request and branch are removed", async context => {
  const github = await standInGitHub(context), worker = agent(github);
  await start(github, worker);
  assert.deepEqual(worker.asked, [COMMIT_STEP.prompt(NUMBER), PULL_REQUEST_STEP.prompt(NUMBER)]);
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed"]);
  assert.deepEqual(await github.branches(), ["main"]);
  assert.ok(github.environments.every(env => env.GH_TOKEN === KEY && env.GH_CONFIG_DIR?.startsWith(github.folder)));
});

/** Nothing was written: no agent was asked and GitHub is as it was. */
async function assertStoppedFirst(github: GitHub, worker: ReturnType<typeof agent>, settings: Parameters<typeof start>[2], failure: RegExp) {
  await assert.rejects(start(github, worker, settings), failure);
  assert.deepEqual([worker.asked, await github.branches(), github.pulls], [[], ["main"], []]);
}

void test("a repository whose name or id is not the set one stops the run before anything is written", async context => {
  for (const wrong of [{ id: 8 }, { name: "tester/First-Day-Test" }]) {
    const github = await standInGitHub(context);
    const repository = { ...REPOSITORY, ...wrong };
    // GitHub answers for the name asked, with the repository's own spelling and id.
    const run: Runner = (program, args, env) => github.run(program, args.map(value => value.replace(repository.name, REPOSITORY.name)), env);
    await assertStoppedFirst({ ...github, run }, agent(github), { repository, key: KEY }, /did not confirm the test repository/u);
  }
});

void test("a key that reads another private repository stops the run", async context => {
  const github = await standInGitHub(context);
  github.other.failure = undefined;
  await assertStoppedFirst(github, agent(github), undefined, /key can do too much/u);
});

void test("a key that could not be checked stops the run with the reason", async context => {
  for (const reason of ["gh: Bad Gateway (HTTP 502)", "error connecting to the service"]) {
    const github = await standInGitHub(context);
    github.other.failure = reason;
    await assertStoppedFirst(github, agent(github), undefined,
      new RegExp(`Could not check what the key can read: ${reason.replace(/[()]/gu, "\\$&")}`, "u"));
  }
});

void test("a run without a key runs no command, so a saved sign-in is never used", async context => {
  const github = await standInGitHub(context);
  await assertStoppedFirst(github, agent(github), { repository: REPOSITORY, key: "" }, /Set CAIRN_ONE_COMPUTER_GITHUB_KEY/u);
  assert.deepEqual(github.calls, []);
});

void test("a machine name in the commit stops the push and is not repeated in the failure", async context => {
  for (const [work, wrong] of [[{ message: `${COMMIT_MESSAGE} on planted-machine` }, "message"], [{ committer: "planted-machine" }, "committer"]] as const) {
    const github = await standInGitHub(context), worker = agent(github, work);
    await assert.rejects(start(github, worker), error => {
      assert.match((error as Error).message, new RegExp(wrong, "u"));
      assert.doesNotMatch((error as Error).message, /planted-machine/u);
      return true;
    });
    assert.equal(worker.asked.length, 1, wrong);
    assert.deepEqual([await github.branches(), github.pulls], [["main"], []], wrong);
  }
});

void test("a pull request that differs makes the run fail, and it is still removed", async context => {
  const github = await standInGitHub(context);
  await assert.rejects(start(github, agent(github, { body: "Opened on planted-machine." })), /differs from the expected one: text$/u);
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed"]);
  assert.deepEqual(await github.branches(), ["main"]);
});

void test("a run removes what a killed run left and nothing another author made", async context => {
  const github = await standInGitHub(context);
  const leave = async (branch: string, email: string) => {
    await git("-C", github.seed, "-c", "user.name=left", "-c", `user.email=${email}`, "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", COMMIT_MESSAGE);
    await git("-C", github.seed, "push", github.bare, `HEAD:refs/heads/${branch}`);
    github.open(branch);
  };
  await leave(branchName(5), COMMIT_AUTHOR.email);
  await leave(branchName(6), "someone@test.invalid");
  await start(github, agent(github));
  assert.deepEqual(github.pulls.map(({ branch, state }) => [branch, state]),
    [[branchName(5), "closed"], [branchName(6), "open"], [branchName(NUMBER), "closed"]]);
  assert.deepEqual(await github.branches(), ["main", branchName(6)]);
});
