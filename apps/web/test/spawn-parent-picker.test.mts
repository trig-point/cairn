import assert from "node:assert/strict";
import test from "node:test";

import {
  emptySpawnDraft,
  listSpawnParentOptions,
  resolveSpawnParentNode,
  spawnDraftFromDeepLink,
  updateSpawnDraft,
  readStoredSpawnDraft,
  writeSpawnDraft,
} from "../src/features/spawn/state.ts";
import type { AgentRow, FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";

const MAC = "mac";
const JETLINER = "jetliner";

function row(
  id: string,
  name: string,
  machine: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name,
    machine,
    parentId: null,
    sessionId: `session-${machine}-${id}`,
    paneId: `pane-${machine}-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

function snapshotOf(agents: readonly AgentRow[], machines = [MAC, JETLINER]): FleetSnapshot {
  const feeds: MachineFeed[] = machines.map((machine) => ({
    machine,
    feed: "live",
    since: null,
    actionCapabilities: ["agent.spawn"],
  }));
  return {
    agents: [...agents],
    feeds,
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

void test("B.5: a Mac orchestrator is offered while jetliner is the spawn target", () => {
  const snapshot = snapshotOf([
    row("term_mac_orch", "fable-cairn-orch", MAC, { role: "director" }),
    row("term_jetliner_lane", "jetliner-lane", JETLINER),
  ]);
  const draft = updateSpawnDraft(emptySpawnDraft, "machine", JETLINER);
  const options = listSpawnParentOptions(snapshot);

  assert.deepEqual(options, [
    {
      value: "mac::term_mac_orch",
      label: "fable-cairn-orch (mac)",
      machine: "mac",
      agentId: "term_mac_orch",
      isOrchestrator: true,
      isLinkable: true,
    },
    {
      value: "jetliner::term_jetliner_lane",
      label: "jetliner-lane (jetliner)",
      machine: "jetliner",
      agentId: "term_jetliner_lane",
      isOrchestrator: false,
      isLinkable: false,
      unlinkableReason: "not an orchestrator and sits under none",
    },
  ]);

  const chosen = updateSpawnDraft(draft, "parent", "mac::term_mac_orch");
  assert.equal(chosen.machine, JETLINER);
  assert.equal(chosen.parentNodeId, MAC);
  assert.equal(chosen.parentAgentId, "term_mac_orch");
});

void test("B.5: a parent stub is never offered, and nothing caps the list", () => {
  const laneCount = 30;
  const lanes = Array.from({ length: laneCount }, (unusedValue, laneIndex) => row(
    `term_${String(laneIndex).padStart(2, "0")}`,
    `lane-${String(laneIndex).padStart(2, "0")}`,
    JETLINER,
  ));
  const snapshot = snapshotOf([
    ...lanes,
    row("term_stub", "departed-orch (mac)", MAC, {
      isParentStub: true,
      identityRef: { kind: "name", node: MAC, name: "departed-orch" },
    }),
  ]);
  const options = listSpawnParentOptions(snapshot);

  assert.equal(options.length, laneCount);
  assert.equal(options.some((option) => option.label.startsWith("departed-orch")), false);
});

void test("CAI-1863: a deep link can carry the parent's machine", () => {
  assert.deepEqual(spawnDraftFromDeepLink({
    parent: "term_mac_orch",
    parentMachine: MAC,
  }), {
    parentAgentId: "term_mac_orch",
    parentNodeId: MAC,
  });
});

void test("CAI-1863: submit resolution carries the parent machine across the full target matrix", () => {
  const matrix = [
    { parentMachine: MAC, targetMachine: MAC, expectedParentNodeId: MAC },
    { parentMachine: MAC, targetMachine: JETLINER, expectedParentNodeId: MAC },
    { parentMachine: JETLINER, targetMachine: MAC, expectedParentNodeId: JETLINER },
    { parentMachine: JETLINER, targetMachine: JETLINER, expectedParentNodeId: JETLINER },
  ] as const;

  for (const matrixCell of matrix) {
    const draft = {
      ...emptySpawnDraft,
      machine: matrixCell.targetMachine,
      name: "matrix-child",
      kind: "codex",
      workingDirectory: "/workspace",
      parentAgentId: "term_parent",
      parentNodeId: null,
    };
    const resolution = resolveSpawnParentNode(draft, snapshotOf([
      row("term_parent", "parent", matrixCell.parentMachine),
    ]));

    assert.deepEqual(resolution, {
      kind: "resolved",
      draft: { ...draft, parentNodeId: matrixCell.expectedParentNodeId },
    });
  }
});

void test("CAI-1863: duplicate live parent ids require a choice instead of a guessed machine", () => {
  const draft = {
    ...emptySpawnDraft,
    machine: JETLINER,
    name: "ambiguous-child",
    kind: "codex",
    workingDirectory: "/workspace",
    parentAgentId: "term_duplicate",
    parentNodeId: null,
  };

  assert.deepEqual(resolveSpawnParentNode(draft, snapshotOf([
    row("term_duplicate", "mac-parent", MAC),
    row("term_duplicate", "jetliner-parent", JETLINER),
  ])), {
    kind: "ambiguous",
    parentAgentId: "term_duplicate",
    machines: [JETLINER, MAC],
  });
});

void test("CAI-1863: a stored parent missing from the options is submitted as none", () => {
  const storedDraft = {
    ...emptySpawnDraft,
    machine: JETLINER,
    name: "stale-parent-child",
    kind: "codex",
    workingDirectory: "/workspace",
    parentAgentId: "term_stale",
    parentNodeId: MAC,
  };

  assert.deepEqual(resolveSpawnParentNode(storedDraft, snapshotOf([])), {
    kind: "none",
    draft: { ...storedDraft, parentAgentId: null, parentNodeId: null },
  });
});

void test("CAI-1863: choosing none removes the parent before submit and persistence", () => {
  const chosenDraft = updateSpawnDraft(
    { ...emptySpawnDraft, machine: JETLINER },
    "parent",
    "mac::term_mac_orch",
  );
  const clearedDraft = updateSpawnDraft(chosenDraft, "parent", null);

  assert.deepEqual(resolveSpawnParentNode(clearedDraft, snapshotOf([
    row("term_mac_orch", "fable-cairn-orch", MAC, { role: "orchestrator" }),
  ])), {
    kind: "resolved",
    draft: clearedDraft,
  });

  let storedValue: string | null = null;
  const storage = {
    getItem: (): string | null => storedValue,
    setItem: (_key: string, value: string): void => {
      storedValue = value;
    },
    removeItem: (): void => {
      storedValue = null;
    },
  };
  writeSpawnDraft(clearedDraft, storage);
  assert.deepEqual(readStoredSpawnDraft(storage), clearedDraft);
});
