import assert from "node:assert/strict";
import fs, { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeDispatchRoster,
  matchesRosterFileIdentity,
  DispatchRosterReader,
  parseDispatchRoster,
  readRosterFileIdentity,
  roleForAgentName,
} from "../src/dispatch-roster.ts";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import {
  awaitWithDeadline,
  CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
} from "./support/await-with-deadline.mts";

const TEST_NODE = "node-a";

function agentListEvent(overrides: Record<string, unknown> = {}): RawFeedEvent {
  return {
    event: "agent.list",
    agents: [{
      terminal_id: "lane-terminal",
      agent_status: "working",
      agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session" },
      pane_id: "w1:p1",
      workspace_id: "w1",
      name: "lane",
      ...overrides,
    }],
  };
}

function mergedSnapshot(event: RawFeedEvent): RawAgentSnapshot {
  return mergedSnapshotAt(event, 0);
}

function mergedSnapshotAt(event: RawFeedEvent, index: number): RawAgentSnapshot {
  assert.equal(event.event, "agent.list");
  const snapshot = event.agents[index];
  assert.ok(snapshot !== undefined);
  return snapshot;
}

function agentListAgents(overrides: Record<string, unknown> = {}): readonly RawAgentSnapshot[] {
  const event = agentListEvent(overrides);
  assert.equal(event.event, "agent.list");
  return event.agents;
}

void test("dispatch roster merge fills a missing daemon parent and label", () => {
  const entries = parseDispatchRoster(JSON.stringify({
    version: 2,
    agents: { lane: { parentName: "wM4:pBX", parentLabel: "fable-corpus-orch" } },
  }));
  const snapshot = mergedSnapshot(mergeDispatchRoster(agentListEvent({ role: "director" }), entries, TEST_NODE));
  assert.deepEqual([snapshot.parent_agent_id, snapshot.parent_label, snapshot.role], ["name:wM4:pBX", "fable-corpus-orch", "director"]);
});

void test("role names use a delimited orch token", () => {
  const cases = [
    ["fable-cairn-orch", "orchestrator"],
    ["lanes-and-reviews-orch", "orchestrator"],
    ["build-lane", "lane"],
    ["cairn_orch", "orchestrator"],
    ["orch-cairn", "orchestrator"],
    ["FABLE-CAIRN-ORCH", "orchestrator"],
    ["orchid-lane", "lane"],
    ["torch", "lane"],
  ] as const;

  for (const [agentName, expectedRole] of cases) {
    assert.equal(roleForAgentName(agentName), expectedRole, agentName);
  }
});

void test("version 2 keeps one placeholder group while a named parent is absent", () => {
  const diagnostics: string[] = [];
  const entries = parseDispatchRoster(JSON.stringify({
    version: 2,
    agents: {
      lane: { parentName: "fable-cairn-orch", pane: "w1:p2", parentLabel: "fable-cairn-orch" },
    },
  }));

  const absent = mergedSnapshot(mergeDispatchRoster(
    agentListEvent({ pane_id: "w1:p2" }),
    entries,
    TEST_NODE,
    (message) => diagnostics.push(message),
  ));
  assert.equal(absent.parent_agent_id, "name:fable-cairn-orch");
  assert.match(diagnostics[0] ?? "", /not live/u);

});

void test("a pane-scoped roster entry applies only to the named pane", () => {
  const entries = parseDispatchRoster(JSON.stringify({
    version: 2,
    agents: { lane: { parentName: "parent-pane", pane: "w1:p1" } },
  }));
  const matchingSnapshot = mergedSnapshot(mergeDispatchRoster(agentListEvent(), entries, TEST_NODE));
  const reusedNameSnapshot = mergedSnapshot(mergeDispatchRoster(
    agentListEvent({ pane_id: "w1:p2" }),
    entries,
    TEST_NODE,
  ));

  assert.equal(matchingSnapshot.parent_agent_id, "name:parent-pane");
  assert.equal(reusedNameSnapshot.parent_agent_id, undefined);
});

void test("a null daemon parent falls through to the dispatch roster", () => {
  const entries = parseDispatchRoster(JSON.stringify({
    version: 2,
    agents: { lane: { parentName: "fable-cairn-orch" } },
  }));
  const event: RawFeedEvent = {
    event: "agent.list",
    agents: [
      {
        terminal_id: "term-orchestrator",
        agent_status: "working",
        pane_id: "w1:p1",
        workspace_id: "w1",
        name: "fable-cairn-orch",
      },
      ...agentListAgents({ parent_agent_id: null }),
    ],
  };

  assert.equal(mergedSnapshotAt(mergeDispatchRoster(event, entries, TEST_NODE), 1).parent_agent_id, "term-orchestrator");
});

void test("a missing dispatch roster leaves daemon events unchanged and logs once", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-dispatch-roster-"));
  const diagnostics: string[] = [];
  const reader = new DispatchRosterReader({
    path: join(temporaryDirectory, "dispatch-roster.json"),
    nodeId: TEST_NODE,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    reader.start();
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, undefined);
    assert.equal(diagnostics.length, 1);
  } finally {
    reader.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("a malformed dispatch roster means no parents and logs once", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-dispatch-roster-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  await writeFile(rosterPath, "not json", "utf8");
  const diagnostics: string[] = [];
  const reader = new DispatchRosterReader({
    path: rosterPath,
    nodeId: TEST_NODE,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    reader.start();
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, undefined);
    assert.equal(diagnostics.length, 1);
  } finally {
    reader.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("dispatch roster reloads after a file change", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-dispatch-roster-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  await writeFile(rosterPath, rosterContents("first"), "utf8");
  const reader = new DispatchRosterReader({ path: rosterPath, nodeId: TEST_NODE });
  try {
    reader.start();
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, "name:first");
    replaceRosterSync(rosterPath, "second");
    await waitForWithHangCeiling(
      () => mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id === "name:second",
      "dispatch roster did not reload to parent second",
    );
    replaceRosterSync(rosterPath, "third");
    await waitForWithHangCeiling(
      () => mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id === "name:third",
      "dispatch roster did not reload to parent third",
    );
  } finally {
    reader.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("dispatch roster apply refreshes after a missed watcher event", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-dispatch-roster-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  await writeFile(rosterPath, rosterContents("first"), "utf8");
  const reader = new DispatchRosterReader({ path: rosterPath, nodeId: TEST_NODE });
  try {
    reader.start();

    replaceRosterSync(rosterPath, "second");
    const updatedSnapshot = mergedSnapshot(reader.apply(agentListEvent()));
    assert.equal(updatedSnapshot.parent_agent_id, "name:second");
  } finally {
    reader.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("dispatch roster apply refreshes empty, missing, malformed, partial, and restored files, and marks the rows an unread roster cannot speak for", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-dispatch-roster-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  const diagnostics: Array<{ message: string; error: unknown }> = [];
  await writeFile(rosterPath, rosterContents("first"), "utf8");
  const reader = new DispatchRosterReader({
    path: rosterPath,
    nodeId: TEST_NODE,
    onDiagnostic: (message, error) => diagnostics.push({ message, error }),
  });
  try {
    reader.start();

    replaceRosterSync(rosterPath);
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, undefined);
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).dispatch_roster_unavailable, undefined, "an empty roster was read whole");

    unlinkSync(rosterPath);
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, undefined);
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).dispatch_roster_unavailable, true, "a missing roster");
    assert.ok(diagnostics.some(({ error }) =>
      error instanceof Error && "code" in error && error.code === "ENOENT"));

    writeFileSync(rosterPath, "not json", "utf8");
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, undefined);
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).dispatch_roster_unavailable, true, "a malformed roster");
    assert.ok(diagnostics.some(({ error }) => error instanceof SyntaxError));

    writeFileSync(rosterPath, JSON.stringify({ version: 2, agents: { lane: { parentName: "" }, other: { parentName: "first" } } }), "utf8");
    const partial = reader.apply({ event: "agent.list", agents: [...agentListAgents(), ...agentListAgents({ terminal_id: "other-terminal", name: "other" })] });
    assert.equal(mergedSnapshotAt(partial, 0).dispatch_roster_unavailable, true, "the row whose entry was ignored");
    assert.equal(mergedSnapshotAt(partial, 1).dispatch_roster_unavailable, undefined, "a row whose entry was read");

    replaceRosterSync(rosterPath, "recovered");
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, "name:recovered");
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).dispatch_roster_unavailable, undefined, "a restored roster");

    reader.stop();
    replaceRosterSync(rosterPath, "reset");
    reader.start();
    assert.equal(mergedSnapshot(reader.apply(agentListEvent())).parent_agent_id, "name:reset");
  } finally {
    reader.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function rosterContents(parentName?: string): string {
  return JSON.stringify({ version: 2, agents: parentName === undefined ? {} : { lane: { parentName } } });
}

function replaceRosterSync(rosterPath: string, parentName?: string): void {
  const temporaryPath = `${rosterPath}.tmp`;
  writeFileSync(temporaryPath, rosterContents(parentName), "utf8");
  renameSync(temporaryPath, rosterPath);
}

async function waitForWithHangCeiling(predicate: () => boolean, condition: string): Promise<void> {
  const abortController = new AbortController();
  try {
    await awaitWithDeadline(
      waitFor(predicate, abortController.signal),
      condition,
      CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    );
  } finally {
    abortController.abort();
  }
}

async function waitFor(predicate: () => boolean, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && !predicate()) {
    await new Promise<void>((resolve) => {
      const pollTimer = setTimeout(resolve, 10);
      pollTimer.unref();
    });
  }
}

void test("a version 1 dispatch roster is rejected", () => {
  const legacy = '{"version":1,"agents":{"lane":{"parent":"old-terminal"}}}';
  assert.throws(() => parseDispatchRoster(legacy), /dispatch roster must contain version 2/u);
});

void test("roster file identity treats ids differing only past MAX_SAFE_INTEGER as different", async (context) => {
  const firstId = 6917529027654773621n;
  const secondId = 6917529027654773622n;
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-8524-roster-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  await writeFile(rosterPath, rosterContents(), "utf8");
  const nativeStatSync = fs.statSync;
  let reads = 0;
  context.mock.method(fs, "statSync", (...args: Parameters<typeof nativeStatSync>) => {
    const info = nativeStatSync(...args);
    if (args[0] !== rosterPath || info === undefined) return info;
    reads += 1;
    const inode = reads === 1 ? firstId : secondId;
    return Object.assign(info, { ino: typeof info.ino === "bigint" ? inode : Number(inode) });
  });
  syncBuiltinESMExports();
  try {
    const first = readRosterFileIdentity(rosterPath);
    const second = readRosterFileIdentity(rosterPath);
    assert.equal(matchesRosterFileIdentity(second, first), false);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
