import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSwitch, AgentSwitchActionPayload, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AuthoritativeList } from "../src/feed/index.ts";
import { runSavedSwitch, type SavedSwitchPort, type SwitchPromptStep, type SwitchStep } from "../src/restart/saved-switch.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

const EMPTY_BOX = readPromptFixture("claude-mac-idle.txt");
const TYPED_BOX = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
const NODE = "office-mac";

type World = ReturnType<typeof world>;
type Answer = SwitchStep["kind"];
type Refusal = Readonly<{ kind: "refused"; code: string }>;

function world(initial: Partial<RawAgentSnapshot>, options: Readonly<{
  submission?: "confirmed" | "held" | "unconfirmed"; keyRefusal?: string;
  saves?: readonly (Answer | AgentSwitch["state"])[]; end?: Answer; operatorGone?: true;
}> = {}) {
  let agent = {
    terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace", agent: "claude", name: "lane", agent_status: "idle", ...initial,
  } as RawAgentSnapshot;
  let link: object = {};
  let gone = false;
  let listed: ((list: AuthoritativeList) => void) | undefined;
  const watchers: ((event: { record: RawAgentSnapshot }) => void)[] = [];
  const tell = () => { for (const watcher of watchers) watcher({ record: agent }); };
  let expire = () => {};
  let operator = true;
  const seen = {
    writes: [] as string[], saves: 0, reads: 0, readsAtEnd: 0, box: EMPTY_BOX, keyRefusal: options.keyRefusal,
    /** The switch as the machine holds it. */
    state: undefined as AgentSwitch["state"] | undefined,
    /** What the next write meets in the pane. */
    refuse: undefined as Refusal | undefined,
    /** What happens while the screen is being read. */
    duringRead: () => {},
  };
  const answer = (id: string): SwitchStep => ({ kind: "done", switch: { id, permissionMode: "bypass", state: seen.state! } });
  const write = <Done,>(name: string, done: Done) => {
    const refusal = seen.refuse;
    seen.refuse = undefined;
    if (refusal !== undefined) return Promise.resolve(refusal);
    seen.writes.push(name);
    return Promise.resolve(done);
  };
  const port: SavedSwitchPort = {
    connection: () => link,
    switchStep: (_node, _caller, payload: AgentSwitchActionPayload) => {
      if (payload.step === "save") {
        const scripted = options.saves?.[seen.saves];
        seen.saves += 1;
        if (scripted === "refused") return Promise.resolve({ kind: "refused", code: "busy" });
        seen.state ??= "waiting";
        if (scripted === "unknown") return Promise.resolve({ kind: "unknown" });
        if (scripted !== undefined && scripted !== "done") seen.state = scripted as AgentSwitch["state"];
        return Promise.resolve(answer(payload.switchId));
      }
      seen.writes.push(payload.step);
      if (payload.step === "cancel") seen.state = "closed";
      if (payload.step === "end") {
        seen.readsAtEnd = seen.reads;
        if (options.end === "refused") return Promise.resolve({ kind: "refused", code: "daemon-refused" });
        if (options.end === "unknown") return Promise.resolve({ kind: "unknown" });
      }
      return Promise.resolve(answer(payload.switchId));
    },
    promptWrapUp: () => write<SwitchPromptStep>("prompt", { kind: "done", submission: options.submission ?? "unconfirmed" }),
    escapeQuestion: () => write("Escape", { kind: "done" as const }),
    readScreen: () => {
      seen.reads += 1;
      const text = seen.box;
      seen.duringRead();
      return Promise.resolve({ kind: "read", text });
    },
  };
  const outcome = runSavedSwitch({
    switchId: "switch", nodeId: NODE, agentId: "terminal", occurrenceId: "occurrence", permissionMode: "bypass",
    caller: {
      sessionKey: { nodeId: NODE, sessionId: "session" }, ownerId: "operator", epoch: 1,
      operatorCurrent: () => operator,
    },
  }, {
    port,
    feed: {
      lookupKillTarget: () => gone ? undefined : ({ nodeId: NODE, agentId: "terminal", paneId: "pane", sessionId: "session", occurrenceId: "occurrence" }) as never,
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
    paidKeyRefusalFor: () => Promise.resolve(seen.keyRefusal),
    onDiagnostic: () => {},
    inAgentOrder: async (_node, _session, _occurrence, operation) => await operation(),
    schedule: (callback) => {
      expire = callback;
      return () => {};
    },
    wrapUpWaitMs: 1,
  });
  const list = (row: Readonly<{ away?: true; unnamed?: true }> = {}) => listed?.({
    nodeId: NODE, receivedAt: "2026-12-26T00:00:00.000Z", listed: new Set(), complete: true,
    openSwitches: new Set(row.unnamed === true || seen.state === "closed" ? [] : ["switch"]),
    turns: row.away === true ? [] : [{
      terminalId: "terminal", status: agent.agent_status, sessionStatus: agent.claude_session_status,
      lane: { occurrenceId: "occurrence", sessionId: "session" },
    }],
  } as never);
  return {
    seen,
    outcome,
    list,
    expire: () => expire(),
    signOut: () => { operator = false; },
    leave: () => {
      gone = true;
      tell();
    },
    reconnect: () => {
      link = {};
      tell();
    },
    /** A status event: part of a reading, never a list. */
    become: (next: Partial<RawAgentSnapshot>) => {
      agent = { ...agent, ...next };
      tell();
    },
  };
}

// The run waits only on promises and on external events, so a macrotask turn lets it process everything received so far.
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await settle();
}

/** The run is past its two saves and listening. */
async function started(rig: World): Promise<World> {
  await settle();
  return rig;
}

/** A working agent that has been sent the message. */
async function prompted(initial: Partial<RawAgentSnapshot> = { agent_status: "working" }, options: Parameters<typeof world>[1] = {}) {
  const rig = await started(world(initial, options));
  rig.list();
  await until(() => rig.seen.writes.includes("prompt"));
  return rig;
}

/** One list, and everything it sets off. */
async function next(rig: World, row?: Parameters<World["list"]>[0]): Promise<void> {
  rig.list(row);
  await settle();
}

async function rest(rig: World, lists = 2): Promise<void> {
  rig.become({ agent_status: "idle" });
  for (let count = 0; count < lists; count += 1) await next(rig);
}

const QUIET = { agent_status: "idle", claude_session_status: "idle" } as const;
const SHELL = { agent_status: "idle", claude_session_status: "shell" } as const;
const stoppedBy = (reason: string, detail?: string) => ({ kind: "stopped", reason, ...(detail === undefined ? {} : { detail }) });

void test("a message still in the box holds the end back, however many lists say resting", async () => {
  const rig = await prompted();
  assert.equal(rig.seen.saves, 2);
  rig.seen.box = TYPED_BOX;
  await rest(rig);
  rig.seen.box = EMPTY_BOX;
  await rest(rig);
  assert.equal((await rig.outcome).kind, "end-requested");
  assert.deepEqual([rig.seen.writes, rig.seen.readsAtEnd], [["prompt", "end"], 5]);
});

void test("an agent with nothing to say goes only on a list that names a session status other than shell", async () => {
  const quiet = await started(world(QUIET));
  assert.deepEqual(quiet.seen.writes, []);
  await next(quiet);
  assert.deepEqual([(await quiet.outcome).kind, quiet.seen.writes], ["end-requested", ["end"]]);
  for (const unproven of [{ agent_status: "idle" }, SHELL] as const) {
    const rig = await prompted(unproven);
    await next(rig);
    await next(rig);
    assert.deepEqual(rig.seen.writes, ["prompt"]);
  }
});

void test("a background command is not ended until the message shows as taken, by its report or by a turn seen between two lists", async () => {
  const untaken = await prompted(SHELL);
  await next(untaken);
  await next(untaken);
  untaken.expire();
  assert.deepEqual(await untaken.outcome, stoppedBy("wrap-up-timeout"));
  assert.deepEqual(untaken.seen.writes, ["prompt", "cancel"]);
  const taken = await prompted(SHELL, { submission: "confirmed" });
  await next(taken);
  await next(taken);
  assert.equal((await taken.outcome).kind, "end-requested");
  const worked = await prompted(SHELL);
  worked.become({ agent_status: "working" });
  await rest(worked);
  assert.equal((await worked.outcome).kind, "end-requested");
});

void test("a turn between two resting lists, or while the box is read, starts the count again", async () => {
  const rig = await prompted();
  await rest(rig, 1);
  rig.become({ agent_status: "working" });
  await rest(rig, 1);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  rig.seen.duringRead = () => {
    rig.seen.duringRead = () => {};
    rig.become({ agent_status: "working" });
    rig.become({ agent_status: "idle" });
  };
  await next(rig);
  await next(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  await next(rig);
  assert.equal((await rig.outcome).kind, "end-requested");
});

void test("what comes after the screen was read is not typed over, and the next list decides again", async () => {
  for (const code of ["not-found", "prompt-menu-open", "prompt-draft-present", "prompt-composer-unconfirmed"]) {
    const rig = await started(world({ agent_status: "working" }));
    rig.seen.refuse = { kind: "refused", code };
    await next(rig);
    assert.deepEqual(rig.seen.writes, []);
    await next(rig);
    assert.deepEqual(rig.seen.writes, ["prompt"], code);
  }
  const asked = await started(world({ agent_status: "working" }));
  asked.seen.duringRead = () => asked.become({ agent_status: "blocked" });
  await next(asked);
  assert.deepEqual(asked.seen.writes, []);
  const answered = await started(world({ agent_status: "blocked" }));
  answered.list();
  answered.become({ agent_status: "working" });
  await settle();
  assert.deepEqual(answered.seen.writes, []);
  const broken = await started(world({ agent_status: "working" }));
  broken.seen.refuse = { kind: "refused", code: "daemon-refused" };
  await next(broken);
  assert.deepEqual(await broken.outcome, stoppedBy("write-failed", "daemon-refused"));
});

void test("a removed paid key refuses at once, and one removed during the wrap-up ends nothing", async () => {
  const refused = stoppedBy("paid-key", "Key was removed");
  const atOnce = world({ agent_status: "working", paid_key: "key-a" }, { keyRefusal: "Key was removed" });
  assert.deepEqual(await atOnce.outcome, refused);
  assert.deepEqual([atOnce.seen.saves, atOnce.seen.writes], [0, []]);
  const later = await prompted({ agent_status: "working", paid_key: "key-a" });
  later.seen.keyRefusal = "Key was removed";
  await rest(later);
  assert.deepEqual(await later.outcome, refused);
  assert.deepEqual(later.seen.writes, ["prompt", "cancel"]);
});

void test("each question gets one Escape, and text already in the box stops the run untouched", async () => {
  const asked = await started(world({ agent_status: "blocked", state_change_seq: 1 }));
  await next(asked);
  asked.become({ agent_status: "blocked", state_change_seq: 2 });
  await next(asked);
  assert.deepEqual(asked.seen.writes, ["Escape"]);
  asked.become({ agent_status: "working" });
  asked.become({ agent_status: "blocked" });
  await next(asked);
  assert.deepEqual(asked.seen.writes, ["Escape", "Escape"]);
  const typing = await started(world({ agent_status: "working" }));
  typing.seen.box = TYPED_BOX;
  await next(typing);
  assert.deepEqual(await typing.outcome, stoppedBy("unsent-text"));
  assert.deepEqual(typing.seen.writes, ["cancel"]);
});

void test("a switch cancelled in the row stops the run, from the first list that had named it", async () => {
  const rig = await started(world({ agent_status: "working" }));
  await next(rig, { unnamed: true });
  assert.deepEqual(rig.seen.writes, []);
  await next(rig);
  rig.seen.state = "closed";
  rig.become({ agent_status: "blocked" });
  await next(rig);
  assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("switch-closed"), ["prompt"]]);
  const late = await started(world(QUIET));
  late.seen.state = "switched";
  late.list();
  assert.deepEqual([await late.outcome, late.seen.writes], [stoppedBy("switch-closed"), ["end"]]);
});

void test("a refused end is cancelled only when a later list still has the launch", async () => {
  const alive = await started(world(QUIET, { end: "refused" }));
  await next(alive);
  assert.deepEqual(alive.seen.writes, ["end"]);
  await next(alive);
  assert.deepEqual([await alive.outcome, alive.seen.writes], [stoppedBy("end-refused", "daemon-refused"), ["end", "cancel"]]);
  const left = await started(world(QUIET, { end: "refused" }));
  await next(left);
  await next(left, { away: true });
  assert.deepEqual([await left.outcome, left.seen.writes], [stoppedBy("gone"), ["end"]]);
  const silent = await started(world(QUIET, { end: "refused" }));
  await next(silent);
  silent.expire();
  assert.deepEqual([await silent.outcome, silent.seen.writes], [stoppedBy("end-unconfirmed", "daemon-refused"), ["end"]]);
  const unanswered = await started(world(QUIET, { end: "unknown" }));
  await next(unanswered);
  assert.deepEqual([await unanswered.outcome, unanswered.seen.writes], [stoppedBy("end-unconfirmed"), ["end"]]);
});

void test("a lost answer to a save cancels the switch, and an answer in another state does not", async () => {
  for (const [saves, detail, writes] of [
    [["unknown"], undefined, ["cancel"]],
    [["done", "unknown"], undefined, ["cancel"]],
    [["done", "refused"], "busy", ["cancel"]],
    [["refused"], "busy", []],
    [["done", "stopped"], "stopped", []],
  ] as const) {
    const rig = world(QUIET, { saves });
    assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("not-saved", detail), writes], saves.join());
  }
});

void test("a connection lost during the wrap-up, as a sidecar restart drops it, stops the run before the end", async () => {
  const rig = await prompted();
  rig.reconnect();
  assert.deepEqual(await rig.outcome, stoppedBy("connection-lost"));
  assert.deepEqual(rig.seen.writes, ["prompt"]);
});

void test("a run that ends nothing cancels its saved switch, unless the agent, the connection or the operator is gone", async () => {
  const late = await prompted();
  late.expire();
  assert.deepEqual([await late.outcome, late.seen.writes], [stoppedBy("wrap-up-timeout"), ["prompt", "cancel"]]);
  const left = await prompted();
  left.leave();
  assert.deepEqual([await left.outcome, left.seen.writes], [stoppedBy("gone"), ["prompt"]]);
  const signedOut = await prompted();
  signedOut.signOut();
  signedOut.list();
  assert.deepEqual([await signedOut.outcome, signedOut.seen.writes], [stoppedBy("operator-required"), ["prompt"]]);
});
