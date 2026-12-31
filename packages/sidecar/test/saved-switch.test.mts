import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSwitch, AgentSwitchActionPayload, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AuthoritativeList } from "../src/feed/index.ts";
import { runSavedSwitch, type SavedSwitchPort, type SwitchPromptStep, type SwitchStep } from "../src/restart/saved-switch.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

const EMPTY_BOX = readPromptFixture("claude-mac-idle.txt");
const TYPED_BOX = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
const NODE = "office-mac";

const RULE = "─".repeat(60);
/** agy 1.6.4's bottom rows: what stands above the box, the box, a task strip and the footer. */
function agyScreen({ above = "  done", box = ">", task = false, footer = "? for shortcuts          Gemini 4 · high" } = {}): string {
  return [above, RULE, box, RULE, ...(task ? ["  ● [05:09:10] sleep 7171 running", RULE] : []), footer].join("\n");
}

type World = ReturnType<typeof world>;
type Answer = SwitchStep["kind"];
type Refusal = Readonly<{ kind: "refused"; code: string }>;

function world(initial: Partial<RawAgentSnapshot>, options: Readonly<{
  submission?: "confirmed" | "held" | "unconfirmed"; keyRefusal?: string;
  saves?: readonly (Answer | AgentSwitch["state"])[]; end?: Answer; cancel?: "refused";
  startRefusal?: () => string | undefined; kind?: "codex" | "gemini" | "muse";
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
  let held = false;
  const seen = {
    writes: [] as string[], saves: 0, reads: 0, readsAtEnd: 0, box: options.kind === "gemini" ? agyScreen() : EMPTY_BOX, keyRefusal: options.keyRefusal,
    onlyOpen: undefined as true | undefined,
    /** The switch as the machine holds it. */
    state: undefined as AgentSwitch["state"] | undefined,
    /** What the next write meets in the pane. */
    refuse: undefined as Refusal | undefined,
    /** What happens while the screen is being read. */
    duringRead: () => {},
    /** What happens while the paid key is being asked about. */
    duringKey: () => {},
    diagnostics: [] as string[],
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
      if (payload.step === "cancel") seen.onlyOpen = payload.onlyOpen;
      if (payload.step === "save") {
        const scripted = options.saves?.[seen.saves];
        seen.saves += 1;
        if (scripted === "refused") return Promise.resolve({ kind: "refused", code: "busy" });
        seen.state ??= "waiting";
        if (scripted === "unknown") return Promise.resolve({ kind: "unknown" });
        if (scripted !== undefined && scripted !== "done") seen.state = scripted;
        return Promise.resolve(answer(payload.switchId));
      }
      seen.writes.push(payload.step);
      if (payload.step === "cancel") {
        if (options.cancel === "refused") return Promise.resolve({ kind: "refused", code: "busy" });
        seen.state = "closed";
      }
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
    kind: options.kind ?? "claude", switchId: "switch", nodeId: NODE, agentId: "terminal", occurrenceId: "occurrence", aim: { permissionMode: "bypass" },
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
        return () => { watchers.splice(watchers.indexOf(listener as never), 1); };
      },
      onAuthoritativeList: (listener) => {
        listed = listener;
        return () => { listed = undefined; };
      },
    },
    paidKeyRefusalFor: () => {
      seen.duringKey();
      return Promise.resolve(seen.keyRefusal);
    },
    ...(options.startRefusal === undefined ? {} : { startRefusal: options.startRefusal }),
    onDiagnostic: (message) => { seen.diagnostics.push(message); },
    inAgentOrder: async (_node, _session, _occurrence, operation) => await operation(),
    schedule: (callback) => {
      expire = callback;
      return () => {};
    },
    wrapUpWaitMs: 1,
    canWrite: () => !held,
  });
  const list = (row: Readonly<{ away?: true; unnamed?: true; partial?: true }> = {}) => listed?.({
    nodeId: NODE, receivedAt: "2026-12-26T00:00:00.000Z", listed: new Set(), complete: row.partial !== true,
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
    listening: () => watchers.length + (listed === undefined ? 0 : 1),
    expire: () => expire(),
    signOut: () => { operator = false; },
    record: () => agent,
    hold: () => { held = true; },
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

void test("only two resting lists in a row that read idle end an agent without a message", async () => {
  const quiet = await started(world(QUIET));
  await next(quiet);
  assert.deepEqual(quiet.seen.writes, []);
  await next(quiet, { partial: true });
  assert.deepEqual(quiet.seen.writes, []);
  await next(quiet);
  assert.deepEqual([(await quiet.outcome).kind, quiet.seen.writes], ["end-requested", ["end"]]);
  for (const claude_session_status of [undefined, "shell", "unread", "busy"] as const) {
    const rig = await started(world({ agent_status: "idle", ...(claude_session_status === undefined ? {} : { claude_session_status }) }));
    await next(rig);
    assert.deepEqual(rig.seen.writes, ["prompt"], String(claude_session_status));
  }
  const once = await started(world(QUIET));
  await next(once);
  once.become({ claude_session_status: "busy" });
  await next(once);
  assert.deepEqual(once.seen.writes, ["prompt"]);
});

void test("a turn that ended before the message was written does not count as the message taken", async () => {
  const rig = await started(world({ agent_status: "working" }));
  rig.seen.duringRead = () => {
    rig.seen.duringRead = () => {};
    rig.become({ agent_status: "idle" });
  };
  await next(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  await next(rig);
  await next(rig);
  rig.expire();
  assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("wrap-up-timeout"), ["prompt", "cancel"]]);
});

void test("a reading with something running between two idle lists starts the count again, also over a refused message", async () => {
  const rig = await started(world(QUIET));
  await next(rig);
  rig.become({ claude_session_status: "shell" });
  rig.seen.refuse = { kind: "refused", code: "prompt-menu-open" };
  await next(rig);
  rig.become({ claude_session_status: "idle" });
  await next(rig);
  assert.deepEqual(rig.seen.writes, []);
});

void test("a list that was waiting when a turn began is not counted after it", async () => {
  const rig = await prompted();
  await rest(rig, 1);
  rig.seen.duringRead = () => {
    rig.seen.duringRead = () => {};
    rig.list();
    rig.become({ agent_status: "working" });
    rig.become({ agent_status: "idle" });
  };
  await next(rig);
  await next(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  await next(rig);
  assert.equal((await rig.outcome).kind, "end-requested");
});

void test("a turn while the paid key is asked about stops the end, with and without a message", async () => {
  for (const initial of [{ ...QUIET, paid_key: "key-a" }, { agent_status: "working", paid_key: "key-a" }] as const) {
    const rig = await started(world(initial));
    await next(rig);
    rig.become({ agent_status: "idle" });
    if (initial.agent_status === "working") await next(rig);
    rig.seen.duringKey = () => {
      rig.seen.duringKey = () => {};
      rig.become({ agent_status: "working" });
      rig.become({ agent_status: "idle" });
    };
    await next(rig);
    assert.ok(!rig.seen.writes.includes("end"), initial.agent_status);
    await next(rig);
    await next(rig);
    assert.equal((await rig.outcome).kind, "end-requested");
  }
});

void test("a cancel the machine refuses is logged and changes nothing, and a finished run listens to nothing", async () => {
  const rig = await prompted({ agent_status: "working" }, { cancel: "refused" });
  rig.expire();
  assert.deepEqual(await rig.outcome, stoppedBy("wrap-up-timeout"));
  assert.deepEqual([rig.seen.diagnostics, rig.listening()], [[], 0]);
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
  assert.deepEqual(asked.seen.diagnostics, Array(2).fill("Sent Escape to decline a question for switch switch"));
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
  // Test contract corrected because: an end answered in any state but closed says that the agent left first.
  for (const state of ["starting", "stopped", "switched"] as const) {
    const late = await started(world(QUIET));
    late.seen.state = state;
    await next(late);
    late.list();
    assert.deepEqual([await late.outcome, late.seen.writes], [stoppedBy("left"), ["end"]], state);
  }
});

void test("a refused end cancels at once, and an end that got no answer leaves the switch saved", async () => {
  const refused = await started(world(QUIET, { end: "refused" }));
  await next(refused);
  await next(refused);
  assert.deepEqual([await refused.outcome, refused.seen.writes], [stoppedBy("end-refused"), ["end", "cancel"]]);
  const unanswered = await started(world(QUIET, { end: "unknown" }));
  await next(unanswered);
  await next(unanswered);
  assert.deepEqual([await unanswered.outcome, unanswered.seen.writes], [stoppedBy("end-unconfirmed"), ["end"]]);
});

void test("a lost answer to a save cancels the switch, and an answer in another state does not", async () => {
  for (const [saves, detail, writes] of [
    [["unknown"], undefined, ["cancel"]],
    [["done", "unknown"], undefined, ["cancel"]],
    // Test contract corrected because: a code or a state is no sentence, so neither is shown.
    [["done", "refused"], undefined, ["cancel"]],
    [["refused"], undefined, []],
  ] as const) {
    const rig = world(QUIET, { saves });
    assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("not-saved", detail), writes], saves.join());
  }
  // Test contract corrected because: a switch the machine names as open is saved, wherever it stands.
  for (const state of ["starting", "stopped"] as const) {
    const rig = world(QUIET, { saves: ["done", state] });
    assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("left"), []], state);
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
  assert.deepEqual([await left.outcome, left.seen.writes], [stoppedBy("left"), ["prompt"]]);
  const signedOut = await prompted();
  signedOut.signOut();
  signedOut.list();
  assert.deepEqual([await signedOut.outcome, signedOut.seen.writes], [stoppedBy("operator-required"), ["prompt"]]);
});

void test("a throw after the save cancels the switch and reports the run as failed", async () => {
  const rig = await started(world({ agent_status: "working" }));
  rig.seen.duringRead = () => { throw new Error("screen broke"); };
  rig.list();
  assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("failed"), ["cancel"]]);
  assert.equal(rig.listening(), 0);
});

void test("a command begun since the last list holds back an end that would carry no message", async () => {
  const rig = await started(world({ ...QUIET, paid_key: "key-a" }));
  await next(rig);
  // While the key is asked about, and without a status event, as between two listings.
  rig.seen.duringKey = () => { Object.assign(rig.record(), { claude_session_status: "shell" }); };
  await next(rig);
  assert.deepEqual(rig.seen.writes, []);
});

// Test contract corrected because: after the save the row says how the switch went, so the click is not answered as refused.
void test("a machine held during the wrap-up is asked to cancel, and the row answers whether it did", async () => {
  for (const cancel of [undefined, "refused"] as const) {
    const rig = await prompted(undefined, cancel === undefined ? {} : { cancel });
    rig.hold();
    rig.list();
    assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("left"), ["prompt", "cancel"]], cancel ?? "taken");
    // The run takes back only what is still open.
    assert.equal(rig.seen.onlyOpen, true);
  }
});

void test("a move that opens during the wrap-up ends nothing, and says why", async () => {
  const moving = { words: undefined as string | undefined };
  const rig = await prompted({ agent_status: "working" }, { startRefusal: () => moving.words });
  moving.words = "Gateways are moving";
  await rest(rig);
  assert.deepEqual(await rig.outcome, stoppedBy("start-refused", moving.words));
  assert.deepEqual(rig.seen.writes, ["prompt", "cancel"]);
});

void test("a resting Gemini agent is ended on two lists with no message, without Claude's session reading", async () => {
  const rig = await started(world({ agent: "agy", agent_status: "idle" }, { kind: "gemini" }));
  await next(rig);
  await next(rig);
  assert.deepEqual([(await rig.outcome).kind, rig.seen.writes], ["end-requested", ["end"]]);
});

void test("a Gemini agent with a background task or an unfinished turn gets the message first, though Herdr says idle", async () => {
  for (const box of [agyScreen({ task: true }), agyScreen({ above: "⣾ Running command... 7s", footer: "esc to cancel            Gemini 4" })]) {
    const rig = await started(world({ agent: "agy", agent_status: "idle" }, { kind: "gemini" }));
    rig.seen.box = box;
    await next(rig);
    assert.deepEqual(rig.seen.writes, ["prompt"]);
  }
});

void test("a Gemini footer with an unseen task prevents an immediate saved switch", async () => {
  const rig = await started(world({ agent: "agy", agent_status: "idle" }, { kind: "gemini" }));
  rig.seen.box = agyScreen({ footer: "? for shortcuts  Gemini 4 Neon · high · 1 task · /tasks" });
  await next(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
});

void test("a Gemini saved switch waits for footer-only tasks to clear after wrap-up", async () => {
  for (const declaration of ["1 task · /tasks", "1 ta", "1 ta..."]) {
    const rig = await prompted({ agent: "agy", agent_status: "working" }, { kind: "gemini" });
    rig.seen.box = agyScreen({ footer: `? for shortcuts  Gemini 4 Neon · high · ${declaration}` });
    await rest(rig);
    assert.deepEqual(rig.seen.writes, ["prompt"], declaration);
    rig.seen.box = agyScreen();
    await rest(rig);
    assert.equal((await rig.outcome).kind, "end-requested");
    assert.deepEqual(rig.seen.writes, ["prompt", "end"]);
  }
});

void test("a Gemini agent's question stops the switch and is never answered", async () => {
  const rig = await started(world({ agent: "agy", agent_status: "blocked" }, { kind: "gemini" }));
  await next(rig);
  assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("question"), ["cancel"]]);
});

void test("text in agy's box stops the switch before anything is typed", async () => {
  const rig = await started(world({ agent: "agy", agent_status: "idle" }, { kind: "gemini" }));
  rig.seen.box = agyScreen({ box: "> half a thought", footer: "                         Gemini 4 · high" });
  await next(rig);
  assert.deepEqual([await rig.outcome, rig.seen.writes], [stoppedBy("unsent-text"), ["cancel"]]);
});

const CODEX_AT_REST = { agent: "codex", agent_status: "idle" } as const;
const codexBox = (line: string) => ["─".repeat(60), `\x1b[1m› \x1b[0m${line}`, "─".repeat(60), "  GPT-6-Luna low · /work"].join("\n");

void test("a resting Codex agent is ended with no message, and a question or typed text stops the switch", async () => {
  for (const [status, box, outcome, writes] of [
    ["idle", codexBox("\x1b[2mAsk Codex to do anything\x1b[0m"), "end-requested", ["end"]],
    ["blocked", codexBox("\x1b[2mAsk Codex to do anything\x1b[0m"), stoppedBy("question"), ["cancel"]],
    ["idle", codexBox("half a thought"), stoppedBy("unsent-text"), ["cancel"]],
  ] as const) {
    const rig = await started(world({ ...CODEX_AT_REST, agent_status: status }, { kind: "codex" }));
    rig.seen.box = box;
    await next(rig);
    if (status === "idle" && outcome === "end-requested") await next(rig);
    const settled = await rig.outcome;
    assert.deepEqual([outcome === "end-requested" ? settled.kind : settled, rig.seen.writes], [outcome, writes], box);
  }
});

void test("Muse sends a wrap-up with an empty working box and ends only after an idle empty box", async () => {
  const screen = (activity: string) => [activity, "── Voice input (⌥ + v to start) " + RULE, "❯", RULE,
    "muse-spark-1.1 · high · /work · Ask me"].join("\n");
  const rig = await started(world({ agent: "muse", agent_status: "working" }, { kind: "muse" }));
  rig.seen.box = screen("◆ Thinking (esc to interrupt)");
  await next(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  await rest(rig);
  assert.deepEqual(rig.seen.writes, ["prompt"]);
  rig.seen.box = screen("◆ Done");
  await rest(rig);
  assert.equal((await rig.outcome).kind, "end-requested");
});
