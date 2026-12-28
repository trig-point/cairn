import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { handBackWorkflowAccess, sendWorkflowChange, type WorkflowSendInput } from "../src/workflow-change-send.ts";

const HEAD = "a".repeat(40);
const MADE = "b".repeat(40);
const PATH = ".github/workflows/ci.yml";
const GONE = ".github/workflows/old.yml";
const TEXT = "name: ci\r\non: push # é";
const SECRETS = ["planted-code", "planted-verifier", "planted-client-secret", "ghu_planted-right", "ghr_planted-renewal"];
const [CODE, VERIFIER, CLIENT_SECRET, RIGHT, RENEWAL] = SECRETS as [string, string, string, string, string];
const blob = (text: string) => createHash("sha1").update(`blob ${String(Buffer.byteLength(text))}\0${text}`).digest("hex");

const input: WorkflowSendInput = {
  code: CODE, codeVerifier: VERIFIER, callback: "https://cairn.example/callback", app: { clientId: "Iv1.client", clientSecret: CLIENT_SECRET },
  accountId: 4242, repository: "trig-point/tare", repositoryNumber: 9, branch: "agent/ci", head: HEAD,
  commitMessage: "Run CI\n\nBecause.\n\nTicket: CAI-1",
  files: [{ path: PATH, change: "changed", text: TEXT }, { path: GONE, change: "deleted" }],
};

type Call = { method: string; path: string; body: string; signal: AbortSignal };
/** An answer, or an error for a request whose answer is lost. */
type Answer = Response | Error;
type Plays = Record<string, Answer | (Answer | undefined)[]>;
const json = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, ...(headers === undefined ? {} : { headers }) });
const empty = (status: number) => new Response(null, { status });

const TOKEN = "POST /login/oauth/access_token";
const REPOSITORIES = "GET /user/installations/1/repositories";
const RULES = "GET /repos/trig-point/tare/rules/branches/agent%2Fci";
const BRANCH = "GET /repos/trig-point/tare/branches/agent%2Fci";
const COMMIT = "POST /graphql";
const MADE_COMMIT = `GET /repos/trig-point/tare/commits/${MADE}`;
const DELETE = "DELETE /applications/Iv1.client/grant";

const right = (extra: object = {}) => json({ access_token: RIGHT, expires_in: 28800, refresh_token: RENEWAL, ...extra });
const repository = (id: number, fullName: string) => ({ id, full_name: fullName });
const reach = (...repositories: object[]) => json({ repositories });
const tip = (sha: string, guarded = false) => json({ protected: guarded, commit: { sha } });
const madeCommit = (parents = [HEAD], text = TEXT) => json({
  parents: parents.map((sha) => ({ sha })),
  files: [{ filename: PATH, status: "modified", sha: blob(text) }, { filename: GONE, status: "removed", sha: blob("old") }],
});

/** GitHub with everything in order; `plays` replaces single answers, a list one per call. */
function github(plays: Plays = {}) {
  const calls: Call[] = [];
  const said: string[] = [];
  const usual = new Map<string, () => Response>(Object.entries({
    [TOKEN]: () => right(),
    "GET /user": () => json({ id: 4242 }),
    "GET /user/installations": () => json({ installations: [{ id: 1 }] }),
    [REPOSITORIES]: () => reach(repository(9, "Trig-Point/Tare")),
    "GET /repos/trig-point/tare": () => json({ id: 9, default_branch: "main" }),
    [RULES]: () => json([]),
    [BRANCH]: () => tip(HEAD),
    [COMMIT]: () => json({ data: { createCommitOnBranch: { commit: { oid: MADE } } } }),
    [DELETE]: () => empty(204),
  }));
  const dependencies = {
    now: () => 0,
    deadline: () => new AbortController().signal,
    diagnostics: (message: string) => { said.push(message); },
    fetch: ((url: URL, init: RequestInit) => {
      const key = `${init.method ?? "GET"} ${url.pathname}`;
      const earlier = calls.filter((one) => `${one.method} ${one.path}` === key).length;
      calls.push({ method: init.method ?? "GET", path: url.pathname, body: typeof init.body === "string" ? init.body : "", signal: init.signal! });
      const play = plays[key];
      const one = Array.isArray(play) ? play[earlier] : play;
      const answer = (one instanceof Response ? one.clone() : one) ?? usual.get(key)?.() ?? empty(404);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    }) as typeof fetch,
  };
  const of = (key: string) => calls.filter((one) => `${one.method} ${one.path}` === key);
  return { dependencies, of, said };
}
const lost = () => new TypeError(`fetch failed ${SECRETS.join(" ")}`);
const refused = (reason: string) => ({ outcome: "not-sent", reason, commit: null, handedBack: true });
const SENT = { outcome: "sent", reason: null, commit: MADE, handedBack: true };
const UNPROVEN = { outcome: "unknown", reason: "Not known whether GitHub took the commit.", commit: null, handedBack: true };

void test("an approved change becomes one commit with the exact bytes, and the grant is deleted", async () => {
  const played = github();
  assert.deepEqual(await sendWorkflowChange(input, played.dependencies), SENT);
  assert.equal((JSON.parse(played.of(TOKEN)[0]!.body) as { repository_id: number }).repository_id, 9);
  const commits = played.of(COMMIT);
  assert.equal(commits.length, 1);
  assert.deepEqual((JSON.parse(commits[0]!.body) as { variables: { input: unknown } }).variables.input, {
    branch: { repositoryNameWithOwner: "trig-point/tare", branchName: "agent/ci" },
    expectedHeadOid: HEAD,
    message: { headline: "Run CI", body: "Because.\n\nTicket: CAI-1" },
    fileChanges: { additions: [{ path: PATH, contents: Buffer.from(TEXT).toString("base64") }], deletions: [{ path: GONE }] },
  });
  assert.deepEqual(JSON.parse(played.of(DELETE)[0]!.body), { access_token: RIGHT });
});

void test("a right that may not be used is handed back without a commit", async (context) => {
  const second = [repository(9, "trig-point/tare"), repository(10, "trig-point/other")];
  const cases: [string, Plays, string, Partial<WorkflowSendInput>?][] = [
    ["a title of two lines", {}, "The title must be one line", { commitMessage: "Run\rCI" }],
    ["a second repository", { [REPOSITORIES]: reach(...second) }, "The access reaches another repository."],
    ["a second repository on a later page", { [REPOSITORIES]: [json({ repositories: [second[0]] }, 200, { link: '<x>; rel="next"' }), reach(second[1]!)] }, "The access reaches another repository."],
    ["no repository", { [REPOSITORIES]: reach() }, "The access doesn't reach this repository."],
    ["a right that never ends", { [TOKEN]: right({ expires_in: undefined }) }, "The access would never end."],
    ["another account", { "GET /user": json({ id: 7 }) }, "GitHub gave access for another account."],
    ["the default branch", { "GET /repos/trig-point/tare": json({ id: 9, default_branch: "agent/ci" }) }, "Workflow changes can't go to the default branch."],
    ["another repository under the name", { "GET /repos/trig-point/tare": json({ id: 8, default_branch: "main" }) }, "This is no longer the approved repository."],
    ["a branch with a rule", { [RULES]: json([{ type: "deletion" }]) }, "The branch has a rule."],
    ["a protected branch", { [BRANCH]: tip(HEAD, true) }, "The branch is protected."],
    ["a moved branch", { [BRANCH]: tip(MADE) }, "The branch has moved."],
    ["an unreadable rule answer", { [RULES]: json({ message: "no" }, 403) }, "GitHub could not be read."],
  ];
  for (const [name, plays, reason, over] of cases) {
    await context.test(name, async () => {
      const played = github(plays);
      assert.deepEqual(await sendWorkflowChange({ ...input, ...over }, played.dependencies), refused(reason));
      assert.equal(played.of(COMMIT).length, 0);
      assert.equal(played.of(DELETE).length, 1);
    });
  }
});

void test("an answer to the commit that proves nothing is settled by the branch, without a second try", async (context) => {
  const moved = { [BRANCH]: [undefined, tip(MADE)] };
  const listed = (...files: object[]) => ({ ...moved, [MADE_COMMIT]: json({ parents: [{ sha: HEAD }], files }) });
  const added = { filename: PATH, status: "renamed", sha: blob(TEXT), previous_filename: GONE };
  const cases: [string, Answer, Plays, object][] = [
    ["refused, branch unchanged", json({ errors: [{ type: "STALE_DATA", message: "no" }], data: { createCommitOnBranch: null } }), {}, refused("GitHub didn't make the commit.")],
    ["refused by status, branch unchanged", json({ message: "no" }, 422), {}, refused("GitHub didn't make the commit.")],
    ["an error without a type, branch unchanged", json({ errors: [{ type: "FORBIDDEN" }, { message: "Something went wrong" }], data: null }), {}, UNPROVEN],
    ["status 408, branch unchanged", json({ message: "no" }, 408), {}, UNPROVEN],
    ["lost, branch unchanged", lost(), {}, UNPROVEN],
    ["a server failure, branch unchanged", json({ message: "no" }, 502), {}, UNPROVEN],
    ["lost, commit made as a rename", lost(), listed(added), SENT],
    ["lost, a file without an id", lost(), listed({ filename: PATH, status: "modified", sha: blob(TEXT) }, { filename: GONE, status: "modified", sha: null }), UNPROVEN],
    ["lost, commit made", lost(), { [BRANCH]: [undefined, tip(MADE)], [MADE_COMMIT]: madeCommit() }, SENT],
    ["lost, other content", lost(), { [BRANCH]: [undefined, tip(MADE)], [MADE_COMMIT]: madeCommit([HEAD], "other") }, UNPROVEN],
    ["lost, other parent", lost(), { [BRANCH]: [undefined, tip(MADE)], [MADE_COMMIT]: madeCommit(["c".repeat(40)]) }, UNPROVEN],
    ["lost, branch unreadable", lost(), { [BRANCH]: [undefined, lost()] }, UNPROVEN],
  ];
  for (const [name, answer, plays, expected] of cases) {
    await context.test(name, async () => {
      const played = github({ [COMMIT]: answer, ...plays });
      assert.deepEqual(await sendWorkflowChange(input, played.dependencies), expected);
      assert.equal(played.of(COMMIT).length, 1);
    });
  }
});

void test("handing back counts only when GitHub showed the grant is gone", async (context) => {
  const cases: [string, Answer[], boolean, number][] = [
    ["204", [empty(204)], true, 1],
    ["404 after a lost answer", [lost(), empty(404)], true, 2],
    ["404 at once", [empty(404)], false, 1],
    ["two lost answers", [lost(), lost()], false, 2],
    ["404 after a server failure", [empty(502), empty(404)], false, 2],
    ["204 after a server failure", [empty(502), empty(204)], true, 2],
  ];
  for (const [name, answers, handedBack, tries] of cases) {
    await context.test(name, async () => {
      const played = github({ [DELETE]: answers });
      assert.deepEqual(await sendWorkflowChange(input, played.dependencies), { ...SENT, handedBack });
      assert.equal(played.of(DELETE).length, tries);
    });
  }
});

void test("handing back has a time limit that the work before it can't use up", async () => {
  const played = github();
  const work = new AbortController();
  let deleting = false;
  const fetching = played.dependencies.fetch;
  const dependencies = {
    ...played.dependencies,
    deadline: () => deleting ? new AbortController().signal : work.signal,
    fetch: (async (url: URL, init: RequestInit) => {
      if (url.pathname === "/graphql") { work.abort(); deleting = true; }
      return fetching(url, init);
    }) as typeof fetch,
  };
  await sendWorkflowChange(input, dependencies);
  assert.equal(played.of(DELETE)[0]!.signal.aborted, false);
});

void test("an exchange without a right says whether one may exist", async () => {
  const cases = [[json({ error: "bad_verification_code" }), "GitHub gave no access.", true], [lost(), "Not known whether GitHub gave access.", false],
    [json({ error: "server_error" }, 500), "Not known whether GitHub gave access.", false]] as const;
  for (const [answer, reason, handedBack] of cases) {
    const played = github({ [TOKEN]: answer });
    assert.deepEqual(await sendWorkflowChange(input, played.dependencies), { ...refused(reason), handedBack });
    assert.equal(played.of("GET /user").length, 0);
  }
});

void test("a fresh code only hands access back, and proves it for the same account alone", async (context) => {
  const cases: [string, Plays, object][] = [
    ["the same account", {}, { handedBack: true, reason: null }],
    ["another account", { "GET /user": json({ id: 7 }) }, { handedBack: false, reason: "GitHub gave access for another account." }],
    ["a deletion not proven", { [DELETE]: empty(403) }, { handedBack: false, reason: "Not known whether GitHub took the access back." }],
    ["an unreadable account", { "GET /user": lost() }, { handedBack: false, reason: "GitHub could not be read." }],
  ];
  for (const [name, plays, expected] of cases) {
    await context.test(name, async () => {
      const played = github(plays);
      assert.deepEqual(await handBackWorkflowAccess(input, played.dependencies), expected);
      assert.equal(played.of(DELETE).length, 1);
      assert.equal(played.of(COMMIT).length, 0);
    });
  }
});

void test("a refusal by GitHub leaves one line with the step and status", async () => {
  const cases: [string, Answer, string][] = [
    [TOKEN, json({ error: "bad_verification_code" }), "code exchange refused: 200"],
    [COMMIT, json({ message: SECRETS.join(" ") }, 422), "commit refused: 422"],
    [DELETE, empty(403), "handing back refused: 403"],
    [RULES, empty(429), "rules read refused: 429"],
  ];
  for (const [at, answer, line] of cases) {
    const played = github({ [at]: answer });
    await sendWorkflowChange(input, played.dependencies);
    assert.deepEqual(played.said, [`Workflow change ${line}`]);
  }
});

void test("the code, verifier, secret, right and renewal key appear in no answer or diagnostic", async () => {
  for (const at of [TOKEN, "GET /user", COMMIT, DELETE]) {
    const played = github({ [at]: lost() });
    const answer = await sendWorkflowChange(input, played.dependencies);
    assert.ok(played.said.length > 0, at);
    const seen = inspect([answer, played.said], { depth: 5 });
    for (const secret of SECRETS) assert.ok(!seen.includes(secret), `${at} shows ${secret}`);
  }
});
