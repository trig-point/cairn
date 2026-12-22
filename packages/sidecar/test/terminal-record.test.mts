import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ClientMessage } from "@cairn/contract";
import type { TerminalListActionResult } from "@cairn/contract/fleet";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { ASK_ANSWER_OWNER_PREFIX, TerminalProtection, TerminalRecord } from "../src/terminal-record.ts";

const NODE = "member-a";
const pane = { workspaceId: "w1", paneId: "p1", terminalId: "t1" };
const listed = { id: "one", ...pane };
type Options = ConstructorParameters<typeof TerminalProtection>[0];

function world(context: TestContext, path?: string) {
  const root = mkdtempSync(join(tmpdir(), "terminal-record-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const diagnostics: string[] = [];
  const file = join(root, path ?? "terminals.sqlite");
  const record = new TerminalRecord({ path: file, diagnostics: (line) => diagnostics.push(line), nowMs: () => 0 });
  context.after(() => record.close());
  let answer: TerminalListActionResult | undefined;
  let now = 100;
  const feed = {
    getRoster: () => [{ nodeId: NODE, message: { paneId: "p1", agentId: "t1", cairnAgentId: "cairn-1", agentKind: "claude", sessionId: "s1", name: "shell" } }],
    locateSession: (_node: string, id: string) => id === "s1" ? { paneId: "p1" } : undefined,
    locateOccurrence: (_node: string, id: string) => id === "o1" ? { paneId: "p1" } : undefined,
    lookupKillTarget: (_node: string, id: string) => id === "t1" ? { paneId: "p1" } : undefined,
  } as unknown as Options["feed"];
  const authority = { dispatch: () => answer === undefined ? { kind: "refused", reason: "not-connected" }
    : { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "ok", result: answer } }) } } as unknown as Options["authority"];
  const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => now,
    holdsLiveOperator: (ownerId) => ownerId === "operator", diagnostics: (line) => diagnostics.push(line) });
  const open = () => {
    record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
    record.markOpen("one", pane);
  };
  const list = async (result: TerminalListActionResult | undefined, at = 100) => {
    answer = result;
    now = at;
    await protection.reconcile(NODE);
    return record.rows()?.map((row) => [row.state, row.terminalId]);
  };
  return { file, record, protection, diagnostics, open, list };
}

const connection = (authority: Partial<RouterHandlerContext>) => ({ nodeIdDefault: "host", ...authority }) as RouterHandlerContext;
const callers = {
  lane: connection({ laneNodeId: NODE, operatorAuthenticated: true }),
  automation: connection({ inputOrigin: "automation", operatorAuthenticated: true }),
  setup: connection({ setupHostCurrent: () => true }),
};
const names = {
  session: { sessionId: "s1" }, occurrence: { occurrenceId: "o1" }, pane: { paneId: "p1" }, agent: { agentId: "t1" },
  "ask target": { operation: { pane: "p1" } }, "pane sender": { senderRef: { kind: "pane", value: "p1" } },
  "session sender": { senderRef: { kind: "session", value: JSON.stringify(["claude", "s1"]) } },
  parent: { parentAgentId: "cairn-1", parentNodeId: NODE },
};
const request = (fields: object) => ({ type: "session.prompt", requestId: "r", nodeId: NODE, ...fields }) as unknown as ClientMessage;

void test("only a live operator reaches a terminal's pane, by any name a message can use", (context) => {
  const { protection, open } = world(context);
  open();
  for (const [caller, who] of Object.entries(callers)) {
    for (const [name, fields] of Object.entries(names)) {
      assert.equal(protection.requestRefusal(request(fields), who), "Operator sign-in required", `${caller} by ${name}`);
    }
    assert.equal(protection.requestRefusal(request({ paneId: "p2" }), who), undefined, `${caller} on another pane`);
  }
  assert.equal(protection.requestRefusal(request(names.pane), connection({ operatorAuthenticated: true })), undefined);
});

void test("a non-operator attaches by session only to the pane the roster lists it in", (context) => {
  const { protection } = world(context);
  const attach = (sessionId: string, paneId: string) =>
    protection.requestRefusal({ type: "pane.attach", requestId: "r", nodeId: NODE, sessionId, paneId }, callers.automation);
  assert.equal(attach("s1", "p1"), undefined);
  assert.equal(attach("s1", "p2"), "Operator sign-in required");
});

void test("a queued write to a terminal's pane is refused as it is sent, except the operator's", (context) => {
  const { protection, open } = world(context);
  open();
  assert.deepEqual(["attempt-id", "operator", `${ASK_ANSWER_OWNER_PREFIX}1`].map((owner) => protection.writeAllowed(NODE, "p1", owner)),
    [false, true, true]);
  assert.equal(protection.writeAllowed(NODE, "p2", "attempt-id"), true);
});

void test("only a successful list changes rows, and a live shell never loses its row", async (context) => {
  const { open, list } = world(context);
  open();
  const state = (paneState: "live" | "replaced" | "gone", terminals: TerminalListActionResult["terminals"] = []) =>
    ({ terminals, panes: [{ paneId: "p1", state: paneState }] });
  assert.deepEqual(await list(undefined), [["open", "t1"]], "no answer");
  assert.deepEqual(await list(state("live")), [["open", "t1"]], "renamed workspace");
  assert.deepEqual(await list(state("gone", [{ ...listed, paneId: "p2" }])), [["open", "t1"]], "split workspace");
  assert.deepEqual(await list(state("replaced", [{ ...listed, terminalId: "t2" }])), [["open", "t2"]], "restored after a restart");
  assert.deepEqual(await list(state("gone")), []);
});

void test("a renamed terminal keeps its row and protection after a Herdr restart", async (context) => {
  const { protection, open, list } = world(context);
  open();
  // Measured on a restart: the pane ID stays, the terminal ID changes and a renamed label loses the marker.
  assert.deepEqual(await list({ terminals: [], panes: [{ paneId: "p1", state: "replaced" }] }), [["open", "t1"]]);
  assert.equal(protection.requestRefusal(request(names.pane), callers.lane), "Operator sign-in required");
  assert.equal(protection.writeAllowed(NODE, "p1", "attempt-id"), false);
});

void test("a pending row goes only after a list that began once its open could not be running", async (context) => {
  const { record, list } = world(context);
  const insert = () => record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  const empty = { terminals: [], panes: [] };
  insert();
  assert.deepEqual(await list(empty, 50), [["pending", null]]);
  assert.deepEqual(await list(empty, 51), []);
  insert();
  assert.deepEqual(await list({ terminals: [listed], panes: [] }, 51), [["open", "t1"]], "a lost open reply");
});

void test("an unreadable record refuses all but the operator, then recovers without a restart", (context) => {
  const { file, record, diagnostics } = world(context);
  record.close();
  rmSync(file);
  mkdirSync(file);
  const broken = new TerminalRecord({ path: file, diagnostics: (line) => diagnostics.push(line) });
  context.after(() => broken.close());
  assert.equal(broken.rows(), undefined);
  assert.equal(broken.rows(), undefined);
  assert.throws(() => broken.insertPending({ id: "one", nodeId: NODE, folder: "/", label: "", openDeadline: 0 }), /unreadable/u);
  assert.equal(diagnostics.filter((line) => line.includes(file)).length, 1, "said once, naming the file");
  rmSync(file, { recursive: true });
  assert.deepEqual(broken.rows(), []);
});

void test("rows survive a restart and leave with their machine", (context) => {
  const { file, record, open } = world(context);
  open();
  record.close();
  const restarted = new TerminalRecord({ path: file, diagnostics: () => undefined });
  context.after(() => restarted.close());
  assert.deepEqual(restarted.rows(NODE)?.map((row) => row.paneId), ["p1"]);
  restarted.keepMachines(new Set([NODE]));
  assert.equal(restarted.rows()?.length, 1);
  restarted.keepMachines(new Set());
  assert.deepEqual(restarted.rows(), []);
  restarted.insertPending({ id: "two", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 0 });
  restarted.removeMachine(NODE);
  assert.deepEqual(restarted.rows(), []);
});
