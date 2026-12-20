import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";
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
