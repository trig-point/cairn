import assert from "node:assert/strict";
import test from "node:test";
import type {
  ServerMessage,
  SessionKeysMessage,
  SessionPromptMessage,
} from "@cairn/contract";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
  type PaneObserver,
} from "../src/input/index.ts";
import { feedSessionActivity } from "../src/input/session-activity.ts";
import { LeaseRegistry, type LeaseScheduler } from "../src/lease/index.ts";
import { agentList, createQuestionHarness, rawAgent, type QuestionHarness } from "./feed-question-harness.mts";

const NODE_ID = "machine-a";
const SHARED_SESSION_ID = "session-shared";
const OWNER_ID = "operator-page";
const NO_EXPIRY_SCHEDULER: LeaseScheduler = () => () => undefined;

type PaneWrite = Readonly<{ paneId: string; write: string }>;

/** A fake terminal per pane: every write lands on that pane's screen, so delivery can be observed. */
class PaneScreens implements DaemonInputPort, PaneObserver {
  public readonly writes: PaneWrite[] = [];
  public onPromptSubmitted?: (paneId: string) => void;
  readonly #screens = new Map<string, string>();

  public async sendText(_nodeId: string, paneId: string, text: string, admission: InputAdmissionValidator): Promise<void> {
    this.#write(paneId, text, admission);
    await Promise.resolve();
  }

  public async sendKeys(_nodeId: string, paneId: string, keys: readonly string[], admission: InputAdmissionValidator): Promise<void> {
    this.#write(paneId, keys.join(","), admission);
    await Promise.resolve();
  }

  public async submitPrompt(_nodeId: string, paneId: string, prompt: string, admission: InputAdmissionValidator): Promise<void> {
    this.#write(paneId, prompt, admission);
    this.onPromptSubmitted?.(paneId);
    await Promise.resolve();
  }

  public async readRecent(_nodeId: string, paneId: string): Promise<string> {
    return await Promise.resolve(this.#screens.get(paneId) ?? "");
  }

  #write(paneId: string, write: string, admission: InputAdmissionValidator): void {
    const verdict = admission.admit();
    if (verdict.kind !== "ok") {
      throw Object.assign(new Error(`admission refused: ${verdict.kind}`), { admissionVerdict: verdict });
    }
    this.writes.push({ paneId, write });
    this.#screens.set(paneId, `${this.#screens.get(paneId) ?? ""}\n${write}`);
  }
}

type SharedSessionFixture = Readonly<{
  harness: QuestionHarness;
  leases: LeaseRegistry;
  handler: SessionInputHandler;
  screens: PaneScreens;
  epoch: number;
  occurrenceFor: (agentId: string) => string;
}>;

/** Two panes on one machine whose agents report the same Claude session, as after `claude --resume`. */
function sharedSessionFixture(activity = false): SharedSessionFixture {
  const harness = createQuestionHarness({ nodeId: NODE_ID });
  harness.source.open(1);
  const sharedSession = {
    source: "herdr:claude",
    agent: "claude",
    kind: "id",
    value: SHARED_SESSION_ID,
  } as const;
  harness.source.emit(agentList([
    rawAgent("first", { agent_session: sharedSession, agent_status: "idle" }),
    rawAgent("second", { agent_session: sharedSession, agent_status: "idle" }),
  ]));
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: NO_EXPIRY_SCHEDULER });
  const claim = leases.claim({ nodeId: NODE_ID, sessionId: SHARED_SESSION_ID }, OWNER_ID, "claim");
  assert.equal(claim.type, "lease.granted");
  const screens = new PaneScreens();
  const handler = new SessionInputHandler({
    leases,
    locator: harness.consumer,
    occurrenceLocator: harness.consumer,
    port: screens,
    observer: screens,
    deliveryTimeoutMs: 60_000,
    pollIntervalMs: 1,
    observationLines: 40,
    ...(activity ? { activity: feedSessionActivity(harness.consumer) } : {}),
  });
  const occurrenceFor = (agentId: string): string => {
    const located = harness.consumer.current(NODE_ID, agentId);
    assert.ok(located !== undefined, `${agentId} is listed`);
    for (const frame of harness.messages) {
      if (frame.message.type === "agent.state" && frame.message.agentId === agentId) {
        return frame.message.occurrenceId;
      }
    }
    throw new Error(`${agentId} published no agent.state`);
  };
  return { harness, leases, handler, screens, epoch: claim.epoch, occurrenceFor };
}

function assertNotRefused(reply: ServerMessage): void {
  assert.notEqual(reply.type, "error", `refused: ${JSON.stringify(reply)}`);
}

for (const target of [
  { agentId: "terminal-first", paneId: "pane-first", otherPaneId: "pane-second" },
  { agentId: "terminal-second", paneId: "pane-second", otherPaneId: "pane-first" },
] as const) {
  void test(`a prompt from the page showing ${target.agentId} reaches its own pane when two panes share the session`, async () => {
    const fixture = sharedSessionFixture(true);
    fixture.screens.onPromptSubmitted = (paneId) => fixture.harness.source.emit(agentList(
      ["first", "second"].map((suffix) => rawAgent(suffix, {
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SHARED_SESSION_ID },
        agent_status: paneId === `pane-${suffix}` ? "working" : "idle",
      })),
    ));
    try {
      const message: SessionPromptMessage = {
        type: "session.prompt",
        requestId: "prompt",
        nodeId: NODE_ID,
        sessionId: SHARED_SESSION_ID,
        occurrenceId: fixture.occurrenceFor(target.agentId),
        epoch: fixture.epoch,
        prompt: "hello from the page",
      };
      const reply = await fixture.handler.handleClientMessage(message, OWNER_ID, undefined, undefined, undefined, "operator");
      assert.deepEqual(reply, {
        type: "prompt.accepted", requestId: "prompt", sessionId: SHARED_SESSION_ID,
        epoch: fixture.epoch, startedBy: "working",
      });
      assert.deepEqual(fixture.screens.writes, [{ paneId: target.paneId, write: "hello from the page" }]);
    } finally {
      fixture.harness.close();
    }
  });

  void test(`keys from the page showing ${target.agentId} reach its own pane when two panes share the session`, async () => {
    const fixture = sharedSessionFixture();
    try {
      const message: SessionKeysMessage = {
        type: "session.keys",
        requestId: "keys",
        nodeId: NODE_ID,
        sessionId: SHARED_SESSION_ID,
        occurrenceId: fixture.occurrenceFor(target.agentId),
        epoch: fixture.epoch,
        data: "\u001b",
      };
      const reply = await fixture.handler.deliverKeys(message, OWNER_ID, "operator");
      assertNotRefused(reply);
      assert.equal(fixture.screens.writes.length, 1);
      assert.equal(fixture.screens.writes[0]?.paneId, target.paneId);
      assert.ok(fixture.screens.writes.every((write) => write.paneId !== target.otherPaneId));
    } finally {
      fixture.harness.close();
    }
  });
}

void test("a write naming a closed occurrence is refused, not sent to its twin that now runs the session alone", async () => {
  const fixture = sharedSessionFixture();
  try {
    const sharedSession = { source: "herdr:claude", agent: "claude", kind: "id", value: SHARED_SESSION_ID } as const;
    const firstOccurrence = fixture.occurrenceFor("terminal-first");
    fixture.harness.source.emit(agentList([
      rawAgent("second", { agent_session: sharedSession, agent_status: "idle" }),
    ]));
    assert.equal(fixture.harness.consumer.locateOccurrence(NODE_ID, firstOccurrence), undefined);
    assert.deepEqual(fixture.harness.consumer.locate(NODE_ID, SHARED_SESSION_ID), { paneId: "pane-second" });
    const reply = await fixture.handler.deliverKeys({
      type: "session.keys",
      requestId: "keys",
      nodeId: NODE_ID,
      sessionId: SHARED_SESSION_ID,
      occurrenceId: firstOccurrence,
      epoch: fixture.epoch,
      data: "\u0003",
    }, OWNER_ID, "operator");
    assert.equal(reply.type === "error" ? reply.code : reply.type, "not-found");
    assert.deepEqual(fixture.screens.writes, []);
  } finally {
    fixture.harness.close();
  }
});
