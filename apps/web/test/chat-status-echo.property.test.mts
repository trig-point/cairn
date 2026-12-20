import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { ChatEchoStore, echoAnchor, matchEchoes, type ChatSentPrompt, type EchoAnchor } from "../src/features/chat/echo.ts";
import { emptyTranscriptThread, mergeTranscriptRun, orderedTranscript, type TranscriptItem } from "../src/features/chat/merge.ts";

const propertyRunCount = 300;
const sessionStartMs = Date.UTC(2026, 8, 29, 12, 0, 0);
const firstSendMs = Date.UTC(2026, 8, 29, 16, 0, 0);

/**
 * Polls can repeat or reorder records from a skewed clock. Previously read history can have
 * identical text and a recent timestamp, so the model uses record origin to tell it apart.
 */
interface ModelSend {
  readonly text: string;
  readonly recorded: boolean;
  readonly clockSkewMs: number;
}

interface ModelEntry {
  readonly item: TranscriptItem;
  /** The send that produced it; absent for history and the agent's replies. */
  readonly sendIndex?: number;
  /** The step from which a poll can carry it. */
  readonly writtenAtStep: number;
}

const textArbitrary = fc.constantFrom("continue", "run the tests", "check the diff");

function youItem(itemId: string, text: string, recordedAtMs: number): TranscriptItem {
  return { kind: "you", itemId, revision: 1, recordedAt: new Date(recordedAtMs).toISOString(), text, clip: { clipped: false }, abandoned: false };
}

function agentItem(itemId: string, recordedAtMs: number): TranscriptItem {
  return { kind: "agent", itemId, revision: 1, recordedAt: new Date(recordedAtMs).toISOString(), text: "ok", clip: { clipped: false }, abandoned: false };
}

interface StepView {
  readonly previous: ReadonlyMap<string, string>;
  readonly matched: ReadonlyMap<string, string>;
  readonly entries: readonly ModelEntry[];
  readonly sends: readonly ModelSend[];
  readonly seen: readonly ChatSentPrompt[];
  readonly thread: readonly TranscriptItem[];
  readonly trueOrder: ReadonlyMap<string, number>;
}

function assertStep({ previous, matched, entries, sends, seen, thread, trueOrder }: StepView): void {
  for (const [sendId, itemId] of previous) {
    assert.equal(matched.get(sendId), itemId, "a pairing once made is kept");
  }
  const held = [...matched.values()];
  assert.equal(new Set(held).size, held.length, "no recorded message answers two echoes");
  for (const [sendId, itemId] of matched) {
    const sendIndex = Number(sendId.slice("send-".length));
    const record = entries.find((entry) => entry.item.itemId === itemId);
    assert.ok(record?.sendIndex !== undefined, "an echo resolves only to a send's record, never history or a reply");
    assert.equal(sends[record.sendIndex]?.text, sends[sendIndex]?.text, "and to a record of the same text");
  }
  // What the chat renders: the thread, then every echo still pending.
  const rendered = [...thread.map((item) => item.itemId), ...seen.filter((send) => !matched.has(send.sendId)).map((send) => send.sendId)];
  assert.equal(new Set(rendered).size, rendered.length, "nothing renders twice");
  for (const [sendId, itemId] of matched) {
    assert.ok(rendered.includes(itemId) && !rendered.includes(sendId), "a replaced echo shows only as its record");
  }
  const ranks = thread.map((item) => trueOrder.get(item.itemId) as number);
  assert.ok(ranks.every((rank, index) => index === 0 || rank > (ranks[index - 1] as number)), "the thread keeps true order");
}

const scenarioArbitrary = fc.record({
  history: fc.array(fc.record({ text: textArbitrary, recent: fc.boolean() }), { maxLength: 5 }),
  sends: fc.array(
    fc.record({ text: textArbitrary, recorded: fc.boolean(), clockSkewMs: fc.integer({ min: -60_000, max: 60_000 }) }),
    { minLength: 1, maxLength: 6 },
  ),
  /** Per step: which written entries the poll reply carries (by index into the written list), repeats allowed. */
  polls: fc.array(fc.array(fc.nat({ max: 40 }), { maxLength: 12 }), { minLength: 1, maxLength: 12 }),
  /** Whether the chat had read the history before the first send. */
  historyReadFirst: fc.boolean(),
});

void test("model comparison: for sends and poll replies in any order with duplicates, each echo resolves to at most one recorded message and no recorded message renders twice", () => {
  fc.assert(
    fc.property(scenarioArbitrary, ({ history, sends, polls, historyReadFirst }) => {
      const entries: ModelEntry[] = history.map(({ text, recent }, index) => ({
        item: youItem(
          `history-${String(index)}`,
          text,
          recent && historyReadFirst ? firstSendMs - 60_000 + index * 1_000 : sessionStartMs + index * 1_000,
        ),
        writtenAtStep: 0,
      }));
      const modelSends: ChatSentPrompt[] = [];
      // Send i is made at step i + 1; its record, then an agent reply, are written at that step.
      sends.forEach((send: ModelSend, index) => {
        const sentAtMs = firstSendMs + index * 10_000;
        modelSends.push({ sendId: `send-${String(index)}`, text: send.text, sentAt: new Date(sentAtMs).toISOString() });
        if (send.recorded) {
          entries.push({
            item: youItem(`record-${String(index)}`, `${send.text}\n`, sentAtMs + 500 + send.clockSkewMs),
            sendIndex: index,
            writtenAtStep: index + 1,
          });
        }
        entries.push({ item: agentItem(`reply-${String(index)}`, sentAtMs + 2_000), writtenAtStep: index + 1 });
      });
      const trueOrder = new Map(entries.map((entry, index) => [entry.item.itemId, index]));
      const delivered = new Set<string>(historyReadFirst ? entries.filter((entry) => entry.writtenAtStep === 0).map((entry) => entry.item.itemId) : []);
      const thread = (): TranscriptItem[] => entries.filter((entry) => delivered.has(entry.item.itemId)).map((entry) => entry.item);

      const anchors = new Map<string, EchoAnchor>();
      const seen: ChatSentPrompt[] = [];
      let matched: ReadonlyMap<string, string> = new Map();
      const stepCount = Math.max(sends.length + 1, polls.length);
      for (let step = 0; step <= stepCount; step += 1) {
        const sendNow = modelSends[step - 1];
        if (sendNow !== undefined) {
          anchors.set(sendNow.sendId, echoAnchor(thread()));
          seen.push(sendNow);
        }
        const written = entries.filter((entry) => entry.writtenAtStep <= step);
        for (const pick of polls[step % polls.length] ?? []) {
          const entry = written[pick % Math.max(written.length, 1)];
          if (entry !== undefined) {
            delivered.add(entry.item.itemId);
          }
        }
        const previous = matched;
        matched = matchEchoes(matched, seen, anchors, thread());
        assertStep({ previous, matched, entries, sends, seen, thread: thread(), trueOrder });
      }

      // Every delivered record ends paired, so each text's pending echoes are its sends less its records.
      const heldAtEnd = new Set(matched.values());
      for (const entry of entries) {
        if (entry.sendIndex !== undefined && delivered.has(entry.item.itemId)) {
          assert.ok(heldAtEnd.has(entry.item.itemId), `delivered ${entry.item.itemId} replaced an echo`);
        }
      }
      for (const text of new Set(sends.map((send) => send.text))) {
        const sent = modelSends.filter((send) => send.text === text).length;
        const recorded = entries.filter((entry) => entry.sendIndex !== undefined && sends[entry.sendIndex]?.text === text && delivered.has(entry.item.itemId)).length;
        const pending = modelSends.filter((send) => send.text === text && !matched.has(send.sendId)).length;
        assert.equal(pending, sent - recorded, `pending echoes of "${text}"`);
      }
    }),
    { numRuns: propertyRunCount },
  );
});

const agentScopes = [
  { nodeId: "orbit", vendor: "claude", paneId: "pane-first", agentName: "first" },
  { nodeId: "orbit", vendor: "claude", paneId: "pane-second", agentName: "second" },
  { nodeId: "other", vendor: "claude", paneId: "pane-first", agentName: "first" },
  { nodeId: "orbit", vendor: "codex", paneId: "pane-first", agentName: "first" },
] as const;

const agentIndexArbitrary = fc.integer({ min: 0, max: agentScopes.length - 1 });
const switchActionArbitrary = fc.record({ kind: fc.constant("switch" as const), agent: agentIndexArbitrary });
const sendFields = { text: textArbitrary, recorded: fc.boolean(), missingTimestamp: fc.boolean() };
const echoActionArbitrary = fc.oneof(
  fc.record({ kind: fc.constant("send" as const), ...sendFields }),
  fc.record({ kind: fc.constant("sessionGap" as const), ...sendFields }),
  switchActionArbitrary,
  fc.record({ kind: fc.constant("visibility" as const), mounted: fc.boolean() }),
  fc.record({ kind: fc.constant("session" as const), agent: agentIndexArbitrary }),
  fc.record({ kind: fc.constant("fail" as const), agent: agentIndexArbitrary, pick: fc.nat({ max: 20 }) }),
  fc.record({ kind: fc.constant("rename" as const), agent: agentIndexArbitrary, name: fc.constantFrom("first", "second", "renamed") }),
  fc.record({ kind: fc.constant("poll" as const), agent: agentIndexArbitrary, picks: fc.array(fc.nat({ max: 20 }), { maxLength: 8 }) }),
);

const echoScenarioArbitrary = fc.record({
  actions: fc.array(echoActionArbitrary, { minLength: 1, maxLength: 60 }),
  clockSkews: fc.array(fc.constantFrom(-60_000, 30_000), { minLength: agentScopes.length, maxLength: agentScopes.length }),
});

const echoProperty = fc.property(
  echoScenarioArbitrary,
  ({ actions, clockSkews }) => {
    const store = new ChatEchoStore();
    const agents = agentScopes.map((scope, index) => ({
      scope: { ...scope, agentName: String(scope.agentName) },
      clockSkewMs: clockSkews[index]!,
      sends: [] as ChatSentPrompt[],
      failed: new Set<number>(),
      discarded: new Set<number>(),
      sessionId: null as string | null,
      records: [] as (TranscriptItem | null)[],
      delivered: new Set<number>(),
      thread: mergeTranscriptRun(emptyTranscriptThread, { items: [youItem("history", "continue", firstSendMs - 1_000 + clockSkews[index]!)], links: [] }),
    }));
    for (const agent of agents) store.pending(agent.scope, [], orderedTranscript(agent.thread).items, null);
    let activeAgent = 0;
    let mounted = true;
    const check = (agent: (typeof agents)[number]): void => {
      const items = orderedTranscript(agent.thread).items;
      const sends = agent.sends.filter((_send, index) => !agent.failed.has(index));
      const pending = store.pending(agent.scope, sends, items, agent.sessionId);
      const rendered = [...items.map((item) => item.itemId), ...pending.map((send) => send.sendId)];
      assert.equal(new Set(rendered).size, rendered.length, "no recorded message renders twice");
      for (const text of new Set(sends.map((send) => send.text))) {
        const sentCount = sends.filter((send) => send.text === text && !agent.discarded.has(agent.sends.indexOf(send))).length;
        const recordedCount = [...agent.delivered].filter((sendIndex) => !agent.discarded.has(sendIndex) && agent.sends[sendIndex]?.text === text).length;
        assert.equal(pending.filter((send) => send.text === text).length, sentCount - recordedCount);
      }
      assert.ok(pending.every((send) => sends.includes(send) && !agent.discarded.has(agent.sends.indexOf(send))), "no failed, discarded or another agent's send renders");
    };
    const deliver = (agent: (typeof agents)[number], picks: readonly number[]): void => {
      const records: TranscriptItem[] = [];
      for (const pick of picks) {
        const sendIndex = pick % Math.max(agent.records.length, 1);
        const record = agent.records[sendIndex];
        if (record !== undefined && record !== null && agent.sessionId !== null && !agent.discarded.has(sendIndex)) {
          records.push(record);
          agent.delivered.add(sendIndex);
        }
      }
      agent.thread = mergeTranscriptRun(agent.thread, { items: records, links: [] });
    };
    const addSend = (agent: (typeof agents)[number], action: { text: string; recorded: boolean; missingTimestamp: boolean }, step: number): void => {
      const sendIndex = agent.sends.length;
      const sentAtMs = firstSendMs + step * 1_000;
      agent.sends.push({ sendId: `send-${String(sendIndex)}`, text: action.text, sentAt: new Date(sentAtMs).toISOString() });
      const record = youItem(`record-${String(sendIndex)}`, action.text, sentAtMs + 500 + agent.clockSkewMs);
      agent.records.push(action.recorded ? { ...record, recordedAt: action.missingTimestamp ? null : record.recordedAt } : null);
    };
    const sendThroughGap = (agent: (typeof agents)[number], action: { text: string; recorded: boolean; missingTimestamp: boolean }, step: number): void => {
      agent.sessionId ??= "session";
      check(agent);
      agent.sessionId = null;
      check(agent);
      const previousSendCount = agent.sends.length;
      addSend(agent, action, step);
      check(agent);
      agent.sessionId = `session-${String(step)}`;
      for (let index = 0; index < previousSendCount; index += 1) agent.discarded.add(index);
      check(agent);
    };
    for (const [step, action] of actions.entries()) {
      if (action.kind === "switch") {
        activeAgent = action.agent;
        mounted = true;
      } else if (action.kind === "visibility") {
        mounted = action.mounted;
      } else if (action.kind === "session") {
        agents[action.agent]!.sessionId ??= "session";
      } else if (action.kind === "fail") {
        const agent = agents[action.agent]!;
        const sendIndex = action.pick % Math.max(agent.sends.length, 1);
        const send = agent.sends[sendIndex];
        // A completed chat check includes confirming the request selected by the receipt.
        if (send !== undefined && !agent.delivered.has(sendIndex) && !store.received(agent.scope).includes(send.sendId)) {
          agent.failed.add(sendIndex);
          agent.records[sendIndex] = null;
        }
      } else if (action.kind === "rename") {
        agents[action.agent]!.scope.agentName = action.name;
      } else if (action.kind === "send") {
        addSend(agents[activeAgent]!, action, step);
      } else if (action.kind === "sessionGap") {
        mounted = true;
        sendThroughGap(agents[activeAgent]!, action, step);
      } else {
        deliver(agents[action.agent]!, action.picks);
      }
      if (mounted) check(agents[activeAgent]!);
    }
    for (const agent of agents) check(agent);
  },
);
void test("model comparison: failures, sends while unmounted, pre-session sends, switches, renames and duplicate replies preserve pending echoes", () =>
  fc.assert(echoProperty, { numRuns: propertyRunCount }));
void test("seed 79982160: a late refusal cannot undo a receipt for an identical prompt", () =>
  fc.assert(echoProperty, { seed: 79982160, path: [125, 5, 8, 13, 15, 16, 15, 15, 20, 18, 17, 17, 17, 17].join(":"), numRuns: 1, includeErrorInReport: true }));
