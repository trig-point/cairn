import { paidConversationsPath } from "../src/paid-conversations.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DirectoryResolveMessage, ServerMessage } from "@cairn/contract";
import type { ConnectorActionReplyFrame, ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { SessionListRefusal, SessionSavedTwice, type SessionLister } from "../src/sessions/index.ts";
import type { SessionTokensReader } from "../src/sessions/tokens.ts";
import type { SessionListRequest } from "../src/sessions/types.ts";

const NODE_ID = "node-a";
const LIST_RESULT = {
  entries: [{ sessionId: "thread-1", title: "Review", lastActiveAt: "2026-10-06T05:35:37.000Z" }],
  olderCount: 3,
  complete: true,
  unreadable: 0,
};

type Resolution = Readonly<{ absolutePath: string } | { reason: "outside_root" | "not_found" | "not_directory" | "invalid" }>;

function resolverFor(resolution: Resolution, configuredRoot = true) {
  const asked: string[] = [];
  return {
    asked,
    hasConfiguredRoot: () => configuredRoot,
    resolve: (message: DirectoryResolveMessage): Promise<ServerMessage> => {
      asked.push(message.path);
      return Promise.resolve("absolutePath" in resolution
        ? { type: "directory.resolved", requestId: message.requestId, nodeId: NODE_ID, relativePath: "project", absolutePath: resolution.absolutePath }
        : { type: "directory.resolved", requestId: message.requestId, nodeId: NODE_ID, reason: resolution.reason });
    },
  };
}

function listerReturning(outcome: () => Promise<typeof LIST_RESULT>) {
  const requests: SessionListRequest[] = [];
  const lister: SessionLister = {
    list: async (request) => {
      requests.push(request);
      return await outcome();
    },
    find: () => Promise.reject(new Error("no resume in these tests")),
  };
  return { lister, requests };
}

function executorWith(options: Readonly<{ resolver?: ReturnType<typeof resolverFor>; lister?: SessionLister; stateRoot?: string; paid?: string; tokens?: SessionTokensReader; clock?: () => number; diagnostics?: unknown[] }>): ActionExecutor {
  return new ActionExecutor({
    ...(options.stateRoot === undefined ? {} : { agentProfileStateRoot: options.stateRoot }),
    ...(options.paid === undefined ? {} : { paidConversationsPath: options.paid }),
    ...(options.tokens === undefined ? {} : { sessionTokens: options.tokens }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    nodeId: NODE_ID,
    client: { request: () => Promise.reject(new Error("a session list never asks the daemon")) },
    maxBudgetMilliseconds: 5_000,
    maxOutstandingActions: 4,
    isCurrentLink: () => true,
    ...(options.diagnostics === undefined ? {} : { onDiagnostic: (_message: string, error?: unknown) => { options.diagnostics!.push(error); } }),
    ...(options.resolver === undefined ? {} : { directoryResolver: options.resolver }),
    ...(options.lister === undefined ? {} : { sessionLister: options.lister }),
  });
}

function listRequest(workingDirectory: string, kind: "claude" | "codex" | "muse" | "gemini" = "claude"): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId: "list-1",
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 1,
    daemonGeneration: 1,
    action: "agent.sessions.list",
    payload: { kind, workingDirectory },
  };
}

async function replyTo(executor: ActionExecutor, request: ConnectorActionRequestFrame): Promise<ConnectorActionReplyFrame> {
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text) => frames.push(text) };
  executor.receive(request, link);
  for (let round = 0; round < 50 && frames.length === 0; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(frames.length, 1, "the executor answered the request");
  return JSON.parse(frames[0]!) as ConnectorActionReplyFrame;
}

void test("the directory is resolved first, and the lister gets its realpath and every alias", async () => {
  const resolver = resolverFor({ absolutePath: "/private/tmp/project" });
  const { lister, requests } = listerReturning(() => Promise.resolve(LIST_RESULT));
  const reply = await replyTo(executorWith({ resolver, lister }), listRequest("/tmp/project"));
  assert.deepEqual(reply, { ...reply, outcome: "ok", action: "agent.sessions.list", result: LIST_RESULT });
  assert.deepEqual(resolver.asked, ["/tmp/project"]);
  assert.equal(requests[0]?.kind, "claude");
  assert.equal(requests[0]?.resolvedDirectory, "/private/tmp/project");
  assert.ok(requests[0]?.aliases.includes("/private/tmp/project"));
  assert.ok(requests[0]?.aliases.includes("/tmp/project"));
});

void test("a Gemini list reaches the lister, and a Muse list is still refused", async () => {
  const { lister, requests } = listerReturning(() => Promise.resolve(LIST_RESULT));
  const executor = executorWith({ resolver: resolverFor({ absolutePath: "/p" }), lister });
  const gemini = await replyTo(executor, listRequest("/p", "gemini"));
  const muse = await replyTo(executor, { ...listRequest("/p", "muse"), requestId: "list-2" });
  assert.deepEqual([gemini.outcome, muse.outcome, requests.map((request) => request.kind)], ["ok", "refused", ["gemini"]]);
});

void test("why a list failed is logged", async () => {
  const cause = new Error("agy did not answer");
  const { lister } = listerReturning(() => Promise.reject(new SessionListRefusal("gemini conversations could not be read", { cause })));
  const diagnostics: unknown[] = [];
  await replyTo(executorWith({ resolver: resolverFor({ absolutePath: "/p" }), lister, diagnostics }), listRequest("/p", "gemini"));
  assert.deepEqual(diagnostics, [cause]);
});

void test("a directory outside the root is refused before any store is read", async () => {
  const { lister, requests } = listerReturning(() => Promise.resolve(LIST_RESULT));
  const reply = await replyTo(executorWith({ resolver: resolverFor({ reason: "outside_root" }), lister }), listRequest("/etc"));
  assert.equal(reply.outcome, "refused");
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "path-outside-root" });
  assert.equal(requests.length, 0);
});

void test("an unreadable store is refused as reader-unavailable", async () => {
  const { lister } = listerReturning(() => Promise.reject(new SessionListRefusal("Codex conversations could not be read")));
  const reply = await replyTo(executorWith({ resolver: resolverFor({ absolutePath: "/p" }), lister }), listRequest("/p"));
  assert.equal(reply.outcome, "refused");
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "reader-unavailable" });
});

void test("a question by session ID is answered by the check a start runs, and names why it says no", async (context) => {
  const sessionId = "2186538d-088b-422f-986e-e12c20b01aaf";
  const root = await mkdtemp(join(tmpdir(), "cairn-resume-question-"));
  context.after(async () => await rm(root, { recursive: true, force: true }));
  // A file where the pin directory belongs cannot be verified, so a start refuses the resume.
  const pinned = join(root, "pinned");
  await mkdir(pinned);
  await writeFile(join(pinned, "claude-profile-sessions"), "");
  const asked: string[] = [];
  const answers = new Map<string, () => Promise<boolean>>([
    ["/held", () => Promise.resolve(true)],
    ["/gone", () => Promise.resolve(false)],
    ["/twice", () => Promise.reject(new SessionSavedTwice())],
    ["/unreadable", () => Promise.reject(new SessionListRefusal("Claude Code conversations could not be read"))],
  ]);
  const lister: SessionLister = {
    list: () => Promise.reject(new Error("no list for a question by ID")),
    find: async (request) => { asked.push(request.resolvedDirectory); return await answers.get(request.resolvedDirectory)!(); },
  };
  for (const [workingDirectory, id, conversation, stateRoot] of [["/held", sessionId, "held"], ["/gone", sessionId, "not-held"],
    ["/twice", sessionId, "saved-twice"], ["/unreadable", sessionId, "unreadable"], ["/held", "../escape", "not-held"],
    ["/held", sessionId, "profile-unverified", pinned]] as const) {
    const request = { ...listRequest(workingDirectory), payload: { kind: "claude", workingDirectory, sessionId: id } } as ConnectorActionRequestFrame;
    const executor = executorWith({ resolver: resolverFor({ absolutePath: "/unused" }), lister, ...(stateRoot === undefined ? {} : { stateRoot }) });
    const reply = await replyTo(executor, request);
    assert.deepEqual(reply.outcome === "ok" ? reply.result : reply,
      { entries: [], olderCount: 0, complete: false, unreadable: 0, conversation }, conversation);
  }
  assert.deepEqual(asked, ["/held", "/gone", "/twice", "/unreadable"], "a bad ID or a refused profile reaches no store");
});

void test("a token count is told to stop while its answer can still be sent, and at once when the connector stops", async () => {
  const request = { ...listRequest("/unused"), action: "agent.sessions.tokens",
    payload: { sessions: [{ kind: "claude", sessionId: "one", spans: [] }] } } as ConnectorActionRequestFrame;
  const unreached = [{ state: "not-counted", reason: "not-reached" }] as const;
  let now = 0;
  const looks: boolean[] = [];
  const reply = await replyTo(executorWith({ clock: () => now, tokens: (_sessions, stopped) => {
    looks.push(stopped());
    now = 4_800;
    looks.push(stopped());
    return Promise.resolve(unreached);
  } }), request);
  assert.deepEqual(looks, [false, true]);
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { sessions: unreached });

  const stopping = executorWith({ tokens: (_sessions, stopped) => {
    stopping.stop();
    looks.push(stopped());
    return Promise.resolve(unreached);
  } });
  stopping.receive(request, { send: () => undefined });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(looks, [false, true, true]);
  assert.equal((await replyTo(executorWith({}), request)).outcome, "refused", "a connector without a reader refuses");
});

void test("a listed Claude conversation on a paid key carries its name", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "paid-list-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const paid = paidConversationsPath(directory);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  await mkdir(paid, { recursive: true });
  await writeFile(join(paid, sessionId), "work");
  const entries = [{ ...LIST_RESULT.entries[0]!, sessionId }];
  const resolver = resolverFor({ absolutePath: "/private/tmp/project" });
  const { lister } = listerReturning(() => Promise.resolve({ ...LIST_RESULT, entries }));
  const reply = await replyTo(executorWith({ resolver, lister, paid, stateRoot: directory }), listRequest("/tmp/project"));
  assert.ok(reply.outcome === "ok" && reply.action === "agent.sessions.list");
  assert.deepEqual(reply.result.entries, [{ ...entries[0], paidKey: "work", profileStatus: "unpinned" }]);
});

void test("a listed conversation whose paid record cannot be read says so", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "paid-list-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const paid = paidConversationsPath(directory);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  await mkdir(paid, { recursive: true });
  await writeFile(join(paid, sessionId), "Not A Name");
  const entries = [{ ...LIST_RESULT.entries[0]!, sessionId }];
  const resolver = resolverFor({ absolutePath: "/private/tmp/project" });
  const { lister } = listerReturning(() => Promise.resolve({ ...LIST_RESULT, entries }));
  const reply = await replyTo(executorWith({ resolver, lister, paid }), listRequest("/tmp/project"));
  assert.ok(reply.outcome === "ok" && reply.action === "agent.sessions.list");
  assert.deepEqual(reply.result.entries, [{ ...entries[0], paidRecord: "unreadable" }]);
});

void test("a listed Codex conversation carries its paid key, or that its record cannot be read, and no profile", async (context) => {
  for (const [record, expected] of [["work", { paidKey: "work" }], ["Not A Name", { paidRecord: "unreadable" }]] as const) {
    const directory = await mkdtemp(join(tmpdir(), "paid-list-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const paid = paidConversationsPath(directory);
    const sessionId = "11111111-1111-4111-8111-111111111111";
    await mkdir(paid, { recursive: true });
    await writeFile(join(paid, sessionId), record);
    const entries = [{ ...LIST_RESULT.entries[0]!, sessionId }];
    const resolver = resolverFor({ absolutePath: "/private/tmp/project" });
    const { lister } = listerReturning(() => Promise.resolve({ ...LIST_RESULT, entries }));
    const request = listRequest("/tmp/project");
    assert.ok(request.action === "agent.sessions.list");
    const reply = await replyTo(executorWith({ resolver, lister, paid, stateRoot: directory }), { ...request, payload: { ...request.payload, kind: "codex" } });
    assert.ok(reply.outcome === "ok" && reply.action === "agent.sessions.list");
    assert.deepEqual(reply.result.entries, [{ ...entries[0], ...expected }], record);
  }
});
