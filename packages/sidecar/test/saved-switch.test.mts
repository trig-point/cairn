import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSwitchActionPayload, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AuthoritativeList } from "../src/feed/index.ts";
import { runSavedSwitch, type SavedSwitchPort, type SwitchPromptStep, type SwitchStep } from "../src/restart/saved-switch.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

const EMPTY_BOX = readPromptFixture("claude-mac-idle.txt");
const TYPED_BOX = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
const NODE = "office-mac";

type World = ReturnType<typeof world>;

function world(initial: Partial<RawAgentSnapshot>, options: Readonly<{
  submission?: "confirmed" | "held" | "unconfirmed"; keyRefusal?: string;
}> = {}) {
  let agent = {
    terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace", agent: "claude", name: "lane", agent_status: "idle", ...initial,
  } as RawAgentSnapshot;
  let link: object = {};
  let listed: ((list: AuthoritativeList) => void) | undefined;
  const watchers: ((event: { record: RawAgentSnapshot }) => void)[] = [];
  const tell = () => { for (const watcher of watchers) watcher({ record: agent }); };
  let expire = () => {};
  const seen = { writes: [] as string[], saves: 0, reads: 0, readsAtEnd: 0, box: EMPTY_BOX };
  const port: SavedSwitchPort = {
    connection: () => link,
    switchStep: (_node, _caller, payload: AgentSwitchActionPayload) => {
      if (payload.step === "save") seen.saves += 1;
      else {
        seen.writes.push(payload.step);
        seen.readsAtEnd = seen.reads;
      }
      return Promise.resolve<SwitchStep>({ kind: "done", switch: { id: payload.switchId, permissionMode: "bypass", state: "waiting" } });
    },
    promptWrapUp: () => {
      seen.writes.push("prompt");
      return Promise.resolve<SwitchPromptStep>({ kind: "done", submission: options.submission ?? "unconfirmed" });
    },
    sendKeys: (_node, _caller, _pane, keys) => {
      seen.writes.push(keys.join());
      return Promise.resolve({ kind: "done" });
    },
    readScreen: () => {
      seen.reads += 1;
      return Promise.resolve({ kind: "read", text: seen.box });
    },
  };
  const outcome = runSavedSwitch({
    switchId: "switch", nodeId: NODE, agentId: "terminal", occurrenceId: "occurrence", permissionMode: "bypass",
    caller: { sessionKey: { nodeId: NODE, sessionId: "session" }, ownerId: "operator", epoch: 1 },
  }, {
    port,
    feed: {
      lookupKillTarget: () => ({ nodeId: NODE, agentId: "terminal", paneId: "pane", sessionId: "session", occurrenceId: "occurrence" }) as never,
      observeRawRecords: (_node, listener) => {
        watchers.push(listener as never);
        listener({ record: agent } as never);
        return () => {};
      },
      onAuthoritativeList: (listener) => {
        listed = listener;
        return () => {};
      },
    },
    paidKeyRefusalFor: () => Promise.resolve(options.keyRefusal),
    inAgentOrder: async (_node, _session, _occurrence, operation) => await operation(),
    schedule: (callback) => {
      expire = callback;
      return () => {};
    },
    wrapUpWaitMs: 1,
  });
  return {
    seen,
    outcome,
    expire: () => expire(),
    reconnect: () => {
      link = {};
      tell();
    },
    become: (next: Partial<RawAgentSnapshot>) => {
      agent = { ...agent, ...next };
      tell();
    },
    list: () => listed?.({
      nodeId: NODE, receivedAt: "2026-12-26T00:00:00.000Z", listed: new Set(), complete: true,
      turns: [{ terminalId: "terminal", status: agent.agent_status, lane: { occurrenceId: "occurrence", sessionId: "session" } }],
    } as never),
  };
}

// The run waits only on promises and on external events, so a macrotask turn lets it process everything received so far.
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise<void>((resolve) => setImmediate(resolve));
}

const prompted = async (rig: World) => await until(() => rig.seen.writes.includes("prompt"));

void test("a message still in the box holds the end back, however many lists say resting", async () => {
  const rig = world({ agent_status: "working" });
  await prompted(rig);
  assert.equal(rig.seen.saves, 2);
  rig.seen.box = TYPED_BOX;
  rig.become({ agent_status: "idle" });
  rig.list();
  rig.list();
  await until(() => rig.seen.reads === 3);
  rig.seen.box = EMPTY_BOX;
  rig.list();
  rig.list();
  assert.equal((await rig.outcome).kind, "end-requested");
  assert.deepEqual([rig.seen.writes, rig.seen.readsAtEnd], [["prompt", "end"], 5]);
});

void test("a background command is not ended until the message shows as taken or the agent shows up working", async () => {
  const resting = { agent_status: "idle", claude_session_status: "shell" } as const;
  const untaken = world(resting);
  await prompted(untaken);
  untaken.list();
  untaken.list();
  await until(() => untaken.seen.reads === 3);
  untaken.expire();
  assert.deepEqual(await untaken.outcome, { kind: "stopped", reason: "wrap-up-timeout" });
  assert.deepEqual(untaken.seen.writes, ["prompt"]);
  const taken = world(resting, { submission: "confirmed" });
  await prompted(taken);
  taken.list();
  taken.list();
  assert.equal((await taken.outcome).kind, "end-requested");
  const worked = world(resting);
  await prompted(worked);
  worked.become({ agent_status: "working" });
  worked.become({ agent_status: "idle" });
  worked.list();
  worked.list();
  assert.equal((await worked.outcome).kind, "end-requested");
});

void test("a paid key removed in Settings refuses before the end is asked for", async () => {
  const rig = world({ paid_key: "key-a" }, { keyRefusal: "Key was removed" });
  assert.deepEqual(await rig.outcome, { kind: "stopped", reason: "paid-key", detail: "Key was removed" });
  assert.deepEqual(rig.seen.writes, []);
});

void test("each question gets one Escape, and text already in the box stops the run untouched", async () => {
  const asked = world({ agent_status: "blocked", state_change_seq: 1 });
  await until(() => asked.seen.writes.length === 1);
  asked.become({ agent_status: "blocked", state_change_seq: 1 });
  asked.become({ state_change_seq: 2 });
  await until(() => asked.seen.writes.length === 2);
  asked.become({ agent_status: "idle" });
  assert.equal((await asked.outcome).kind, "end-requested");
  assert.deepEqual(asked.seen.writes, ["Escape", "Escape", "end"]);
  const typing = world({ agent_status: "working" });
  typing.seen.box = TYPED_BOX;
  assert.deepEqual(await typing.outcome, { kind: "stopped", reason: "unsent-text" });
  assert.deepEqual(typing.seen.writes, []);
});

void test("a connection lost during the wrap-up, as a sidecar restart drops it, stops the run before the end", async () => {
  const rig = world({ agent_status: "working" });
  await prompted(rig);
  rig.reconnect();
  assert.deepEqual(await rig.outcome, { kind: "stopped", reason: "connection-lost" });
  assert.deepEqual(rig.seen.writes, ["prompt"]);
});
