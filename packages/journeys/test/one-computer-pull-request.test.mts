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
const REPOSITORY = { name: "trig-point/first-day-test", id: 7 };
const KEY = "not-a-real-key";
const NUMBER = 41;

type PullRequest = {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string;
  branch: string;
  author: string;
  edits: { editor: string; diff: string }[];
};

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
  const graphqlResponse = (args: string[]): unknown => {
    const numberArg = args.find(arg => arg.startsWith("number="));
    const pull = pulls.find(({ number }) => number === Number(numberArg!.slice("number=".length)))!;
    const oldest = pull.edits.at(-1);
    return {
      data: {
        repository: {
          pullRequest: {
            author: { login: pull.author },
            body: pull.body,
            userContentEdits: {
              totalCount: pull.edits.length,
              nodes: oldest === undefined ? [] : [{ editor: { login: oldest.editor }, diff: oldest.diff }],
            },
          },
        },
      },
    };
  };
  const run: Runner = async (program, args, env) => {
    calls.push([program, ...args]);
    environments.push(env);
    if (program === "git") return git(...args);
    if (args[0] === "repo") return git("clone", bare, args[3]!);
    if (args[1] === "graphql") return JSON.stringify(graphqlResponse(args.slice(2)));
    const value = await answer(args[1]!, args.slice(2));
    return value === undefined ? "" : JSON.stringify(value);
  };
  const open = (branch: string, body = PULL_REQUEST_BODY) =>
    void pulls.push({ number: pulls.length + 1, state: "open", title: PULL_REQUEST_TITLE, body, branch, author: "mhaslinsky", edits: [] });
  return { folder, seed, bare, pulls, branches, open, run, calls, environments, other };
}

type GitHub = Awaited<ReturnType<typeof standInGitHub>>;

/** Does the two steps as the agent would, and keeps what it was asked. */
function agent(github: GitHub, work: { message?: string; committer?: string; email?: string; body?: string; answer?: "failed"; pulls?: number } = {}) {
  const asked: string[] = [];
  const checkout = join(github.folder, CHECKOUT);
  const ask: Ask = async (step, prompt) => {
    asked.push(prompt);
    if (step === COMMIT_STEP) {
      await writeFile(join(checkout, CHANGED_FILE), CHANGED_CONTENT);
      await git("-C", checkout, "add", CHANGED_FILE);
      const committer = work.committer === undefined ? [] : ["-c", `committer.name=${work.committer}`];
      if (work.email !== undefined) await git("-C", checkout, "config", "user.email", work.email);
      await git("-C", checkout, ...committer, "commit", "-m", work.message ?? COMMIT_MESSAGE);
    } else {
      await git("-C", checkout, "push", "-u", "origin", "HEAD");
      for (let count = 0; count < (work.pulls ?? 1); count++) github.open(branchName(NUMBER), work.body);
    }
    return work.answer === "failed" ? step.failed : step.done;
  };
  return { asked, startAgent: () => Promise.resolve(ask) };
}

const start = (github: GitHub, worker: ReturnType<typeof agent>, settings: { id: number; key: string } | undefined = { id: REPOSITORY.id, key: KEY }) =>
  runOneComputerPullRequest({ folder: github.folder, ...(settings && { settings }), run: github.run, startAgent: worker.startAgent, number: NUMBER });

void test("the expected commit is pushed on the second prompt, and its pull request and branch are removed", async context => {
  const github = await standInGitHub(context), worker = agent(github), seen: string[][] = [];
  await runOneComputerPullRequest({ folder: github.folder, settings: { id: REPOSITORY.id, key: KEY }, run: github.run, startAgent: worker.startAgent, number: NUMBER,
    opened: () => seen.push(github.pulls.map(({ state }) => state)) });
  // Told once, while the pull request is still open.
  assert.deepEqual(seen, [["open"]]);
  assert.deepEqual(worker.asked, [COMMIT_STEP.prompt(NUMBER), PULL_REQUEST_STEP.prompt(NUMBER)]);
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed"]);
  assert.deepEqual(await github.branches(), ["main"]);
  assert.ok(github.environments.every(env => env.GH_TOKEN === KEY && env.GH_CONFIG_DIR?.startsWith(github.folder)));
});

void test("once the day's commands have ended, the pull request and branch are still removed by the cleanup's", async context => {
  const github = await standInGitHub(context), worker = agent(github);
  let ended = false;
  const run: typeof github.run = (program, args, env) => ended ? Promise.reject(new Error("the day is over")) : github.run(program, args, env);
  await assert.rejects(runOneComputerPullRequest({ folder: github.folder, settings: { id: REPOSITORY.id, key: KEY }, run, cleanup: github.run,
    startAgent: worker.startAgent, number: NUMBER, opened: () => { ended = true; throw new Error("the day is over"); } }), { message: "the day is over" });
  assert.deepEqual([github.pulls.map(({ state }) => state), await github.branches()], [["closed"], ["main"]]);
});

/** Nothing was written: no agent was asked and GitHub is as it was. */
async function assertStoppedFirst(github: GitHub, worker: ReturnType<typeof agent>, settings: Parameters<typeof start>[2], failure: RegExp) {
  await assert.rejects(start(github, worker, settings), failure);
  assert.deepEqual([worker.asked, await github.branches(), github.pulls], [[], ["main"], []]);
}

void test("a repository whose name or id is not the expected one stops the run before anything is written", async context => {
  for (const wrong of [{ id: 8 }, { full_name: "trig-point/First-Day-Test" }]) {
    const github = await standInGitHub(context);
    const run: Runner = async (program, args, env) => args[1] === `repos/${REPOSITORY.name}`
      ? JSON.stringify({ id: REPOSITORY.id, full_name: REPOSITORY.name, private: false, ...wrong })
      : github.run(program, args, env);
    await assertStoppedFirst({ ...github, run }, agent(github), undefined, /did not confirm the test repository/u);
  }
});

void test("a key that is not the test repository's stops the run with one line that does not repeat it", async context => {
  const github = await standInGitHub(context);
  const run: Runner = () => Promise.reject(new Error("gh: Bad credentials (HTTP 401)"));
  await assertStoppedFirst({ ...github, run }, agent(github), undefined,
    /^Error: CAIRN_ONE_COMPUTER_GITHUB_KEY could not read trig-point\/first-day-test$/u);
});

void test("without given settings the run reads the id and the key from its environment", async context => {
  const github = await standInGitHub(context);
  context.after(() => { delete process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID; delete process.env.CAIRN_ONE_COMPUTER_GITHUB_KEY; });
  const run = () => runOneComputerPullRequest({ folder: github.folder, run: github.run, startAgent: agent(github).startAgent, number: NUMBER });
  await assert.rejects(run(), /Set CAIRN_ONE_COMPUTER_REPOSITORY_ID/u);
  process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID = String(REPOSITORY.id);
  await assert.rejects(run(), /Set CAIRN_ONE_COMPUTER_GITHUB_KEY/u);
  assert.deepEqual(github.calls, []);
  process.env.CAIRN_ONE_COMPUTER_GITHUB_KEY = KEY;
  await run();
  assert.ok(github.environments.every(env => env.GH_TOKEN === KEY));
});

void test("a step the agent answers as failed stops the run there", async context => {
  const github = await standInGitHub(context), worker = agent(github, { answer: "failed" });
  await assert.rejects(start(github, worker), /^Error: Step 1 failed\.$/u);
  assert.equal(worker.asked.length, 1);
  assert.deepEqual([await github.branches(), github.pulls], [["main"], []]);
});

void test("two pull requests for the run's branch make it fail, and both are closed", async context => {
  const github = await standInGitHub(context);
  await assert.rejects(start(github, agent(github, { pulls: 2 })), /Expected one pull request for the run's branch, found 2/u);
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed", "closed"]);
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
  await assertStoppedFirst(github, agent(github), { id: REPOSITORY.id, key: "" }, /Set CAIRN_ONE_COMPUTER_GITHUB_KEY/u);
  assert.deepEqual(github.calls, []);
});

void test("a machine name in the commit stops the push and is not repeated in the failure", async context => {
  for (const [work, wrong] of [[{ message: `${COMMIT_MESSAGE} on planted-machine` }, "message"], [{ committer: "planted-machine" }, "committer"],
    // One character from the neutral address, where an unescaped dot would let it through.
    [{ email: "one-computer@testXinvalid" }, "author"]] as const) {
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

void test("an app adding text after the pull request opens leaves the original description check passing", async context => {
  const github = await standInGitHub(context);
  const run: Runner = async (program, args, env) => {
    const out = await github.run(program, args, env);
    if (program === "gh" && args[0] === "api" && args[1]?.startsWith(`repos/${REPOSITORY.name}/pulls?state=all`)) {
      const pull = github.pulls[0]!;
      pull.edits = [{ editor: "mhaslinsky", diff: PULL_REQUEST_BODY }];
      pull.body = `${PULL_REQUEST_BODY}\n\n<!-- app footer -->`;
    }
    return out;
  };
  await start({ ...github, run }, agent(github));
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed"]);
  assert.deepEqual(await github.branches(), ["main"]);
});

void test("the agent's own text differing still fails with text when an app also added text", async context => {
  const github = await standInGitHub(context);
  const badBody = "Opened on planted-machine.";
  const run: Runner = async (program, args, env) => {
    const out = await github.run(program, args, env);
    if (program === "gh" && args[0] === "api" && args[1]?.startsWith(`repos/${REPOSITORY.name}/pulls?state=all`)) {
      const pull = github.pulls[0]!;
      pull.edits = [{ editor: "mhaslinsky", diff: badBody }];
      pull.body = `${badBody}\n\n<!-- app footer -->`;
    }
    return out;
  };
  await assert.rejects(start({ ...github, run }, agent(github, { body: badBody })), error => {
    assert.match((error as Error).message, /differs from the expected one: text$/u);
    assert.doesNotMatch((error as Error).message, /planted-machine/u);
    return true;
  });
  assert.deepEqual(github.pulls.map(({ state }) => state), ["closed"]);
});

void test("an oldest description edit by another editor or a missing GraphQL answer fails", async context => {
  const otherEditor = await standInGitHub(context);
  const runOtherEditor: Runner = async (program, args, env) => {
    const out = await otherEditor.run(program, args, env);
    if (program === "gh" && args[0] === "api" && args[1]?.startsWith(`repos/${REPOSITORY.name}/pulls?state=all`)) {
      const pull = otherEditor.pulls[0]!;
      pull.edits = [{ editor: "some-app[bot]", diff: PULL_REQUEST_BODY }];
      pull.body = `${PULL_REQUEST_BODY}\n\n<!-- app footer -->`;
    }
    return out;
  };
  await assert.rejects(
    start({ ...otherEditor, run: runOtherEditor }, agent(otherEditor)),
    /oldest description edit was not made by its author/u,
  );
  assert.deepEqual(otherEditor.pulls.map(({ state }) => state), ["closed"]);

  const missing = await standInGitHub(context);
  for (const [name, raw] of [["empty answer", "   "], ["missing pullRequest", JSON.stringify({ data: { repository: {} } })]] as const) {
    missing.pulls.length = 0;
    await rm(join(missing.folder, CHECKOUT), { recursive: true, force: true });
    const runMissing: Runner = (program, args, env) =>
      program === "gh" && args[1] === "graphql" ? Promise.resolve(raw) : missing.run(program, args, env);
    await assert.rejects(
      start({ ...missing, run: runMissing }, agent(missing)),
      /did not return the pull request's original text/u,
      name,
    );
    assert.deepEqual(missing.pulls.map(({ state }) => state), ["closed"], name);
  }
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
