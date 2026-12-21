import assert from "node:assert/strict";
import test from "node:test";

import { parentPlacement, rolePlacement, type IdentityRead, type RelaunchParentRow, type StoredRoleRead } from "../src/start-placement.ts";

const AGENT_ID = "1f2e3d4c-5b6a-4978-8a1b-2c3d4e5f6a7b";
const PARENT_ID = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const BOUND: IdentityRead = { status: "bound", cairnAgentId: PARENT_ID };
const NONE = { kind: "none" };
const UNKNOWN = { kind: "unknown" };
const known = (value: string) => ({ kind: "known", value });

// A row whose every store was read whole: a bound agent, links and roster read, and no parent anywhere.
const ROW: RelaunchParentRow = {
  agent: "claude", agent_session: { agent: "claude", kind: "id", value: "session-2", source: "claude_session_id" },
  cairn_agent_id: AGENT_ID, cairn_agent_id_status: "bound", parent_name: null, parent_node: null,
};
const without = (key: keyof RelaunchParentRow, row: RelaunchParentRow = ROW): RelaunchParentRow =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
const unreadableIdentity = { cairn_agent_id: null, cairn_agent_id_status: "store-unreadable" } as const;
const cairnLink = { parent_link: { ref: { kind: "cairn", node: "machine-a", value: PARENT_ID }, label: "orch" } } as const;
// AgentParentLinks.apply also copies the link's value into parent_agent_id.
const sessionLink = { parent_link: { ref: { kind: "session", node: "machine-a", value: '["claude","s1"]' }, label: "orch" }, parent_agent_id: '["claude","s1"]' } as const;
const named = { parent_name: "claude-cairn-orch", parent_node: "machine-a" } as const;

void test("a start's parent is known, none or unknown from every read behind it", () => {
  const rows: ReadonlyArray<readonly [string, Parameters<typeof parentPlacement>[0], unknown]> = [
    ["relaunch, every store read whole, no parent anywhere", { source: "relaunch", row: ROW, namedRows: [] }, NONE],
    ["relaunch, identity store unreadable, no link, roster read whole", { source: "relaunch", row: { ...ROW, ...unreadableIdentity }, namedRows: [] }, UNKNOWN],
    ["relaunch, identity unproven, no link", { source: "relaunch", row: { ...ROW, cairn_agent_id: null, cairn_agent_id_status: "unproven" }, namedRows: [] }, UNKNOWN],
    ["relaunch, no Cairn ID, link looked up under its session", { source: "relaunch", row: { ...ROW, cairn_agent_id: null, cairn_agent_id_status: "none" }, namedRows: [] }, NONE],
    ["relaunch, no Cairn ID and no session to look up", { source: "relaunch", row: { ...ROW, cairn_agent_id: null, cairn_agent_id_status: "none", agent_session: null }, namedRows: [] }, UNKNOWN],
    ["relaunch, no identity status on the row", { source: "relaunch", row: without("cairn_agent_id_status"), namedRows: [] }, UNKNOWN],
    ["relaunch, an identity status not listed", { source: "relaunch", row: { ...ROW, cairn_agent_id_status: "later-status" as "bound" }, namedRows: [] }, UNKNOWN],
    ["relaunch, parent links unavailable", { source: "relaunch", row: { ...ROW, parent_links_unavailable: true }, namedRows: [] }, UNKNOWN],
    ["relaunch, dispatch roster not read whole", { source: "relaunch", row: { ...ROW, dispatch_roster_unavailable: true }, namedRows: [] }, UNKNOWN],
    ["relaunch, Cairn parent link", { source: "relaunch", row: { ...ROW, ...cairnLink }, namedRows: [] }, known(PARENT_ID)],
    ["relaunch, Cairn parent link under an unreadable identity", { source: "relaunch", row: { ...ROW, ...unreadableIdentity, ...cairnLink }, namedRows: [] }, known(PARENT_ID)],
    ["relaunch, session parent link, a parent without a resolved ID", { source: "relaunch", row: { ...ROW, ...sessionLink }, namedRows: [] }, UNKNOWN],
    ["relaunch, session parent link under an unreadable identity", { source: "relaunch", row: { ...ROW, ...unreadableIdentity, ...sessionLink }, namedRows: [] }, UNKNOWN],
    ["relaunch, parent link cleared", { source: "relaunch", row: { ...ROW, parent_link: null }, namedRows: [] }, NONE],
    ["relaunch, parent link cleared under an unreadable identity", { source: "relaunch", row: { ...ROW, ...unreadableIdentity, parent_link: null }, namedRows: [] }, UNKNOWN],
    ["relaunch, orphaned lane keeps its parent's ID", { source: "relaunch", row: { ...ROW, parent_agent_id: PARENT_ID }, namedRows: [] }, known(PARENT_ID)],
    ["relaunch, parent ID that is not a Cairn ID", { source: "relaunch", row: { ...ROW, parent_agent_id: "term_orch" }, namedRows: [] }, UNKNOWN],
    ["relaunch, parent machine without a name", { source: "relaunch", row: { ...ROW, parent_node: "machine-a" }, namedRows: [] }, UNKNOWN],
    ["relaunch, named parent, one bound row", { source: "relaunch", row: { ...ROW, ...named }, namedRows: [BOUND] }, known(PARENT_ID)],
    ["relaunch, named parent, one bound row, identity unreadable", { source: "relaunch", row: { ...ROW, ...unreadableIdentity, ...named }, namedRows: [BOUND] }, UNKNOWN],
    ["relaunch, orphaned lane's parent ID, identity unreadable", { source: "relaunch", row: { ...ROW, ...unreadableIdentity, parent_agent_id: PARENT_ID }, namedRows: [] }, UNKNOWN],
    ["relaunch, no Cairn ID and no agent kind", { source: "relaunch", row: without("agent", { ...ROW, cairn_agent_id: null, cairn_agent_id_status: "none" }), namedRows: [] }, UNKNOWN],
    ["relaunch, named parent, its machine's rows unreadable", { source: "relaunch", row: { ...ROW, ...named }, namedRows: "unreadable" }, UNKNOWN],
    ["relaunch, named parent, no row", { source: "relaunch", row: { ...ROW, ...named }, namedRows: [] }, UNKNOWN],
    ["relaunch, named parent, two rows", { source: "relaunch", row: { ...ROW, ...named }, namedRows: [BOUND, BOUND] }, UNKNOWN],
    ["relaunch, named parent, unproven row", { source: "relaunch", row: { ...ROW, ...named }, namedRows: [{ status: "unproven", cairnAgentId: null }] }, UNKNOWN],
    ["relaunch, named parent, row with no Cairn ID", { source: "relaunch", row: { ...ROW, ...named }, namedRows: [{ status: "none", cairnAgentId: null }] }, UNKNOWN],
    ["spawn, standalone", { source: "spawn", leader: "standalone" }, NONE],
    ["spawn, bound leader", { source: "spawn", leader: BOUND }, known(PARENT_ID)],
    ["spawn, leader with no Cairn ID", { source: "spawn", leader: { status: "none", cairnAgentId: null } }, UNKNOWN],
    ["spawn, leader with a status not listed", { source: "spawn", leader: { status: "later-status", cairnAgentId: PARENT_ID } }, UNKNOWN],
    ["spawn, leader whose ID is unproven", { source: "spawn", leader: { status: "unproven", cairnAgentId: null } }, UNKNOWN],
    ["spawn, leader whose identity store is unreadable", { source: "spawn", leader: { status: "store-unreadable", cairnAgentId: null } }, UNKNOWN],
    ["spawn, leader with no identity status", { source: "spawn", leader: {} }, UNKNOWN],
  ];
  for (const [label, reads, expected] of rows) assert.deepEqual(parentPlacement(reads), expected, label);
});

void test("a start's role is known, none or unknown from every read behind it", () => {
  const bound: IdentityRead = { status: "bound", cairnAgentId: AGENT_ID };
  const rows: ReadonlyArray<readonly [string, boolean, IdentityRead, StoredRoleRead | undefined, unknown]> = [
    ["new conversation, even with the store unreadable", true, {}, "unreadable", NONE],
    ["no role store", false, bound, undefined, UNKNOWN],
    ["role store unreadable", false, bound, "unreadable", UNKNOWN],
    ["bound, found under the Cairn ref", false, bound, { cairnRef: "director", sessionRef: null }, { kind: "known", value: "director" }],
    ["bound, found under the session ref only", false, bound, { cairnRef: null, sessionRef: "orchestrator" }, { kind: "known", value: "orchestrator" }],
    ["bound, no role under either ref", false, bound, { cairnRef: null, sessionRef: null }, NONE],
    ["bound, Cairn ref not read", false, bound, { sessionRef: null }, UNKNOWN],
    ["bound, Cairn ref empty, session ref not read", false, bound, { cairnRef: null }, UNKNOWN],
    ["unproven, found under the session ref", false, { status: "unproven", cairnAgentId: null }, { sessionRef: "director" }, { kind: "known", value: "director" }],
    ["unproven, no role under the session ref", false, { status: "unproven", cairnAgentId: null }, { sessionRef: null }, UNKNOWN],
    ["identity store unreadable, no role under the session ref", false, { status: "store-unreadable", cairnAgentId: null }, { sessionRef: null }, UNKNOWN],
    ["no identity read (a spawn resume), no role under the session ref", false, {}, { sessionRef: null }, UNKNOWN],
    ["no Cairn ID, no role under the session ref", false, { status: "none", cairnAgentId: null }, { sessionRef: null }, UNKNOWN],
    ["an identity status not listed, Cairn ref read empty", false, { status: "later-status", cairnAgentId: AGENT_ID }, { cairnRef: null, sessionRef: null }, UNKNOWN],
  ];
  for (const [label, newConversation, self, stored, expected] of rows) {
    assert.deepEqual(rolePlacement({ newConversation, self, stored }), expected, label);
  }
});
