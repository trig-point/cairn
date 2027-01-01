import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AgentSpawnMessage, AgentStateMessage, ServerMessage } from "@cairn/contract";

import { SpawnHandler } from "../src/spawn/index.ts";
import { pinnedWorkspace } from "./pinned-workspace.mts";
import { identityHarness, IDENTITY_NODE_ID, latestState, until, type IdentityHarness } from "./cairn-agent-id-harness.mts";

const workspace = await pinnedWorkspace();
after(() => workspace.dispose());
const REQUESTER = { ownerId: "bypass-owner" };

function spawnMessage(
  kind: "claude" | "codex",
  name: string,
  permissionMode?: "default" | "bypass",
): AgentSpawnMessage {
  return {
    type: "agent.spawn",
    requestId: `spawn-${name}`,
    nodeId: IDENTITY_NODE_ID,
    name,
    kind,
    workingDirectory: workspace.workingDirectory,
    parentAgentId: null,
    ...(permissionMode === undefined ? {} : { permissionMode }),
  };
}

function handlerFor(harness: IdentityHarness): SpawnHandler {
  return new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 30_000,
    readinessTimeoutMs: 20_000,
    daemonCallTimeoutMs: 10_000,
    bypassFor: (nodeId) => harness.bypassFor(nodeId),
  });
}

async function withHarness(
  allowBypass: boolean | undefined,
  run: (harness: IdentityHarness) => Promise<void>,
  recordFails?: Error,
): Promise<void> {
  const harness = await identityHarness({
    ...(allowBypass === undefined ? {} : { allowBypass }),
    ...(recordFails === undefined ? {} : { recordFails }),
  });
  try {
    await run(harness);
  } finally {
    await harness.stop();
  }
}

function spawnedPane(message: ServerMessage): string {
  assert.equal(message.type, "agent.spawned", JSON.stringify(message));
  return message.type === "agent.spawned" ? message.paneId : "";
}

void test("a checked spawn launches each CLI in bypass and marks it once its launch session lists, even for a later subscriber", async () => {
  await withHarness(true, async (harness) => {
    assert.equal(harness.bypassFor(IDENTITY_NODE_ID), "allowed");
    const handler = handlerFor(harness);
    const claude = await handler.handleClientMessage(spawnMessage("claude", "bypass-claude", "bypass"), REQUESTER);
    const codex = await handler.handleClientMessage(spawnMessage("codex", "bypass-codex", "bypass"), REQUESTER);
    assert.equal(claude.type === "agent.spawned" ? claude.permissionMode : undefined, "bypass");

    const [claudeArgs, codexArgs] = harness.world.startArgs;
    assert.ok(claudeArgs?.includes("--dangerously-skip-permissions"));
    assert.equal(claudeArgs?.includes("--permission-mode"), false);
    assert.equal(codexArgs?.[0], "resume");
    assert.ok(codexArgs?.includes("--dangerously-bypass-approvals-and-sandbox"));

    const claudePane = spawnedPane(claude);
    const codexPane = spawnedPane(codex);
    await until(() => latestState(harness.states, claudePane)?.permissionMode === "bypass", "the Bypass mark on agent.state");
    // Codex lists its thread only from its first turn, so its mark starts there.
    await until(() => latestState(harness.states, codexPane) !== undefined, "the Codex agent's state");
    assert.equal(latestState(harness.states, codexPane)?.permissionMode, undefined);
    harness.world.firstTurn(codexPane);
    await until(() => latestState(harness.states, codexPane)?.permissionMode === "bypass", "the Codex mark after its first turn");

    const replayed: AgentStateMessage[] = [];
    const unsubscribe = harness.consumer.subscribe((message) => {
      const body = "message" in message ? message.message : message;
      if (typeof body === "object" && body !== null && "type" in body && body.type === "agent.state") {
        replayed.push(body);
      }
    });
    try {
      await until(() => latestState(replayed, claudePane)?.permissionMode === "bypass", "the mark replayed to a new subscriber");
      assert.equal(latestState(replayed, codexPane)?.permissionMode, "bypass");
    } finally {
      unsubscribe();
    }
  });
});

void test("an unchecked spawn carries no bypass flag and no mark", async () => {
  await withHarness(true, async (harness) => {
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "plain-claude"), REQUESTER);
    const pane = spawnedPane(response);
    assert.equal(response.type === "agent.spawned" ? response.permissionMode : "absent", undefined);
    const args = harness.world.startArgs[0] ?? [];
    assert.equal(args.some((arg) => arg.includes("bypass") || arg.includes("dangerously")), false, args.join(" "));
    await until(() => latestState(harness.states, pane) !== undefined, "the agent's state");
    assert.equal(latestState(harness.states, pane)?.permissionMode, undefined);
  });
});

void test("a machine whose config leaves allowBypass unset refuses a checked spawn and launches nothing", async () => {
  await withHarness(undefined, async (harness) => {
    assert.equal(harness.bypassFor(IDENTITY_NODE_ID), "not-allowed");
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "refused-claude", "bypass"), REQUESTER);
    assert.equal(response.type === "error" ? response.message : response.type, `Bypass is not allowed on ${IDENTITY_NODE_ID}.`);
    assert.deepEqual(harness.world.startArgs, []);
  });
});

function stateReplay(harness: IdentityHarness): Readonly<{ states: AgentStateMessage[]; stop: () => void }> {
  const states: AgentStateMessage[] = [];
  const stop = harness.consumer.subscribe((message) => {
    const body = "message" in message ? message.message : message;
    if (typeof body === "object" && body !== null && "type" in body && body.type === "agent.state") {
      states.push(body);
    }
  });
  return { states, stop };
}

void test("a bypass launch whose record cannot be written is refused, closes its empty pane and launches nothing", async () => {
  const denied = Object.assign(new Error("EACCES: permission denied, rename '/state/agent-identities.json'"), {
    code: "EACCES",
    syscall: "rename",
  });
  await withHarness(true, async (harness) => {
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "unrecorded-claude", "bypass"), REQUESTER);
    assert.equal(response.type, "error", JSON.stringify(response));
    assert.deepEqual(harness.world.startArgs, []);
    await until(() => harness.world.methods.includes("pane.close"), "the empty pane closing");
  }, denied);
});

const CLEARED_SESSION = "8f8a9d5e-2b1c-4e3f-9a7b-6c5d4e3f2a1b";

/** Publishes a list each turn until the condition holds, under the harness's one hang ceiling. */
async function untilListed(harness: IdentityHarness, condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const ceiling = Date.now() + 60_000;
  while (Date.now() < ceiling) {
    if (await condition()) {
      return;
    }
    harness.world.publish();
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A bypass Claude agent, marked, with its launch process recorded. */
async function recordedBypassClaude(harness: IdentityHarness): Promise<Readonly<{ pane: string; session: string }>> {
  const pane = spawnedPane(await handlerFor(harness).handleClientMessage(spawnMessage("claude", "bypass-claude", "bypass"), REQUESTER));
  await until(() => latestState(harness.states, pane)?.permissionMode === "bypass", "the Bypass mark");
  await untilListed(harness, async () => (await harness.records())[0]?.launchProcess !== undefined, "the launch process on record");
  const [launched] = await harness.records();
  assert.ok(launched !== undefined);
  return { pane, session: launched.tuple.value };
}

/** Each list starts a process read; the next list is stamped from it, so the mark is checked after each read. */
async function staysMarked(harness: IdentityHarness, pane: string, lists: number): Promise<void> {
  for (let list = 0; list < lists; list += 1) {
    const reads = harness.world.agentProcessReads;
    harness.world.publish();
    await until(() => harness.world.agentProcessReads > reads, "the list's process read");
    await new Promise<void>((resolve) => setImmediate(resolve));
    harness.world.publish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(latestState(harness.states, pane)?.permissionMode, "bypass", `list ${String(list)}`);
  }
}

void test("a /clear keeps the Bypass mark on the same process, across repeated lists and a browser reload", async () => {
  await withHarness(true, async (harness) => {
    const { pane } = await recordedBypassClaude(harness);
    harness.world.clearSession(pane, CLEARED_SESSION);
    await untilListed(
      harness,
      () => latestState(harness.states, pane)?.sessionId === CLEARED_SESSION && latestState(harness.states, pane)?.permissionMode === "bypass",
      "the cleared session's state with the mark",
    );
    await staysMarked(harness, pane, 3);

    const reloaded = stateReplay(harness);
    try {
      await until(() => latestState(reloaded.states, pane) !== undefined, "the replayed state");
      assert.equal(latestState(reloaded.states, pane)?.sessionId, CLEARED_SESSION);
      assert.equal(latestState(reloaded.states, pane)?.permissionMode, "bypass");
    } finally {
      reloaded.stop();
    }
  });
});

void test("a Muse bypass start or resume is refused before a pane where the machine's hello does not say it reads Muse", async () => {
  const requester = { ...REQUESTER, profile: null, profileException: "muse" as const };
  for (const museRead of [false, true]) {
    const harness = await identityHarness({ allowBypass: true, ...(museRead ? { museRead } : {}) });
    try {
      assert.equal(harness.museReadFor(IDENTITY_NODE_ID), museRead);
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
        directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
        startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
        bypassFor: (nodeId) => harness.bypassFor(nodeId), museReadFor: (nodeId) => harness.museReadFor(nodeId),
        resumeFor: (nodeId) => harness.resumeFor(nodeId) });
      const start: AgentSpawnMessage = { ...spawnMessage("claude", "bypass-muse", "bypass"), kind: "muse" };
      const refusal = `Muse can't run in bypass on ${IDENTITY_NODE_ID} yet: Harborwall can't show its Bypass mark there.`;
      for (const message of museRead ? [start] : [start, { ...start, resumeSessionId: "01a2b7ab-ba3f-7e12-a717-10302d75fe46" }]) {
        const response = await handler.handleClientMessage(message, requester);
        const said = response.type === "error" ? response.message : response.type;
        if (museRead) assert.notEqual(said, refusal);
        else {
          assert.equal(said, refusal);
          assert.deepEqual(harness.world.methods.filter((method) => method === "workspace.create" || method === "pane.split"), []);
        }
      }
    } finally {
      await harness.stop();
    }
  }
});
