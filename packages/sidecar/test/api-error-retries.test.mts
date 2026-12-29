import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { apiErrorRetries } from "../src/api-error-retries.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort } from "../src/input/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { agentList, rawAgent, ScriptedFeedSource } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";

const node = "test-host";
const session = "session-a";
const start = Date.parse("2026-12-17T14:00:00.000Z");
const minutes = (count: number) => count * 60_000;
type Port = Parameters<DaemonInputPort["submitPrompt"]>;
const settle = async () => { for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve)); };

async function fixture(context: TestContext, { enabled = true, saved }: { enabled?: boolean; saved?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "api-error-retries-"));
  if (saved !== undefined) await writeFile(join(directory, "retries.json"), saved);
  const source = new ScriptedFeedSource(node);
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: timeout });
  source.open(1);
  let clock = start;
  const typed: { after: number; turnId: string | undefined }[] = [];
  const port = { refuse: false, turnChanged: false, claimFails: false };
  const lines: string[] = [];
  const leases = new LeaseRegistry({ ttlMs: timeout });
  const input = new SessionInputHandler({
    leases, occurrenceLocator: feed,
    locator: { locate: (nodeId, sessionId) => feed.locateSession(nodeId, sessionId) },
    port: {
      submitPrompt: (...[, , , validator, , , options]: Port) => {
        assert.equal(validator.admit().kind, "ok");
        if (port.refuse) return Promise.reject(Object.assign(new Error("prompt-composer-unconfirmed"), { nothingTyped: true }));
        // The words name no code: only the field may carry it.
        if (port.turnChanged) return Promise.reject(Object.assign(new Error("refused"), { nothingTyped: true, refusal: "failed-turn-changed" }));
        validator.onWriteSent?.();
        typed.push({ after: (clock - start) / 60_000, turnId: options?.requireFailedTurn?.turnId });
        return Promise.resolve();
      },
    } as Partial<DaemonInputPort> as DaemonInputPort,
    observer: { readRecent: () => Promise.resolve("") },
    deliveryTimeoutMs: timeout, pollIntervalMs: 1, observationLines: 40,
  });
  const open = () => apiErrorRetries({
    enabled, path: join(directory, "retries.json"), feed, input,
    leases: { release: (...args) => leases.release(...args), claim: (...args) => {
      if (port.claimFails) throw new Error("claim failed");
      return leases.claim(...args);
    } },
    authority: { holderOf: () => undefined }, holdsOperatorView: () => false, isConnected: () => true,
    log: line => { lines.push(line); }, now: () => clock,
  });
  let retries = open();
  context.after(async () => {
    retries.close();
    feed.close();
    await rm(directory, { recursive: true, force: true });
  });

  let turn = { id: "turn-0", at: new Date(start).toISOString() } as Record<string, unknown>;
  const list = async () => {
    source.emit(agentList([rawAgent("a", { agent_status: "idle", last_turn: turn as never })]));
    await settle();
  };
  return {
    typed, port, lines, directory,
    savedText: () => readFile(join(directory, "retries.json"), "utf8"),
    async works() {
      source.emit(agentList([rawAgent("a", { agent_status: "working" })]));
      await settle();
    },
    write: (keys?: readonly string[]) => retries.onWrite(
      { inputAdmission: { nodeId: node, sessionId: session, paneId: "pane-a", ownerId: "web", epoch: 1, origin: "operator" } }, keys),
    /** A folder where the temporary file goes makes every save fail until it is removed. */
    blockSaves: () => mkdir(join(directory, "retries.json.tmp")),
    allowSaves: () => rm(join(directory, "retries.json.tmp"), { recursive: true }),
    /** The newest turn ends now, in an API error unless `clean`. */
    async ends(id: string, { clean = false, curable = true, workedAt }: { clean?: boolean; curable?: boolean; workedAt?: number } = {}) {
      turn = { id, at: new Date(clock).toISOString(), ...(clean ? {} : { error: { code: "overloaded", curable, message: "" } }),
        ...(workedAt === undefined ? {} : { workedAt: new Date(workedAt).toISOString() }) };
      await list();
    },
    async pass(count: number) {
      clock += minutes(count);
      await list();
    },
    now: () => clock,
    /** Time goes by with no list: the agent is at work. */
    wait: (count: number) => { clock += minutes(count); },
    stop: () => retries.onWrite({ guardedStop: true,
      inputAdmission: { nodeId: node, sessionId: session, paneId: "pane-a", ownerId: "web", epoch: 1, origin: "operator" } }, ["escape"]),
    restart() {
      retries.close();
      retries = open();
    },
  };
}

void test("an agent that stopped on an API error goes on after a minute, over that turn", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(0.5);
  assert.deepEqual(agent.typed, []);
  await agent.pass(0.5);
  assert.deepEqual(agent.typed, [{ after: 1, turnId: "turn-1" }]);
  await agent.ends("turn-2", { clean: true });
  await agent.pass(300);
  assert.equal(agent.typed.length, 1);
});

void test("errors in a row are tried after 1, 2, 5, 30 and 120 minutes, then no more", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  for (const [index, wait] of [1, 2, 5, 30, 120].entries()) {
    await agent.pass(wait - 0.5);
    assert.equal(agent.typed.length, index);
    await agent.pass(0.5);
    assert.equal(agent.typed.length, index + 1);
    // Work up to the try itself, as a cut-off answer leaves it, never starts the count again.
    await agent.ends(`turn-${index + 2}`, { workedAt: agent.now() });
  }
  await agent.pass(300);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 3, 8, 38, 158]);
});

void test("more than ten minutes of work after a try starts the count again", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  await agent.works();
  agent.wait(12);
  await agent.ends("turn-2", { workedAt: agent.now() });
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-1", "turn-2"]);
  assert.equal(agent.typed[1]!.after, 14);
});

void test("an error that a retry cannot cure is not tried", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1", { curable: false });
  await agent.pass(300);
  assert.deepEqual(agent.typed, []);
});

void test("an agent that a person stopped stays stopped through a later error", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.stop();
  await agent.pass(5);
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.deepEqual(agent.typed, []);
});

void test("a refused check types nothing, spends no try and waits a minute", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.port.refuse = true;
  await agent.pass(1);
  agent.port.refuse = false;
  await agent.pass(0.5);
  assert.equal(agent.typed.length, 0);
  await agent.pass(0.5);
  await agent.ends("turn-2");
  await agent.pass(2);
  assert.deepEqual(agent.typed.map(each => each.after), [2, 4]);
});

void test("a machine that says another turn is the last one is not asked again for the old one", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.port.turnChanged = true;
  await agent.pass(1);
  agent.port.turnChanged = false;
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(agent.lines.filter(line => line.endsWith("the machine answered failed-turn-changed")).length, 1);
});

void test("a try that cannot be saved or that fails waits a minute before the next", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.blockSaves();
  await agent.pass(1);
  await agent.pass(0.5);
  assert.equal(agent.lines.filter(line => line.includes("not saved")).length, 1);
  await agent.allowSaves();
  agent.port.claimFails = true;
  await agent.pass(0.25);
  assert.equal(agent.lines.filter(line => line.includes("failed")).length, 0);
  await agent.pass(0.25);
  await agent.pass(0.5);
  assert.equal(agent.lines.filter(line => line.includes("failed")).length, 1);
  assert.equal(agent.typed.length, 0);
});

void test("a Stop holds through the interrupted turn and later errors until a person writes", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.works();
  agent.stop();
  await agent.ends("turn-1", { clean: true });
  await agent.pass(2);
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  agent.write();
  await agent.ends("turn-3");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-3"]);
});

void test("a person's write after a Stop never retries the turn that had already failed", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.works();
  agent.stop();
  await agent.ends("turn-1");
  agent.write();
  await agent.pass(1);
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  await agent.ends("turn-2");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-2"]);
});

void test("keys that put no words into the conversation end no Stop", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  agent.write(["ctrl+u", "escape", "shift+up", "shift+down"]);
  await agent.ends("turn-1");
  await agent.pass(5);
  assert.deepEqual(agent.typed, []);
});

void test("an hour idle before short work does not start the count again", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  agent.wait(60);
  await agent.works();
  agent.wait(0.05);
  await agent.ends("turn-2", { workedAt: agent.now() });
  await agent.pass(1);
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 63.05]);
});

void test("a Stop that could not be saved is written at the next list, without a path in the log", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.blockSaves();
  agent.stop();
  await agent.allowSaves();
  await agent.works();
  agent.restart();
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(agent.lines.filter(line => line.includes("not saved (EISDIR)")).length, 1);
  assert.equal(agent.lines.filter(line => line.includes(agent.directory)).length, 0);
});

void test("arrow keys alone leave the tries running, and typing ends them", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.write(["up", "up", "down"]);
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
  await agent.ends("turn-2");
  agent.write(["up", "enter"]);
  await agent.pass(5);
  assert.equal(agent.typed.length, 1);
});

void test("a saved file that is not in its form turns retries off and is left alone", { timeout }, async context => {
  const agent = await fixture(context, { saved: '{"old":{}}' });
  await agent.ends("turn-1");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(await agent.savedText(), '{"old":{}}');
});

void test("a host restart keeps the tries already made and their times", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  await agent.ends("turn-2");
  agent.restart();
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 3]);
});

void test("with the setting off nothing is sent", { timeout }, async context => {
  const agent = await fixture(context, { enabled: false });
  await agent.ends("turn-1");
  await agent.pass(300);
  assert.deepEqual(agent.typed, []);
});
