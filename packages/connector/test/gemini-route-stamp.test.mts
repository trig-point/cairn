import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { stampGeminiRoute, type GeminiLaneRecords } from "../src/gemini-route-stamp.ts";

const session = (value: string) => ({ source: "herdr:antigravity_cli", agent: "agy", kind: "id" as const, value });

async function laneStore(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-route-"));
  const store = new StartAttempts(root, "node-a");
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const launch = (id: string, paneId: string, route: "gateway" | "own-login", conversation: string | null = null) => {
    const pane = { paneId, terminalId: `terminal-${id}`, workspaceId: "workspace" };
    const marker = { link: "/marker/link", script: "/marker/script", argvDigest: "digest", notBeforeMs: 1, leg: "leg" };
    assert.ok(store.consumeCreate(id, 7));
    store.bind(id, 7, pane);
    assert.ok(store.consumeStart(id, 7, paneId, pane.terminalId, { result: { paneId, agentId: pane.terminalId, sessionId: conversation },
      launch: route === "gateway" ? { ...marker, childEnv: {} as never } : marker }));
    return pane;
  };
  return { store, launch };
}

function marks(records: GeminiLaneRecords, agents: readonly Readonly<{ pane_id: string; terminal_id: string; agent?: string; conversation?: string }>[]) {
  const list = { event: "agent.list", agents: agents.map(({ conversation, ...agent }) => ({ agent: "agy", ...agent,
    ...(conversation === undefined ? {} : { agent_session: session(conversation) }) })) } as unknown as RawFeedEvent;
  const stamped = stampGeminiRoute(list, records, () => assert.fail("no diagnostic"));
  assert.ok(stamped.event === "agent.list");
  return stamped.agents.map((agent) => agent.gemini_route);
}

void test("a lane with no recorded conversation is marked only in the terminal its gateway start used", async (context) => {
  const { store, launch } = await laneStore(context);
  const gateway = launch("one", "pane-a", "gateway");

  assert.deepEqual(marks(store, [
    { pane_id: "pane-a", terminal_id: gateway.terminalId },
    { pane_id: "pane-a", terminal_id: "terminal-after-restart" },
    { pane_id: "pane-a", terminal_id: gateway.terminalId, agent: "claude" },
  ]), ["gateway", undefined, undefined]);
  store.releaseGeminiTerminal(gateway);
  assert.deepEqual(marks(store, [{ pane_id: "pane-a", terminal_id: gateway.terminalId }]), [undefined]);
});

void test("a recorded conversation decides its own route, whatever the pane held before", async (context) => {
  const { store, launch } = await laneStore(context);
  const gateway = launch("one", "pane-a", "gateway", "gateway-session");
  launch("two", "pane-b", "own-login", "own-session");

  assert.deepEqual(marks(store, [
    { pane_id: "pane-a", terminal_id: gateway.terminalId, conversation: "own-session" },
    { pane_id: "pane-c", terminal_id: "terminal-new", conversation: "gateway-session" },
  ]), [undefined, "gateway"]);
});

void test("a listed conversation no record knows is not marked by its terminal's gateway start", async (context) => {
  const { store, launch } = await laneStore(context);
  const gateway = launch("one", "pane-a", "gateway");

  assert.deepEqual(marks(store, [{ pane_id: "pane-a", terminal_id: gateway.terminalId, conversation: "typed-by-hand" }]), [undefined]);
});

void test("unreadable lane records leave the list unmarked and are reported", () => {
  const reported: string[] = [];
  const list = { event: "agent.list", agents: [{ agent: "agy", pane_id: "pane-a", terminal_id: "terminal-a" }] } as unknown as RawFeedEvent;
  const unreadable: GeminiLaneRecords = { runsOnGeminiGateway: () => { throw new Error("locked"); } };
  assert.equal(stampGeminiRoute(list, unreadable, (message) => reported.push(message)), list);
  assert.deepEqual(reported, ["Gemini lane routes could not be read."]);
});
