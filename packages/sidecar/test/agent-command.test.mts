import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentStateMessage, ServerMessage } from "@cairn/contract";

import { toolsReconnectedItemId } from "@cairn/connector";

import { agentCommandDisposition, type AgentCommandOptions } from "../src/agent-command.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";

const NODE = "laptop";
const agent = (name: string, parent?: string, role?: "orchestrator") => ({ nodeId: NODE, message: {
  type: "agent.state", nodeId: NODE, agentId: `agent-${name}`, occurrenceId: `occurrence-${name}`, name: `pane label of ${name}`, agentName: name, paneId: `pane-${name}`,
  agentKind: name === "codex-lane" ? "codex" : "claude", sessionId: `session-${name}`,
  ...(role === undefined ? {} : { role }),
  ...(parent === undefined ? {} : { parentRef: { kind: "session", node: NODE, value: JSON.stringify(["claude", `session-${parent}`]) } }),
} as unknown as AgentStateMessage });
// Named as ours are, with no saved role: an orchestrator is known by its name. "lead" alone has a saved one.
const ROSTER = [agent("cairn-director"), agent("lanes-orch"), agent("lor-x-m1", "lanes-orch"), agent("codex-lane", "lanes-orch"), agent("cai-orch"),
  agent("lor-z-m1", "cai-orch"), agent("x-orch"), agent("lor-y-m1"), agent("lor-y2-m1", "lor-y-m1"),
  agent("lead", undefined, "orchestrator"), agent("lor-w-m1", "lead")];
const ref = (name: string) => ({ kind: "session", node: NODE, value: JSON.stringify(["claude", `session-${name}`]) }) as const;
const DIRECTOR_REF = ref("cairn-director");

/** The stores open on each database. Windows refuses to remove a folder while one still holds its file. */
const openStores = new Map<string, SenderIdentityStore[]>();

type Setup = Readonly<{
  crews?: string[];
  holder?: Readonly<{ ownerId: string; epoch: number }>;
  reply?: (dispatch: () => boolean) => ServerMessage | Promise<ServerMessage>;
  proof?: unknown;
  path?: string;
  roster?: typeof ROSTER;
  offline?: boolean;
  inputUnconfirmed?: boolean;
  settled?: Promise<unknown>;
  nowMs?: () => number;
  wait?: () => Promise<void>;
}>;

async function host(context: test.TestContext, setup: Setup = {}) {
  let path = setup.path;
  if (path === undefined) {
    const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-agent-command-"));
    path = join(directory, "identity.sqlite");
    const stores: SenderIdentityStore[] = [];
    openStores.set(path, stores);
    context.after(async () => {
      for (const store of stores) store.close();
      await rm(directory, { recursive: true, force: true });
    });
  }
  const identities = new SenderIdentityStore({ path, readDesignatedDirector: () => ({ ref: DIRECTOR_REF, label: "director" }),
    nowMs: setup.nowMs, ...(setup.wait === undefined ? {} : { clock: { wait: setup.wait } }) });
  openStores.get(path)!.push(identities);
  const typed: unknown[] = [];
  const leases: string[] = [];
  const diagnosed: string[] = [];
  const options = {
    feed: {
      getRoster: () => setup.roster ?? ROSTER,
      inputUnconfirmedForAgent: () => setup.inputUnconfirmed === true,
      rosterTargets: () => ROSTER.map(({ message }) => ({ terminalId: `terminal-${message.agentName}`, occurrenceId: message.occurrenceId, sessionId: message.sessionId })),
    },
    identities,
    asks: { readDirectorDesignation: () => ({ ref: DIRECTOR_REF, label: "director" }), readDirectedCrews: () => setup.crews ?? [] },
    leases: {
      claim: (_key: unknown, _owner: unknown, _request: unknown, claim: { takeover?: boolean }) => {
        leases.push(claim.takeover === true ? "taken over" : "claimed");
        return { type: "lease.granted", epoch: 4 };
      },
      release: () => { leases.push("released"); },
    },
    holderOf: () => setup.holder,
    holdsOperatorView: (ownerId: string) => ownerId === "web-view",
    input: { handleClientMessage: async (...args: unknown[]) => {
      const dispatch = args[9] as { canDispatch: () => boolean; expectedTerminalId: string; idleEmpty: { onMark(mark: number): void } };
      typed.push({ message: args[0], terminal: dispatch.expectedTerminalId });
      const answer = await (setup.reply ?? (() => ({ type: "prompt.delivered", requestId: "r", sessionId: "s", epoch: 4 })))(dispatch.canDispatch);
      if (answer.type === "prompt.delivered") dispatch.idleEmpty.onMark(17);
      return answer;
    } },
    authority: { dispatch: () => ({ kind: "dispatched", settled: setup.settled ?? Promise.resolve({ settlement: setup.proof ?? { outcome: "ok", result: { state: "done", entryId: "entry" } } }) }) },
    capabilitiesFor: () => setup.offline === true ? [] : ["agent.command.proof"],
    isConnected: () => setup.offline !== true,
    diagnostics: (error: unknown) => { diagnosed.push((error as Error).message); },
  } as unknown as AgentCommandOptions;
  const disposition = agentCommandDisposition(options);
  const send = async (from: string, to: string, requestId = "send-1", pane = `pane-${from}`, occurrenceId = `occurrence-${to}`) => {
    const sent: ServerMessage[] = [];
    assert.equal(disposition.kind, "handler");
    if (disposition.kind === "handler") {
      await disposition.handle({ type: "agent.command.request", requestId, nodeId: NODE, occurrenceId,
        command: "reconnect-tools", senderRef: { kind: "pane", value: pane } },
      { laneNodeId: NODE, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true, send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
    }
    const [reply] = sent;
    assert.ok(reply?.type === "agent.command.result");
    return reply.reason === undefined ? reply.outcome : `${reply.outcome}: ${reply.reason}`;
  };
  return { send, typed, leases, path, diagnosed, identities };
}

const NOT_DIRECTED = "refused: you do not direct this agent";

void test("an orchestrator commands its own lane, and the host writes the text and pins the terminal", async context => {
  const { send, typed, leases, path } = await host(context);
  assert.equal(await send("lanes-orch", "lor-x-m1"), "done");
  assert.deepEqual(typed, [{ terminal: "terminal-lor-x-m1", message: { type: "session.prompt", requestId: "send-1", nodeId: NODE,
    sessionId: "session-lor-x-m1", occurrenceId: "occurrence-lor-x-m1", epoch: 4, prompt: "/mcp reconnect cairn-corpus" } }]);
  assert.deepEqual(leases, ["claimed", "released"]);
  assert.equal(await send("lead", "lor-w-m1", "send-2"), "done", "a saved role on an agent whose name says nothing");
  const db = new DatabaseSync(path, { readOnly: true });
  const saved = (JSON.parse(String(db.prepare("SELECT sender_json FROM agent_commands WHERE request_id = 'send-1'").get()!.sender_json)) as { sender: unknown }).sender;
  db.close();
  assert.deepEqual(saved, { kind: "orchestrator", relation: "your", name: "lanes-orch", machine: NODE });
});

void test("an agent the sender does not direct is refused with one line and nothing is typed", async context => {
  for (const [from, to, crews] of [
    ["lanes-orch", "lor-z-m1", []],
    ["x-orch", "lor-x-m1", []],
    ["lor-y-m1", "lor-y2-m1", []],
    ["lor-x-m1", "x-orch", []],
    ["cairn-director", "lor-x-m1", []],
    ["cairn-director", "lor-y2-m1", ["lor-y-m1"]],
    ["cairn-director", "lor-z-m1", ["lanes-orch"]],
  ] as const) {
    const { send, typed } = await host(context, { crews: [...crews] });
    assert.equal(await send(from, to), NOT_DIRECTED, `${from} to ${to}`);
    assert.deepEqual(typed, []);
  }
  const { send, typed } = await host(context);
  assert.equal(await send("lanes-orch", "lor-x-m1", "send-1", "pane-elsewhere"), "refused: your pane does not hold exactly one agent");
  assert.equal(await send("lanes-orch", "codex-lane"), "refused: codex has no reconnect command; start a new session");
  assert.deepEqual(typed, []);
});

void test("the director commands a ticked crew's orchestrator and the agents under it", async context => {
  const { send } = await host(context, { crews: ["lanes-orch"] });
  assert.equal(await send("cairn-director", "lanes-orch", "send-1"), "done");
  assert.equal(await send("cairn-director", "lor-x-m1", "send-2"), "done");
});

void test("permission is asked again at dispatch, and a sender who lost it is refused by name", async context => {
  const crews = ["lanes-orch"];
  const { send } = await host(context, { crews, reply: dispatch => {
    crews.length = 0;
    return dispatch() ? { type: "error", requestId: "send-1", code: "internal", message: "typed" }
      : { type: "error", requestId: "send-1", code: "operator-session-required", message: "unknown input state" };
  } });
  assert.equal(await send("cairn-director", "lor-x-m1"), NOT_DIRECTED);
});

void test("a lease another sender holds refuses at once, and only the operator's web view is moved aside", async context => {
  const held = await host(context, { holder: { ownerId: "report", epoch: 2 } });
  assert.equal(await held.send("lanes-orch", "lor-x-m1"), "refused: another sender is typing to this agent");
  assert.deepEqual(held.typed, []);
  const viewed = await host(context, { holder: { ownerId: "web-view", epoch: 2 } });
  assert.equal(await viewed.send("lanes-orch", "lor-x-m1"), "done");
  assert.deepEqual(viewed.leases, ["taken over", "released"]);
});

void test("a command refuses an unconfirmed idle pane before claiming input", async context => {
  const hostCommand = await host(context, { inputUnconfirmed: true });
  assert.equal(await hostCommand.send("lanes-orch", "lor-x-m1"), "refused: Agent input is unknown");
  assert.deepEqual([hostCommand.leases, hostCommand.typed], [[], []]);
});

void test("only an answer given before any key reads as refused; a lost one and a missing proof are not confirmed", async context => {
  const refusal = (code: "operator-session-required" | "delivery-unconfirmed") =>
    () => ({ type: "error", requestId: "send-1", code, message: "why" } as ServerMessage);
  const noOutput = "not-confirmed: no output in time; the text may still be in the input box, or went out with what the operator typed";
  for (const [setup, answer] of [
    [{ reply: refusal("operator-session-required") }, "refused: why"],
    [{ reply: refusal("delivery-unconfirmed") }, "not-confirmed: why"],
    [{ proof: { outcome: "unknown", cause: "deadline" } }, noOutput],
    [{ proof: { outcome: "ok", result: { state: "not-confirmed" } } }, noOutput],
    [{ proof: { outcome: "ok", result: { state: "not-confirmed", reason: "Couldn't reconnect to cairn-corpus" } } }, "not-confirmed: Couldn't reconnect to cairn-corpus"],
  ] as const) {
    const { send, leases, diagnosed } = await host(context, setup);
    assert.equal(await send("lanes-orch", "lor-x-m1"), answer);
    assert.deepEqual(diagnosed, "proof" in setup && setup.proof.outcome !== "ok" ? ["Agent command proof failed"] : []);
    assert.deepEqual(leases, ["claimed", "released"]);
  }
});

void test("a repeated send ID types nothing and gives the first answer, whatever has changed since", async context => {
  const crews = ["lanes-orch"];
  const first = await host(context, { crews });
  assert.equal(await first.send("cairn-director", "lor-x-m1"), "done");
  crews.length = 0;
  assert.equal(await first.send("cairn-director", "lor-x-m1"), "done", "the crew was unticked");
  assert.equal(first.typed.length, 1);
  const moved = ROSTER.map(entry => ({ ...entry, message: { ...entry.message, occurrenceId: `${entry.message.occurrenceId}-again`,
    agentName: entry.message.agentName === "cairn-director" ? "renamed" : entry.message.agentName } }));
  for (const [change, setup] of [["a host restart", {}], ["new roster rows and a renamed caller", { roster: moved }],
    ["an empty roster", { roster: [] }], ["a machine that left", { offline: true }]] as const) {
    const later = await host(context, { path: first.path, ...setup });
    assert.equal(await later.send("cairn-director", "lor-x-m1"), "done", change);
    assert.equal(await later.send("cairn-director", "lor-x-m1", "send-1", "pane-elsewhere"), "not-confirmed: this send ID was sent from another pane", change);
    assert.deepEqual(later.typed, []);
  }
  const offline = await host(context, { path: first.path, offline: true });
  assert.equal(await offline.send("lanes-orch", "lor-x-m1", "send-2"), "refused: that machine is not connected");
  offline.identities.beginAgentCommand({ requestId: "send-3", command: "reconnect-tools", nodeId: NODE, occurrenceId: "occurrence-lor-x-m1",
    caller: { nodeId: NODE, paneId: "pane-lanes-orch", sender: { kind: "orchestrator" } } });
  assert.equal(await offline.send("lanes-orch", "lor-x-m1", "send-3"), "not-confirmed: no answer was recorded for this send");
  assert.deepEqual(offline.typed, []);
});

void test("a send ID never answers done for another agent or a restarted one", async context => {
  const { send, typed } = await host(context);
  assert.equal(await send("lanes-orch", "lor-x-m1"), "done");
  const other = "not-confirmed: this send ID was sent to another agent, or before this one restarted";
  assert.equal(await send("lanes-orch", "codex-lane"), other);
  assert.equal(await send("lanes-orch", "lor-x-m1", "send-1", "pane-lanes-orch", "occurrence-restarted"), other);
  assert.equal(await send("lanes-orch", "lor-x-m1", "send-1", "pane-lanes-orch", "not-listed"), "done");
  assert.equal(typed.length, 1);
});

void test("an agent whose parent links are unavailable is not followed to its parent", async context => {
  const roster = ROSTER.map(entry => (entry.message.agentName === "lor-x-m1"
    ? { ...entry, message: { ...entry.message, parentLinksUnavailable: true } } : entry));
  const { send, typed } = await host(context, { roster, crews: ["lanes-orch"] });
  assert.equal(await send("lanes-orch", "lor-x-m1"), NOT_DIRECTED);
  assert.equal(await send("cairn-director", "lor-x-m1", "send-2"), NOT_DIRECTED);
  assert.deepEqual(typed, []);
});

let deliveries = 0;
/** The notice on the next sender line typed into a lane, and that delivery's ID. */
function deliver(identities: SenderIdentityStore, to = "lor-x-m1") {
  const deliveryId = String(++deliveries).padStart(16, "0");
  assert.equal(identities.recordDelivery({ deliveryId, nodeId: NODE, sessionId: `session-${to}`, sender: { kind: "operator", via: "web" } }), "recorded");
  return { deliveryId, notice: identities.toolsNotice(deliveryId) };
}

void test("the next sender line tells the agent once after done and after not confirmed, and not after refused", async context => {
  for (const [setup, notice] of [
    [{}, { by: "lanes-orch", confirmed: true }],
    [{ proof: { outcome: "ok", result: { state: "not-confirmed" } } }, { by: "lanes-orch", confirmed: false }],
    [{ reply: () => ({ type: "error", requestId: "send-1", code: "operator-session-required", message: "why" } as ServerMessage) }, undefined],
  ] as const) {
    const { send, path } = await host(context, setup);
    await send("lanes-orch", "lor-x-m1");
    const restarted = await host(context, { path });
    assert.equal(deliver(restarted.identities, "codex-lane").notice, undefined, "another session");
    assert.deepEqual(deliver(restarted.identities).notice, notice);
    assert.equal(deliver(restarted.identities).notice, undefined);
  }
});

void test("a delivery that typed nothing gives the notice back, only the newest of two is told, and an old one is dropped", async context => {
  let now = Date.parse("2026-12-24T12:00:00.000Z");
  const { send, identities } = await host(context, { nowMs: () => now, crews: ["lanes-orch"] });
  await send("lanes-orch", "lor-x-m1");
  const failed = deliver(identities);
  identities.deleteDelivery(failed.deliveryId);
  assert.deepEqual(deliver(identities).notice, failed.notice);
  await send("lanes-orch", "lor-x-m1", "send-2");
  await send("cairn-director", "lor-x-m1", "send-3");
  assert.equal(deliver(identities).notice?.by, "cairn-director");
  assert.equal(deliver(identities).notice, undefined);
  await send("lanes-orch", "lor-x-m1", "send-4");
  now += 60 * 60 * 1_000 + 1;
  assert.equal(deliver(identities).notice, undefined);
});

void test("of two waiting commands the one begun last is told, also when it finishes first", async context => {
  const { identities } = await host(context);
  const target = { nodeId: NODE, sessionId: "session-lor-x-m1" };
  for (const [requestId, name] of [["older", "lanes-orch"], ["newer", "cairn-director"]] as const) {
    identities.beginAgentCommand({ requestId, command: "reconnect-tools", nodeId: NODE, occurrenceId: "occurrence-lor-x-m1",
      caller: { nodeId: NODE, paneId: `pane-${name}`, sender: { kind: "orchestrator", name } } });
  }
  identities.finishAgentCommand("newer", { outcome: "done" }, "entry-newer", target);
  identities.finishAgentCommand("older", { outcome: "done" }, "entry-older", target);
  assert.equal(deliver(identities).notice?.by, "cairn-director");
});

const reconnect = (entryId: string) => ({ kind: "divider", reason: "tools-reconnected", itemId: toolsReconnectedItemId(entryId), revision: 0, recordedAt: null }) as const;
const senderNames = (identities: SenderIdentityStore, ...items: ReturnType<typeof reconnect>[]) =>
  identities.annotateTranscriptItems(NODE, "session-lor-x-m1", items, "after").map(item => (item.kind === "divider" ? item.sender?.name : "not a divider"));

void test("the chat's reconnect row names the agent that sent it, and the operator's own names nobody", async context => {
  const { send, identities } = await host(context);
  await send("lanes-orch", "lor-x-m1");
  assert.deepEqual(senderNames(identities, reconnect("entry"), reconnect("typed-by-the-operator")), ["lanes-orch", undefined]);
});

void test("a page read while the command runs waits for its sender, at most the wait, and no other page waits", async context => {
  let settle!: (value: unknown) => void;
  let dispatched!: () => void;
  const proving = new Promise<void>(resolve => { dispatched = resolve; });
  const settled = new Promise<unknown>(resolve => { settle = resolve; });
  const ends: (() => void)[] = [];
  const { send, identities } = await host(context, {
    wait: () => new Promise<void>(resolve => { ends.push(resolve); }),
    settled: { then: (...args: Parameters<Promise<unknown>["then"]>) => { dispatched(); return settled.then(...args); } } as Promise<unknown>,
  });
  const waitFor = (entryId: string, session = "session-lor-x-m1") => identities.awaitCommandSenders(NODE, session, [reconnect(entryId)]);
  assert.equal(waitFor("entry"), undefined, "no command is running");
  const answer = send("lanes-orch", "lor-x-m1");
  await proving;
  assert.equal(identities.awaitCommandSenders(NODE, "session-lor-x-m1", []), undefined);
  assert.equal(waitFor("entry", "session-codex-lane"), undefined);
  const gaveUp = waitFor("entry");
  assert.ok(gaveUp);
  ends[0]!();
  await gaveUp;
  assert.deepEqual(senderNames(identities, reconnect("entry")), [undefined]);
  const saved = waitFor("entry");
  settle({ settlement: { outcome: "ok", result: { state: "done", entryId: "entry" } } });
  await saved;
  assert.deepEqual(senderNames(identities, reconnect("entry")), ["lanes-orch"]);
  assert.equal(await answer, "done");
  assert.equal(waitFor("another"), undefined);
});
