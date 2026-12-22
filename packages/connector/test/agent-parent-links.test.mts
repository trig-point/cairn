import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { AgentParentLinks, restoredParent, type RestoredParent } from "../src/agent-parent-links.ts";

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

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const LINKED_PARENT = "22222222-2222-4222-8222-222222222222";
const ROSTER_PARENT = "33333333-3333-4333-8333-333333333333";
const restoring = { ...snapshot, cairn_agent_id: AGENT_ID, cairn_agent_id_status: "bound" } as const;
const cairnParent = { ref: { kind: "cairn", node: "local", value: LINKED_PARENT }, label: "new-orch" } as const;
const rosterFor = (entry: Readonly<Record<string, unknown>>) => JSON.stringify({ version: 2, agents: { child: { parentName: "old-orch", pane: "w1:p1", ...entry } } });
type RestoreRow = Readonly<{ assigned?: typeof cairnParent | typeof parent | null | "broken"; roster?: string; cairnAgentId?: string; expected: RestoredParent }>;
// Written by hand from the CAI-6301 restore table: assignments first, then this agent's own roster entry.
const restoreRows: ReadonlyArray<readonly [string, RestoreRow]> = [
  ["an assignment to a Cairn ID wins over an older roster parent", { assigned: cairnParent,
    roster: rosterFor({ cairnAgentId: AGENT_ID, parentAgentId: ROSTER_PARENT }), expected: { kind: "known", parentAgentId: LINKED_PARENT } }],
  ["an assignment by session alone is unknown", { assigned: parent,
    expected: { kind: "unknown", reason: "its parent is assigned by session, with no Cairn ID" } }],
  ["a null assignment is none, whatever the roster says", { assigned: null,
    roster: rosterFor({ cairnAgentId: AGENT_ID, parentAgentId: ROSTER_PARENT }), expected: { kind: "none" } }],
  ["unreadable assignments are unknown and the roster is not read", { assigned: "broken",
    roster: rosterFor({ cairnAgentId: AGENT_ID, parentAgentId: ROSTER_PARENT }),
    expected: { kind: "unknown", reason: "parent assignments unreadable: Invalid parent assignment revision" } }],
  ["with no assignment, this agent's roster entry gives the parent", {
    roster: rosterFor({ cairnAgentId: AGENT_ID, parentAgentId: ROSTER_PARENT }), expected: { kind: "known", parentAgentId: ROSTER_PARENT } }],
  ["a namesake's roster entry is unknown", { roster: rosterFor({ cairnAgentId: LINKED_PARENT, parentAgentId: ROSTER_PARENT }),
    expected: { kind: "unknown", reason: "its roster entry is not this agent's or names no parent ID" } }],
  ["a roster entry with no Cairn ID is unknown", { roster: rosterFor({ parentAgentId: ROSTER_PARENT }),
    expected: { kind: "unknown", reason: "its roster entry is not this agent's or names no parent ID" } }],
  ["this agent's roster entry with no parent ID is unknown", { roster: rosterFor({ cairnAgentId: AGENT_ID }),
    expected: { kind: "unknown", reason: "its roster entry is not this agent's or names no parent ID" } }],
  ["no assignment and no roster entry is none", { roster: JSON.stringify({ version: 2, agents: {} }), expected: { kind: "none" } }],
  ["no assignment and no recorded Cairn ID is unknown", { roster: rosterFor({ cairnAgentId: AGENT_ID, parentAgentId: ROSTER_PARENT }),
    cairnAgentId: "none", expected: { kind: "unknown", reason: "no recorded Cairn ID to match a roster entry" } }],
  ["an unreadable roster is unknown", { roster: "{", expected: { kind: "unknown", reason: "dispatch roster unreadable: Expected property name or '}' in JSON at position 1 (line 1 column 2)" } }],
];

for (const [title, row] of restoreRows) {
  void test(`restored parent: ${title}`, async () => {
    const folder = await mkdtemp(join(tmpdir(), "parent-links-restore-"));
    try {
      const links = new AgentParentLinks({ path: join(folder, "agent-parent-links.json"), nodeId: "local", onDiagnostic: () => undefined });
      if (row.assigned === "broken") await writeFile(join(folder, "agent-parent-links.json"), JSON.stringify({ version: 2, agents: { [JSON.stringify(["cairn", AGENT_ID])]: {} } }));
      else if (row.assigned !== undefined) await links.set(restoring, row.assigned, () => undefined);
      if (row.roster !== undefined) await writeFile(join(folder, "dispatch-roster.json"), row.roster);
      const known = row.cairnAgentId === "none" ? undefined : AGENT_ID;
      const agent = known === undefined ? snapshot : restoring;
      assert.deepEqual(restoredParent(links, join(folder, "dispatch-roster.json"), { name: "child", snapshot: agent, cairnAgentId: known }), row.expected);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });
}
