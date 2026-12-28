import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentStateMessage, AskOperation, ServerMessage } from "@cairn/contract";

import { crewHolders, directorCrewDisposition } from "../src/director-crew.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { repositoryNames } from "../src/repository-names.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const NODE = "laptop";
const REPO = "trig-point/cairn";
const timeout = TEST_HANG_CEILING_MILLISECONDS;
type Extra = Partial<{ id: string; repo: string | null; node: string; started: boolean; role: boolean }>;
const agent = (name: string, { id = name, repo = REPO, node = NODE }: Extra = {}) => ({ nodeId: node, message: {
  type: "agent.state", nodeId: node, agentId: `agent-${id}`, occurrenceId: `occurrence-${id}`, name, agentName: name, paneId: `pane-${id}`,
  agentKind: "claude", sessionId: `session-${id}`, cairnAgentId: `cairn-${id}`, cairnAgentIdStatus: "bound",
  ...(repo === null ? {} : { githubRepo: repo }),
} as unknown as AgentStateMessage });
const ref = (id: string, node = NODE) => ({ kind: "cairn", node, value: `cairn-${id}` }) as const;
const DIRECTOR = { ref: ref("maple"), name: "maple" };

async function host(context: test.TestContext, configured: readonly string[] = []) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-director-crew-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  const roster = [agent("maple")];
  const feed = { getRoster: () => roster };
  const director = { ref: DIRECTOR.ref, label: DIRECTOR.name, updatedAt: "2026-12-27T00:00:00.000Z" };
  const delivery = { directorState: () => "Live", directorCandidates: () => [], onError: (error: Error) => assert.fail(error.message) };
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), undefined, true, delivery as never, undefined, undefined, undefined,
    { configured, holders: crewHolders(feed), knownRepositories: ticked => ticked.includes("hand-orch") ? [REPO] : [] });
  context.after(async () => { asks.close(); identities.close(); await rm(directory, { recursive: true, force: true }); });
  const disposition = directorCrewDisposition({ feed, identities, onError: error => assert.fail(error.message),
    asks: { readDirectorDesignation: () => director, directorCrews: asks.directorCrews },
    crewFor: node => node === "elsewhere" ? "other" : undefined, repositoryNames: () => repositoryNames() });
  const send = async (action: "add" | "remove", crew: string, from = "maple") => {
    const sent: ServerMessage[] = [];
    assert.equal(disposition.kind, "handler");
    if (disposition.kind === "handler") {
      await disposition.handle({ type: "director.crew.request", requestId: "request", paneId: `pane-${from}`, operation: { action, crew } },
        { laneNodeId: NODE, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
          send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
    }
    const [reply] = sent;
    assert.ok(reply?.type === "director.crew.result");
    return reply.reason === undefined ? reply.outcome : `${reply.outcome}: ${reply.reason}`;
  };
  const operator = async (operation: AskOperation) => {
    const sent: ServerMessage[] = [];
    assert.equal(asks.kind, "handler");
    const request = { type: "operator.ask.request", requestId: "operator", operation } as const;
    await asks.handle(request, { send: (reply: ServerMessage) => sent.push(reply), version: Number.MAX_SAFE_INTEGER, revoked: new AbortController().signal,
      operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER },
    } as unknown as RouterHandlerContext);
    const [reply] = sent;
    assert.ok(reply?.type === "operator.ask.result" && reply.result.kind === "director", JSON.stringify(reply));
    return reply.result;
  };
  /** A live agent that the director started and that has the role Orchestrator, unless told otherwise. */
  const crew = (name: string, extra: Extra = {}) => {
    const entry = agent(name, extra);
    roster.push(entry);
    const id = extra.id ?? name;
    if (extra.started !== false) identities.recordDirectorStart(entry.nodeId, `cairn-${id}`, DIRECTOR);
    if (extra.role !== false) identities.setRole(ref(id, entry.nodeId), "orchestrator");
    return entry;
  };
  const rename = (from: string, to: string) => {
    const at = roster.findIndex(entry => entry.message.agentName === from);
    roster[at] = { ...roster[at]!, message: { ...roster[at]!.message, name: to, agentName: to } };
  };
  const close = (name: string) => { roster.splice(roster.findIndex(entry => entry.message.agentName === name), 1); };
  const allow = () => operator({ action: "set-crew-repositories", repositories: [REPO] });
  return { identities, asks, send, operator, crew, rename, close, allow };
}

void test("a crew the director started in a listed repository is added, also when its role came later, and the config's names stay", { timeout }, async context => {
  const { identities, asks, send, crew, allow } = await host(context, ["configured-orch"]);
  crew("new-orch", { role: false, repo: "Trig-Point/Cairn" });
  await allow();
  assert.equal(await send("add", "new-orch"), "refused: the agent does not have the role Orchestrator");
  identities.setRole(ref("new-orch"), "orchestrator");
  assert.equal(await send("add", "new-orch"), "done");
  assert.equal(await send("add", "new-orch"), "done: already on the list");
  assert.deepEqual(asks.readDirectedCrews(), ["configured-orch", "new-orch"]);
});

void test("the director cannot add a crew it may not, and only the director can ask", { timeout }, async context => {
  const { asks, send, crew, allow } = await host(context);
  crew("by-hand", { started: false });
  crew("no-repo", { repo: null });
  crew("elsewhere-repo", { repo: "acme/other" });
  crew("far-orch", { node: "elsewhere" });
  crew("twin", { id: "twin-one" });
  crew("twin", { id: "twin-two" });
  await allow();
  const tick = "the operator can still tick the crew";
  for (const [name, reason] of [
    ["by-hand", "the director did not start this agent"],
    ["no-repo", `the agent has no verified repository; ${tick}`],
    ["elsewhere-repo", `acme/other is not on the repository list; ${tick}`],
    ["far-orch", "the agent's machine belongs to another crew"],
    ["twin", "more than one live agent has this name"],
    ["gone", "no live agent has this name"],
  ] as const) assert.equal(await send("add", name), `refused: ${reason}`, name);
  assert.equal(await send("add", "by-hand", "by-hand"), "refused: only the director named on the Operator asks page can do this");
  assert.deepEqual(asks.readDirectedCrews(), []);
});

void test("a crew the operator took off stays off, also after a rename or once it closed, until he ticks it", { timeout }, async context => {
  const { asks, send, operator, crew, rename, close, allow } = await host(context);
  crew("new-orch");
  crew("closed-orch");
  await allow();
  assert.equal(await send("add", "new-orch"), "done");
  assert.equal(await send("add", "closed-orch"), "done");
  close("closed-orch");
  const before = await operator({ action: "get-director" });
  assert.deepEqual(before.crewAdds?.map(({ crew: name, by }) => [name, by]), [["new-orch", "maple"], ["closed-orch", "maple"]]);
  await operator({ action: "set-directed", crew: "new-orch", directed: false });
  const after = await operator({ action: "set-directed", crew: "closed-orch", directed: false });
  assert.deepEqual([after.crewAdds, after.directed], [[], []]);
  const off = "refused: the operator took this crew off the list";
  assert.equal(await send("add", "new-orch"), off);
  rename("new-orch", "renamed-orch");
  assert.equal(await send("add", "renamed-orch"), off);
  crew("closed-orch", { id: "closed-again" });
  assert.equal(await send("add", "closed-orch"), off);
  await operator({ action: "set-directed", crew: "closed-orch", directed: true });
  assert.deepEqual(asks.readDirectedCrews(), ["closed-orch"]);
});

void test("a take-off covers every name of a renamed crew, and each live agent that holds the name", { timeout }, async context => {
  const { asks, send, operator, crew, rename, close, allow } = await host(context);
  crew("first-name");
  await allow();
  assert.equal(await send("add", "first-name"), "done");
  rename("first-name", "second-name");
  assert.equal(await send("add", "second-name"), "done");
  await operator({ action: "set-directed", crew: "second-name", directed: false });
  rename("second-name", "first-name");
  assert.deepEqual(asks.readDirectedCrews(), []);
  const off = "refused: the operator took this crew off the list";
  assert.equal(await send("add", "first-name"), off);

  crew("twin", { id: "twin-one" });
  crew("twin", { id: "twin-two" });
  await operator({ action: "set-directed", crew: "twin", directed: true });
  await operator({ action: "set-directed", crew: "twin", directed: false });
  rename("twin", "twin-renamed");
  assert.equal(await send("add", "twin-renamed"), off);
  close("twin");
  await operator({ action: "set-directed", crew: "twin-renamed", directed: true });
  assert.equal(await send("add", "twin-renamed"), "done: already on the list");
});

void test("the director takes off only the crews it added", { timeout }, async context => {
  const { asks, send, operator, crew, allow } = await host(context);
  crew("new-orch");
  await allow();
  await operator({ action: "set-directed", crew: "hand-orch", directed: true });
  assert.equal(await send("add", "new-orch"), "done");
  assert.equal(await send("remove", "hand-orch"), "refused: the operator added this crew");
  assert.equal(await send("remove", "new-orch"), "done");
  assert.equal(await send("remove", "new-orch"), "done: not on the list");
  assert.deepEqual(asks.readDirectedCrews(), ["hand-orch"]);
  assert.equal(await send("add", "new-orch"), "done", "the director's own removal is not a take-off");
});

void test("a new agent with the name of a crew the director added does not inherit it", { timeout }, async context => {
  const { asks, send, crew, close, allow } = await host(context);
  crew("new-orch");
  await allow();
  await send("add", "new-orch");
  close("new-orch");
  assert.deepEqual(asks.readDirectedCrews(), ["new-orch"], "a closed crew keeps its place");
  crew("new-orch", { id: "impostor", started: false });
  assert.deepEqual(asks.readDirectedCrews(), []);
});

void test("the repository list is empty at first and the page offers what the operator's own choices name", { timeout }, async context => {
  const { operator } = await host(context);
  const first = await operator({ action: "get-director" });
  assert.deepEqual([first.crewRepositories, first.knownRepositories], [[], []]);
  const ticked = await operator({ action: "set-directed", crew: "hand-orch", directed: true });
  assert.deepEqual([ticked.crewRepositories, ticked.knownRepositories], [[], [REPO]]);
});
