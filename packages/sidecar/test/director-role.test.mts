import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentSpawnedMessage, AgentStateMessage, ServerMessage } from "@cairn/contract";
import { roleGuideLine } from "@cairn/contract/guides";

import { directorRoleDisposition, directorStarts, operatorStartRole } from "../src/director-role.ts";
import type { NoticeReceipts, NoticeTarget } from "../src/router/report-prompts.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { createAgentRolesDisposition, createRoleGuideNotifier, SenderIdentityStore, type RoleChangeEvent } from "../src/sender-identity.ts";
import { TEST_OPERATOR_ACCESS, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const NODE = "laptop";
const timeout = TEST_HANG_CEILING_MILLISECONDS;
const agent = (name: string, bound = true) => ({ nodeId: NODE, message: {
  type: "agent.state", nodeId: NODE, agentId: `agent-${name}`, occurrenceId: `occurrence-${name}`, name, agentName: name, paneId: `pane-${name}`,
  agentKind: "claude", sessionId: `session-${name}`, ...(bound ? { cairnAgentId: `cairn-${name}`, cairnAgentIdStatus: "bound" } : {}),
} as unknown as AgentStateMessage });
const cairn = (name: string) => ({ kind: "cairn", node: NODE, value: `cairn-${name}` }) as const;
const session = (name: string) => ({ kind: "session", node: NODE, value: JSON.stringify(["claude", `session-${name}`]) }) as const;
const DIRECTOR = { ref: cairn("maple"), name: "maple" };
const ROSTER = [agent("maple"), agent("a-lane"), agent("x-orch"), agent("old-director"), agent("fresh")];

async function host(context: test.TestContext, prepare?: (path: string) => void) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-director-role-"));
  const path = join(directory, "identity.sqlite");
  prepare?.(path);
  const identities = new SenderIdentityStore({ path });
  context.after(async () => { identities.close(); await rm(directory, { recursive: true, force: true }); });
  const roster = [...ROSTER];
  let published = 0;
  const errors: string[] = [];
  const options = { feed: { getRoster: () => roster }, identities,
    asks: { readDirectorDesignation: () => ({ ref: DIRECTOR.ref, label: DIRECTOR.name, updatedAt: "2026-12-27T00:00:00.000Z" }) },
    published: () => { published += 1; }, onError: (error: Error) => { errors.push(error.message); } };
  const disposition = directorRoleDisposition(options);
  const send = async (from: string, action: "set" | "clear", to: string) => {
    const sent: ServerMessage[] = [];
    assert.equal(disposition.kind, "handler");
    if (disposition.kind === "handler") {
      await disposition.handle({ type: "director.role.request", requestId: "request", paneId: `pane-${from}`,
        operation: { action, nodeId: NODE, occurrenceId: `occurrence-${to}` } },
      { laneNodeId: NODE, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
        send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
    }
    const [reply] = sent;
    assert.ok(reply?.type === "director.role.result");
    return reply.reason === undefined ? reply.outcome : `${reply.outcome}: ${reply.reason}`;
  };
  const rows = () => identities.listRoles().map(({ ref, role, setByDirector }) => [ref.value, role, setByDirector?.name ?? "operator"]);
  return { identities, roster, send, rows, errors, path, starts: directorStarts(options), published: () => published };
}

void test("the named director gives an agent the role Orchestrator and takes it back, and open pages are told", { timeout }, async context => {
  const { identities, send, rows, published } = await host(context);
  assert.equal(await send("maple", "set", "a-lane"), "done");
  assert.deepEqual(rows(), [["cairn-a-lane", "orchestrator", "maple"]]);
  assert.equal(identities.roleForRef(cairn("a-lane"), { explicitOnly: true }), "orchestrator", "the director inbox reads this");
  assert.equal(await send("maple", "clear", "a-lane"), "done");
  assert.equal(await send("maple", "clear", "a-lane"), "done: no role to take back");
  assert.deepEqual([rows(), published()], [[], 2]);
});

void test("a lane, an orchestrator, a stored director and the director itself cannot write the role", { timeout }, async context => {
  const { identities, send, rows } = await host(context);
  identities.setRole(cairn("x-orch"), "orchestrator");
  identities.setRole(cairn("old-director"), "director");
  const before = rows();
  const notDirector = "refused: only the director named on the Operator asks page can do this";
  for (const caller of ["a-lane", "x-orch", "old-director"]) assert.equal(await send(caller, "set", "fresh"), notDirector, caller);
  assert.equal(await send("maple", "set", "maple"), "refused: the director cannot set its own role");
  assert.equal(await send("maple", "clear", "maple"), "refused: the director cannot set its own role");
  assert.deepEqual(rows(), before);
});

void test("the operator's Lane under the session blocks the director after the Cairn ID is bound, until Use name", { timeout }, async context => {
  const { identities, send, rows } = await host(context);
  identities.setRole(session("a-lane"), "lane");
  assert.equal(await send("maple", "set", "a-lane"), "refused: the operator set this role");
  assert.equal(await send("maple", "clear", "a-lane"), "refused: the operator set this role");
  assert.deepEqual(rows(), [["[\"claude\",\"session-a-lane\"]", "lane", "operator"]]);
  identities.clearRole(session("a-lane"));
  assert.equal(await send("maple", "set", "a-lane"), "done");
});

void test("the operator's choice drops the director's role under the agent's other ref", { timeout }, async context => {
  const { identities, roster, send, rows } = await host(context);
  roster[1] = agent("a-lane", false);
  assert.equal(await send("maple", "set", "a-lane"), "done");
  roster[1] = agent("a-lane");
  const operator = { operatorAccess: TEST_OPERATOR_ACCESS, inputOrigin: "operator", revoked: new AbortController().signal, send: () => undefined };
  const roles = createAgentRolesDisposition(identities, () => roster);
  assert.equal(roles.disposition.kind, "handler");
  if (roles.disposition.kind === "handler") {
    await roles.disposition.handle({ type: "agent.roles.request", requestId: "operator", operation: { action: "set", ref: cairn("a-lane"), role: "lane" } },
      operator as unknown as RouterHandlerContext);
  }
  assert.deepEqual(rows(), [["cairn-a-lane", "lane", "operator"]]);
});

void test("a store from before opens with its roles as the operator's", { timeout }, async context => {
  const { send, rows } = await host(context, path => {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE agent_roles (ref_key TEXT PRIMARY KEY, ref_json TEXT NOT NULL, role TEXT NOT NULL, updated_at TEXT NOT NULL)");
    db.prepare("INSERT INTO agent_roles VALUES (?, ?, 'lane', '2026-12-01T00:00:00.000Z')")
      .run(`${NODE}::cairn:cairn-a-lane`, JSON.stringify(cairn("a-lane")));
    db.close();
  });
  assert.deepEqual(rows(), [["cairn-a-lane", "lane", "operator"]]);
  assert.equal(await send("maple", "set", "a-lane"), "refused: the operator set this role");
});

void test("the director cannot set a role while the agent's ID is unconfirmed", { timeout }, async context => {
  const { identities, roster, send, rows } = await host(context);
  identities.setRole(cairn("a-lane"), "lane");
  const { nodeId, message } = agent("a-lane");
  roster[1] = { nodeId, message: { ...message, sessionId: "session-new", cairnAgentIdStatus: "unproven" } };
  assert.equal(await send("maple", "set", "a-lane"), "refused: the agent's ID is not confirmed yet, try again");
  assert.deepEqual(rows(), [["cairn-a-lane", "lane", "operator"]]);
});

void test("a later write that keeps set_by ends the director's mark", { timeout }, async context => {
  const { send, rows, path } = await host(context);
  assert.equal(await send("maple", "set", "a-lane"), "done");
  const db = new DatabaseSync(path);
  db.exec("UPDATE agent_roles SET role = 'lane', updated_at = '2030-01-01T00:00:00.000Z'");
  db.close();
  assert.deepEqual(rows(), [["cairn-a-lane", "lane", "operator"]]);
  assert.equal(await send("maple", "set", "a-lane"), "refused: the operator set this role");
});

const started = (name: string, status = "recorded") => ({ type: "agent.spawned", nodeId: NODE, occurrenceId: `occurrence-${name}`,
  cairnAgentId: `cairn-${name}`, cairnAgentIdStatus: status }) as unknown as AgentSpawnedMessage;

void test("a director's start is kept under its recorded Cairn ID, with the role only when asked for", { timeout }, async context => {
  const { identities, starts, rows } = await host(context);
  assert.equal(starts.record(started("plain"), DIRECTOR, false), undefined);
  assert.equal(starts.record(started("new-orch"), DIRECTOR, true), "set");
  assert.deepEqual([identities.startedByDirector(NODE, "cairn-plain"), identities.startedByDirector(NODE, "cairn-new-orch")], [true, true]);
  assert.deepEqual(rows(), [["cairn-new-orch", "orchestrator", "maple"]]);
});

void test("an operator role set between a start and its role row stays", { timeout }, async context => {
  const { identities, starts, rows } = await host(context);
  identities.setRole(session("fresh"), "lane");
  assert.equal(starts.record(started("fresh"), DIRECTOR, true), "not-set");
  assert.deepEqual(rows(), [["[\"claude\",\"session-fresh\"]", "lane", "operator"]]);
});

void test("a start with no recorded Cairn ID keeps nothing and says the role is not set", { timeout }, async context => {
  const { identities, starts, rows, errors } = await host(context);
  assert.equal(starts.record(started("fresh", "unrecorded"), DIRECTOR, true), "not-set");
  assert.deepEqual([rows(), identities.startedByDirector(NODE, "cairn-fresh"), errors.length], [[], false, 1]);
});

void test("director role set sends one orchestrator guide notice to the right agent, ignores repeats, refusals, clears and starts, and keeps the role on notice failure", { timeout }, async context => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-director-notice-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  context.after(async () => { identities.close(); await rm(directory, { recursive: true, force: true }); });
  const roster = [
    agent("maple"),
    agent("a-lane", false),
    agent("operator-lane"),
    agent("fresh"),
    { nodeId: NODE, message: { ...agent("sessionless").message, sessionId: null } as unknown as AgentStateMessage },
  ];
  const notices: Array<Readonly<{ target: NoticeTarget; text: string }>> = [];
  const diagnostics: string[] = [];
  const errors: string[] = [];
  let failMode: "ok" | "not-written" | "throw" = "ok";
  const notifier = createRoleGuideNotifier({
    identities,
    roster: () => roster,
    reports: {
      submitNotice: (target, text, receipts?: NoticeReceipts) => {
        if (failMode === "throw") throw new Error("queue unavailable");
        notices.push({ target, text });
        if (failMode === "ok") { receipts?.written(); receipts?.settled("written"); }
        else receipts?.settled("not-written");
      },
    },
    diagnostics: (message) => { diagnostics.push(message); },
  });
  const baseOptions = {
    feed: { getRoster: () => roster },
    identities,
    asks: { readDirectorDesignation: () => ({ ref: DIRECTOR.ref, label: DIRECTOR.name, updatedAt: "2026-12-27T00:00:00.000Z" }) },
    published: () => undefined,
    onError: (error: Error) => { errors.push(error.message); },
  };
  const disposition = directorRoleDisposition({ ...baseOptions, onRoleChanged: (event) => notifier.onRoleChanged(event) });
  const send = async (from: string, action: "set" | "clear", to: string) => {
    const sent: ServerMessage[] = [];
    if (disposition.kind === "handler") {
      await disposition.handle({ type: "director.role.request", requestId: "req", paneId: `pane-${from}`,
        operation: { action, nodeId: NODE, occurrenceId: `occurrence-${to}` } },
      { laneNodeId: NODE, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
        send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
    }
    const [reply] = sent;
    assert.ok(reply?.type === "director.role.result");
    return reply.outcome;
  };

  // First set sends one notice to the exact target; repeat and repeat under the other ID after Cairn ID binds send nothing.
  assert.equal(await send("maple", "set", "a-lane"), "done");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0], {
    target: { nodeId: NODE, sessionId: "session-a-lane", occurrenceId: "occurrence-a-lane" },
    text: roleGuideLine("orchestrator", { name: "a-lane", nodeId: NODE })!,
  });
  assert.equal(await send("maple", "set", "a-lane"), "done");
  roster[1] = agent("a-lane", true);
  assert.equal(await send("maple", "set", "a-lane"), "done");
  assert.equal(notices.length, 1);

  // Refusals (operator-set Lane, non-director, self) and clear send nothing.
  identities.setRole(cairn("operator-lane"), "lane");
  assert.equal(await send("maple", "set", "operator-lane"), "refused");
  assert.equal(await send("a-lane", "set", "fresh"), "refused");
  assert.equal(await send("maple", "set", "maple"), "refused");
  assert.equal(await send("maple", "clear", "a-lane"), "done");
  assert.equal(notices.length, 1);

  // Agent with bound Cairn ID and no session yet saves the role and logs one diagnostic line.
  assert.equal(await send("maple", "set", "sessionless"), "done");
  assert.equal(identities.roleForRef(cairn("sessionless")), "orchestrator");
  assert.equal(notices.length, 1);
  assert.equal(diagnostics.length, 1);

  // Failed or throwing notice logs to diagnostics and never undoes or refuses the role change.
  failMode = "not-written";
  assert.equal(await send("maple", "set", "fresh"), "done");
  assert.equal(identities.roleForRef(cairn("fresh")), "orchestrator");
  assert.equal(notices.length, 2);
  assert.equal(diagnostics.length, 2);
  failMode = "throw";
  assert.equal(await send("maple", "set", "fresh"), "done");
  assert.equal(identities.roleForRef(cairn("fresh")), "orchestrator");
  assert.equal(diagnostics.length, 3);
  assert.equal(errors.length, 0);
  // A throwing submitNotice kept the retry mark so a later pick succeeds.
  failMode = "ok";
  assert.equal(await send("maple", "set", "fresh"), "done");
  assert.equal(notices.length, 3);

  // Starts (directorStarts and operatorStartRole) never notify even when wired with onRoleChanged.
  const startEvents: RoleChangeEvent[] = [];
  const startOptions = { ...baseOptions, onRoleChanged: (event: RoleChangeEvent) => { startEvents.push(event); notifier.onRoleChanged(event); } };
  const starts = directorStarts(startOptions);
  assert.equal(starts.record(started("new-orch"), DIRECTOR, true), "set");
  const startRole = operatorStartRole(startOptions);
  startRole.minted(NODE, "cairn-op-orch");
  startRole.started(started("op-started"));
  assert.deepEqual(startEvents, []);
  assert.equal(notices.length, 3);
});
