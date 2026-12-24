import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAgentParentLink, type RawFeedEvent } from "@cairn/contract/fleet";
import { AgentParentLinks } from "../src/agent-parent-links.ts";

const snapshot = { terminal_id: "term-1", pane_id: "pane-1", workspace_id: "workspace-1", agent_status: "idle", agent: "codex", name: "child", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "session-1" }, parent_agent_id: "daemon-parent", completion_seq: 4785 } as const;
const parent = { ref: { kind: "session", node: "remote", value: '["claude","parent-session"]' }, label: "parent-orch" } as const;
const listing = (name = "child"): RawFeedEvent => ({ event: "agent.list", agents: [{ ...snapshot, name }] });

void test("parent links persist across rename and reload and explicit null overrides inherited parents", async () => {
  const folder = await mkdtemp(join(tmpdir(), "parent-links-"));
  const path = join(folder, "agent-parent-links.json");
  const rosterPath = join(folder, "dispatch-roster.json");
  const baseline = '{"version":2,"agents":{}}';
  try {
    await writeFile(rosterPath, baseline);
    const store = new AgentParentLinks({ path, nodeId: "local", onDiagnostic: () => undefined });
    assert.deepEqual(store.apply(listing()), listing());
    await store.set(snapshot, parent, () => undefined);
    const cached = store.apply(listing());
    assert.ok(cached.event === "agent.list");
    assert.deepEqual(cached.agents[0]?.parent_link, parent);
    assert.equal(cached.agents[0]?.completion_seq, 4785);
    const reloaded = new AgentParentLinks({ path, nodeId: "local", onDiagnostic: () => undefined });
    const renamed = reloaded.apply(listing("renamed-child"));
    assert.ok(renamed.event === "agent.list");
    assert.deepEqual(renamed.agents[0]?.parent_link, parent);
    const bound = reloaded.apply({ event: "agent.list", agents: [{ ...snapshot, cairn_agent_id: "11111111-1111-4111-8111-111111111111", cairn_agent_id_status: "bound" }] });
    assert.ok(bound.event === "agent.list");
    assert.deepEqual(bound.agents[0]?.parent_link, parent);
    let checks = 0;
    await assert.rejects(reloaded.set(snapshot, null, () => { if (++checks === 2) throw new Error("stale action"); }), /stale action/u);
    assert.ok((await readFile(path, "utf8")).includes("parent-orch"));
    await reloaded.set({ ...snapshot, name: "renamed-child" }, null, () => undefined);
    const reset = store.apply(listing());
    assert.ok(reset.event === "agent.list");
    assert.equal(reset.agents[0]?.parent_link, null);
    assert.equal(reset.agents[0]?.parent_agent_id, null);
    assert.equal(await readFile(rosterPath, "utf8"), baseline);
    const starting = { ...snapshot, agent_session: null };
    await assert.rejects(store.set(starting, parent, () => undefined), /starting/u);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

void test("malformed parent links are unavailable and cannot be replaced by a successful empty write", async () => {
  const folder = await mkdtemp(join(tmpdir(), "parent-links-invalid-"));
  const path = join(folder, "agent-parent-links.json");
  const diagnostics: string[] = [];
  try {
    await writeFile(path, '{"version":2,"agents":{"broken":{}}}');
    const store = new AgentParentLinks({ path, nodeId: "local", onDiagnostic: (message) => diagnostics.push(message) });
    const unavailable = store.apply(listing());
    assert.ok(unavailable.event === "agent.list");
    assert.equal(unavailable.agents[0]?.parent_links_unavailable, true);
    store.apply(listing());
    assert.equal(diagnostics.length, 1);
    await assert.rejects(store.set(snapshot, parent, () => undefined));
    assert.equal(await readFile(path, "utf8"), '{"version":2,"agents":{"broken":{}}}');
    await writeFile(path, '{"version":2,"agents":{}}');
    const recovered = store.apply(listing());
    assert.deepEqual(recovered, listing());
    await store.set(snapshot, parent, () => undefined);
    assert.equal(diagnostics.length, 1);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

void test("version 1 parent links are unavailable", async () => {
  const folder = await mkdtemp(join(tmpdir(), "parent-links-v1-"));
  try {
    const path = join(folder, "agent-parent-links.json");
    const key = JSON.stringify(["session", JSON.stringify(["codex", "session-1"])]);
    await writeFile(path, JSON.stringify({ version: 1, agents: { [key]: parent } }));
    const store = new AgentParentLinks({ path, nodeId: "local", onDiagnostic: () => undefined });
    const unavailable = store.apply(listing());
    assert.ok(unavailable.event === "agent.list");
    assert.equal(unavailable.agents[0]?.parent_links_unavailable, true);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const linked = (label: string) => ({ ref: { kind: "session", node: "remote", value: JSON.stringify(["claude", `${label}-session`]) }, label }) as const;
const agentRow = (sessionId: string, cairnAgentId?: string) => ({ ...snapshot,
  agent_session: { ...snapshot.agent_session, value: sessionId },
  ...(cairnAgentId === undefined ? {} : { cairn_agent_id: cairnAgentId, cairn_agent_id_status: "bound" as const }) });

async function linksWorld(context: test.TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "parent-links-resume-"));
  context.after(async () => await rm(folder, { recursive: true, force: true }));
  const path = join(folder, "agent-parent-links.json");
  const links = new AgentParentLinks({ path, nodeId: "local", onDiagnostic: (message) => assert.fail(message) });
  return {
    path,
    assign: async (sessionId: string, cairnAgentId: string | undefined, label: string | null) =>
      await links.set(agentRow(sessionId, cairnAgentId), label === null ? null : linked(label), () => undefined),
    resume: async (sessionId: string, cairnAgentId?: string) =>
      await links.settleAtStart({ agentKind: "codex", sessionId, ...(cairnAgentId === undefined ? {} : { cairnAgentId }) }),
    /** "launch" when the list leaves the row exactly as the launch and the roster made it. */
    shows: (sessionId: string, cairnAgentId?: string) => {
      const row = agentRow(sessionId, cairnAgentId);
      const event = links.apply({ event: "agent.list", agents: [row] });
      assert.ok(event.event === "agent.list");
      const shown = event.agents[0];
      if (shown?.parent_link !== undefined) return shown.parent_link?.label ?? "no orchestrator";
      assert.deepEqual(shown, row);
      return "launch";
    },
  };
}
type LinksWorld = Awaited<ReturnType<typeof linksWorld>>;

const resumeCases: readonly (readonly [string, (world: LinksWorld) => Promise<string>, string])[] = [
  ["X resumes its session", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S1", X);
    return world.shows("S1", X);
  }, "launch"],
  ["a session is resumed without an ID", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S1");
    return world.shows("S1", X);
  }, "launch"],
  ["Y resumes the session X has left", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S1", Y);
    return world.shows("S2", X);
  }, "old"],
  ["a session with a newer session-only choice is resumed without an ID", async (world) => {
    await world.assign("S1", X, "old");
    await world.assign("S1", undefined, null);
    await world.resume("S1");
    return world.shows("S1", X);
  }, "launch"],
  ["X resumes another session and later returns to the first", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S2", X);
    return world.shows("S1", X);
  }, "launch"],
  ["a session X has left is resumed without an ID", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S1");
    return world.shows("S2", X);
  }, "old"],
  ["X is assigned again after its resume", async (world) => {
    await world.assign("S1", X, "old");
    await world.resume("S1", X);
    await world.assign("S1", X, "new");
    return world.shows("S1", X);
  }, "new"],
];
for (const [label, run, expected] of resumeCases) void test(`saved parents: ${label}`, async (context) => {
  assert.equal(await run(await linksWorld(context)), expected);
});

/** What the build before this change (42d0b1603) asks of every entry: one it refuses hides every assignment of the machine. */
function assertReadByTheBuildBefore(contents: string): void {
  const file = JSON.parse(contents) as { version: unknown; agents: Record<string, { parent: unknown; revision: unknown }> };
  assert.equal(file.version, 2);
  for (const [key, value] of Object.entries(file.agents)) {
    const identity = JSON.parse(key) as unknown[];
    assert.equal(identity.length, 2);
    assert.equal(JSON.stringify(identity), key);
    parseAgentParentLink({ ref: { kind: identity[0], node: "local", value: identity[1] }, label: "stored agent" });
    assert.ok("parent" in value && "revision" in value);
    parseAgentParentLink(value.parent);
    assert.ok(typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 1);
  }
}

void test("a file holding a resumed agent is still read whole by the build before, and by a new reader", async (context) => {
  const world = await linksWorld(context);
  await world.assign("S1", X, "old");
  await world.assign("S9", Y, "other");
  await world.resume("S1", X);
  assertReadByTheBuildBefore(await readFile(world.path, "utf8"));
  assert.equal(world.shows("S9", Y), "other");
  const reloaded = new AgentParentLinks({ path: world.path, nodeId: "local", onDiagnostic: (message) => assert.fail(message) });
  assert.deepEqual(reloaded.apply({ event: "agent.list", agents: [agentRow("S1", X)] }), { event: "agent.list", agents: [agentRow("S1", X)] });
});

void test("a resume on a machine with no assignment writes no file", async (context) => {
  const world = await linksWorld(context);
  await world.resume("S1", X);
  await assert.rejects(readFile(world.path, "utf8"), { code: "ENOENT" });
});

void test("a wrong resume mark makes the parent assignments unavailable", async (context) => {
  const world = await linksWorld(context);
  await writeFile(world.path, JSON.stringify({ version: 2, agents: {
    [JSON.stringify(["session", JSON.stringify(["codex", "S1"])])]: { parent: null, revision: 1, settledByStart: "yes" },
  } }));
  const diagnostics: string[] = [];
  const links = new AgentParentLinks({ path: world.path, nodeId: "local", onDiagnostic: (message) => diagnostics.push(message) });
  const event = links.apply(listing());
  assert.ok(event.event === "agent.list");
  assert.equal(event.agents[0]?.parent_links_unavailable, true);
  assert.equal(diagnostics.length, 1);
});
