import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { before, type TestContext } from "node:test";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH, workflowChangeListSchema, workflowChangeViewResponseSchema,
} from "@cairn/contract/workflow-change-view";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { createWorkflowChangeRoute } from "../src/workflow-change-route.ts";
import { createWorkflowChangeLookUp } from "../src/workflow-change-view.ts";
import type { StoredWorkflowChange } from "@cairn/contract";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

const OPERATOR = "operator@cairn.invalid";
const PROOF = ".github/workflows/proof.yml";

type Entry = { name: string; type: string; mode: number; oid: string; object: Record<string, unknown> | null };
type Tree = { entries: Entry[] } | null;
type Repository = {
  databaseId: number;
  defaultBranchRef: { name: string; target: { oid: string } };
  ref: { target: { oid: string } } | null;
  headGithub: { entries?: object[] } | null; mainGithub: { entries?: object[] } | null;
  headWorkflows: Tree; headActions: Tree; mainWorkflows: Tree; mainActions: Tree;
};
type Reply = { data: { repository: Repository }; errors?: object[] };

/** Recorded from GitHub's GraphQL endpoint: a branch whose one workflow is the default branch's. */
const captured = JSON.parse(readFileSync(new URL("./fixtures/github-workflow-change-captured.json", import.meta.url), "utf8")) as Reply;
const HEAD = captured.data.repository.ref!.target.oid;
const OLD_TEXT = captured.data.repository.headWorkflows!.entries[0]!.object!.text as string;
const NEW_TEXT = OLD_TEXT.replace("echo hello", "echo goodbye");

const blobId = (text: string) => createHash("sha1").update(`blob ${String(Buffer.byteLength(text))}\0${text}`).digest("hex");
const file = (name: string, text: string, mode = 0o100644): Entry =>
  ({ name, type: "blob", mode, oid: blobId(text), object: { text, isBinary: false, isTruncated: false } });
const folder = (name: string, oid: string, entries?: Entry[]): Entry =>
  ({ name, type: "tree", mode: 0o040000, oid, object: entries === undefined ? { oid } : { entries } });
const replyWith = (edit: (repository: Repository) => void): Reply => {
  const reply = structuredClone(captured);
  edit(reply.data.repository);
  return reply;
};

const change: StoredWorkflowChange = {
  id: "change-1", version: 1, state: "open", updatedAt: "2026-12-27T20:00:00.000Z", ownerName: "lane-one",
  repository: "trig-point/workflow-push-proof-20261227", branch: "agent/proof", head: HEAD,
  title: "Say goodbye", ticket: "CAI-1", reason: "The greeting was wrong",
  files: [{ path: PROOF, change: "changed", text: NEW_TEXT }],
};

let keySet: JWTVerifyGetKey;
let signIn: (email?: string) => Promise<Record<string, string>>;
before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" }] });
  signIn = async (email = OPERATOR) => ({ "cf-access-jwt-assertion": await new SignJWT({ type: "app", email }).setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt().setExpirationTime("1h").sign(privateKey) });
});

async function host(context: TestContext) {
  const state = { reply: captured, change, discarded: [] as string[], reads: 0, sent: {} as Record<string, string>, duringRead: () => {} };
  const reader = new GitHubMergeReader({
    access: () => Promise.resolve({ kind: "ready", token: "fixture-key", generation: "generation-1" }),
    readyOwners: () => Promise.resolve(["trig-point"]),
    refreshIntervalMs: 3_600_000,
    fetchRequest: (_url, request) => {
      state.reads += 1;
      state.sent = (JSON.parse(request?.body as string) as { variables: Record<string, string> }).variables;
      state.duringRead();
      return Promise.resolve(Response.json(state.reply));
    },
  });
  const lookUp = createWorkflowChangeLookUp({ reader, stopping: new AbortController().signal, diagnostics: () => {} });
  const route = createWorkflowChangeRoute({
    origin: ALLOWED_ORIGIN,
    changes: {
      listOpen: () => [state.change],
      shown: (id, version) => id === state.change.id && version === state.change.version ? state.change : undefined,
      listSent: () => [],
      isSending: () => false,
      read: (id, version) => id === state.change.id && version === state.change.version ? state.change : undefined,
      discard: (id, version) => {
        const found = id === state.change.id && version === state.change.version;
        if (found) state.discarded.push(`${id}@${String(version)}`);
        return found;
      },
    },
    lookUp,
    diagnostics: () => {},
  });
  const config = sidecarConfig({ access: true, authToken: VALID_TOKEN });
  const sidecar = await startHandshakeTestSidecar(
    { ...config, access: { ...config.access!, operatorEmail: OPERATOR } }, { accessKeySet: keySet, workflowChanges: route });
  context.after(() => closeTestSidecar(sidecar));
  const base = `http://${sidecar.address.host}:${String(sidecar.address.port)}`;
  const send = async (path: string, headers: Record<string, string>, body?: object) => {
    const response = await fetch(base + path, body === undefined ? { headers }
      : { method: "POST", headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() as unknown };
  };
  const ask = async () => {
    const { body } = await send(WORKFLOW_CHANGE_VIEW_API_PATH, await signIn(), { id: state.change.id, version: state.change.version });
    return workflowChangeViewResponseSchema.parse(body);
  };
  const view = async (reply: Reply = captured) => {
    state.reply = reply;
    const response = await ask();
    assert.equal(response.outcome, "view");
    return response.view;
  };
  return { state, send, ask, view, lookUp };
}

void test("a change GitHub can prove is shown whole, with its commit message and a digest", async (context) => {
  const machine = await host(context);
  const listed = await machine.send(WORKFLOW_CHANGES_API_PATH, await signIn());
  assert.deepEqual([listed.cache, workflowChangeListSchema.parse(listed.body).changes], ["no-store", [{
    id: "change-1", version: 1, repository: change.repository, branch: "agent/proof", title: "Say goodbye", ticket: "CAI-1",
    handedInBy: "lane-one", handedInAt: change.updatedAt, files: [{ path: PROOF, change: "changed" }],
  }]]);
  const view = await machine.view();
  assert.match(view.digest ?? "", /^[0-9a-f]{64}$/u);
  assert.deepEqual({ ...view, digest: "" }, {
    id: "change-1", version: 1, repository: change.repository, repositoryNumber: 1514000921, branch: "agent/proof", head: HEAD,
    defaultBranch: { name: "main", commit: "a2b47fbf9885d2c299bf9b124f881829520ec4cb" },
    title: "Say goodbye", ticket: "CAI-1", reason: "The greeting was wrong", handedInBy: "lane-one", handedInAt: change.updatedAt,
    commitMessage: "Say goodbye\n\nThe greeting was wrong\n\nTicket: CAI-1",
    files: [{ path: PROOF, change: "changed", headMode: 0o100644, newText: NEW_TEXT,
      head: { kind: "text", text: OLD_TEXT }, default: { kind: "text", text: OLD_TEXT } }],
    otherFiles: [], complete: true, missing: [], digest: "",
  });
});

void test("the view says this host can't send yet and has no last press", async (context) => {
  const answer = await (await host(context)).ask();
  assert.equal(answer.outcome, "view");
  assert.deepEqual([answer.sending, answer.lastPress], [{ state: "not-set-up" }, null]);
});

void test("discard takes the operator's sign-in on the public page", async (context) => {
  const machine = await host(context);
  const operator = await signIn();
  const asked = { id: change.id, version: change.version };
  const discard = async (headers: Record<string, string>, body = asked) => (await machine.send(WORKFLOW_CHANGE_DISCARD_API_PATH, headers, body)).status;
  assert.deepEqual([
    await discard({ authorization: `Bearer ${VALID_TOKEN}` }),
    await discard({ ...operator, origin: UNTRUSTED_ORIGIN }),
    await discard(await signIn("someone@cairn.invalid")),
    await discard(operator, { ...asked, version: 2 }),
  ], [403, 403, 403, 404]);
  assert.deepEqual(machine.state.discarded, []);
  assert.equal(await discard(operator), 200);
  assert.deepEqual(machine.state.discarded, ["change-1@1"]);
});

void test("workflow text on the branch that was not handed in is listed with both texts", async (context) => {
  const older = "on: push\r\n# an older one\r\n";
  const view = await (await host(context)).view(replyWith((repository) => {
    repository.headWorkflows!.entries.push(file("old.yml", older), file("same.yml", "same\n", 0o100755));
    repository.mainWorkflows!.entries.push(file("old.yml", "on: pull_request\n"), file("same.yml", "same\n"), file("gone.yml", "gone\n"));
  }));
  assert.deepEqual(view.otherFiles, [
    { path: ".github/workflows/gone.yml", change: "deleted", folder: false, headMode: null, defaultMode: 0o100644,
      texts: { head: { kind: "absent" }, default: { kind: "text", text: "gone\n" } } },
    { path: ".github/workflows/old.yml", change: "changed", folder: false, headMode: 0o100644, defaultMode: 0o100644,
      texts: { head: { kind: "text", text: older }, default: { kind: "text", text: "on: pull_request\n" } } },
    { path: ".github/workflows/same.yml", change: "changed", folder: false, headMode: 0o100755, defaultMode: 0o100644,
      texts: { head: { kind: "text", text: "same\n" }, default: { kind: "text", text: "same\n" } } },
  ]);
  assert.equal(view.complete, true);
});

void test("a moved or gone branch leaves the view incomplete, and the default branch is refused", async (context) => {
  const machine = await host(context);
  const moved = await machine.view(replyWith((repository) => { repository.ref!.target.oid = "b".repeat(40); }));
  const gone = await machine.view(replyWith((repository) => { repository.ref = null; repository.headWorkflows = null; }));
  assert.deepEqual([moved, gone].map(({ missing, complete, digest }) => ({ missing, complete, digest })), [
    { missing: ["The branch has moved."], complete: false, digest: null },
    { missing: ["The branch is gone."], complete: false, digest: null },
  ]);
  assert.deepEqual(gone.files[0]!.head, { kind: "unreadable" });
  // Every read of the branch side names the handed-in commit, never the branch that may move.
  assert.deepEqual([machine.state.sent.headGithub, machine.state.sent.headWorkflows, machine.state.sent.headActions],
    [`${HEAD}:.github`, `${HEAD}:.github/workflows`, `${HEAD}:.github/actions`]);
  machine.state.change = { ...change, branch: "main" };
  assert.deepEqual(await machine.ask(), { outcome: "refused", reason: "Workflow changes can't go to the default branch." });
});

void test("a file GitHub does not have is absent, and one it can't prove is unreadable", async (context) => {
  const machine = await host(context);
  const absent = await machine.view(replyWith((repository) => { repository.headWorkflows = null; repository.mainWorkflows = null; }));
  assert.deepEqual([absent.files[0]!.head, absent.files[0]!.default, absent.complete], [{ kind: "absent" }, { kind: "absent" }, true]);
  const spoiled: ReadonlyArray<readonly [string, object]> = [
    ["truncated", { isTruncated: true }], ["binary", { isBinary: true, text: null }], ["binary though text came with it", { isBinary: true }],
    ["another blob id, as when a byte order mark is lost", { text: OLD_TEXT.slice(1) }],
  ];
  for (const [name, spoil] of spoiled) {
    const view = await machine.view(replyWith((repository) => { Object.assign(repository.headWorkflows!.entries[0]!.object!, spoil); }));
    assert.deepEqual([view.files[0]!.head, view.missing, view.digest], [{ kind: "unreadable" }, [`${PROOF} could not be read.`], null], name);
  }
  const refused = await machine.view({ ...captured, errors: [{ type: "SERVICE_UNAVAILABLE" }] });
  assert.deepEqual([refused.missing, refused.files[0]!.default, refused.digest], [["GitHub could not be read."], { kind: "unreadable" }, null]);
});

void test("a handed-in path that is no plain file on the branch leaves the view incomplete", async (context) => {
  const machine = await host(context);
  const rows = [[0o120000, "is a symlink"], [0o160000, "is a submodule"], [0o100664, "is not a plain file"]] as const;
  for (const [mode, words] of rows) {
    const view = await machine.view(replyWith((repository) => { repository.headWorkflows!.entries[0]!.mode = mode; }));
    assert.deepEqual([view.missing, view.digest], [[`${PROOF} ${words} on the branch.`], null]);
  }
});

void test("what would hide a workflow or action folder leaves the view incomplete", async (context) => {
  const machine = await host(context);
  const unread = (path: string) => `${path} could not be read on the branch.`;
  const rows: ReadonlyArray<readonly [string, object, string[]]> = [
    [".github is a link", {}, [unread(".github/workflows"), unread(".github/actions")]],
    ["actions is a submodule", { entries: [{ name: "actions", type: "commit" }] }, [unread(".github/actions")]],
    ["another casing", { entries: [{ name: "Actions", type: "tree" }] }, [unread(".github/actions")]],
  ];
  for (const [name, github, expected] of rows) {
    const view = await machine.view(replyWith((repository) => { repository.headGithub = github; }));
    assert.deepEqual([view.missing.filter((sentence) => sentence.endsWith("on the branch.")), view.digest], [expected, null], name);
  }
  const none = await machine.view(replyWith((repository) => { repository.headGithub = null; repository.headWorkflows = null; }));
  assert.deepEqual([none.files[0]!.head, none.complete], [{ kind: "absent" }, true]);
});

void test("a file facing a folder of its name shows its text and leaves the view incomplete", async (context) => {
  const view = await (await host(context)).view(replyWith((repository) => {
    repository.headWorkflows!.entries.push(file("twin.yml", "a file\n"));
    repository.mainWorkflows!.entries.push(folder("twin.yml", "1".repeat(40)));
  }));
  assert.deepEqual([view.otherFiles[0]!.texts, view.missing, view.digest], [
    { head: { kind: "text", text: "a file\n" }, default: { kind: "unreadable" } },
    [".github/workflows/twin.yml could not be read."], null,
  ]);
});

void test("a differing folder below the query's depth is listed as a folder", async (context) => {
  const actions = (deep: string): Tree => ({ entries: [folder("build", deep, [folder("src", deep, [folder("lib", deep), file("run.js", "run\n")])])] });
  const view = await (await host(context)).view(replyWith((repository) => {
    repository.headActions = actions("1".repeat(40));
    repository.mainActions = actions("2".repeat(40));
  }));
  assert.deepEqual(view.otherFiles, [{ path: ".github/actions/build/src/lib", change: "changed", folder: true, headMode: 0o040000, defaultMode: 0o040000 }]);
});

void test("the digest changes with what would be sent or differs, not with a commit on the default branch", async (context) => {
  const machine = await host(context);
  const digestOf = async (over: Partial<StoredWorkflowChange> = {}, edit: (repository: Repository) => void = () => {}) => {
    machine.state.change = { ...change, ...over };
    return (await machine.view(replyWith(edit))).digest;
  };
  const first = await digestOf();
  const merged = await digestOf({}, (repository) => { repository.defaultBranchRef.target.oid = "c".repeat(40); });
  assert.deepEqual([merged, await digestOf()], [first, first]);
  const others = [
    await digestOf({ version: 2 }),
    await digestOf({ files: [{ path: PROOF, change: "changed", text: `${NEW_TEXT}\n` }] }),
    await digestOf({ title: "Say something else" }),
    await digestOf({ head: "d".repeat(40) }, (repository) => { repository.ref!.target.oid = "d".repeat(40); }),
    await digestOf({}, (repository) => { repository.headWorkflows!.entries.push(file("old.yml", "old\n")); }),
  ];
  assert.equal(new Set([first, ...others]).size, others.length + 1);
  assert.equal(others.includes(null), false);
  // Every view read GitHub again: a kept answer would repeat a digest the branch no longer has.
  assert.equal(machine.state.reads, 8);
  const differingFrom = (text: string) => digestOf({}, (repository) => {
    repository.headWorkflows!.entries.push(file("old.yml", "old\n"));
    repository.mainWorkflows!.entries.push(file("old.yml", text));
  });
  assert.notEqual(await differingFrom("one\n"), await differingFrom("two\n"));
  // Two views asked at once read twice: the running read may predate the second ask.
  await Promise.all([machine.lookUp(change), machine.lookUp(change)]);
  assert.equal(machine.state.reads, 12);
});

void test("only the operator's Access sign-in on the public page reads workflow changes", async (context) => {
  const machine = await host(context);
  const operator = await signIn();
  const token = { authorization: `Bearer ${VALID_TOKEN}` };
  const asked = { id: change.id, version: change.version };
  for (const [name, headers] of [["no sign-in", {}], ["the local token", token], ["an authorization header beside a sign-in", { ...operator, ...token }]] as const) {
    assert.equal((await machine.send(WORKFLOW_CHANGES_API_PATH, headers)).status, 403, name);
    assert.equal((await machine.send(WORKFLOW_CHANGE_VIEW_API_PATH, headers, asked)).status, 403, name);
  }
  assert.equal((await machine.send(WORKFLOW_CHANGE_VIEW_API_PATH, { ...operator, origin: UNTRUSTED_ORIGIN }, asked)).status, 403, "another page");
  assert.equal((await machine.send(WORKFLOW_CHANGE_VIEW_API_PATH, operator, { ...asked, version: 2 })).status, 404);
  const other = await signIn("someone@cairn.invalid");
  assert.equal((await machine.send(WORKFLOW_CHANGES_API_PATH, other)).status, 403, "another person");
  assert.equal((await machine.send(WORKFLOW_CHANGE_VIEW_API_PATH, other, asked)).status, 403, "another person");
  assert.equal(machine.state.reads, 0);
  machine.state.duringRead = () => { machine.state.change = { ...change, version: 2 }; };
  assert.equal((await machine.send(WORKFLOW_CHANGE_VIEW_API_PATH, operator, asked)).status, 404, "replaced during the read");
  assert.equal(machine.state.reads, 1);
});
