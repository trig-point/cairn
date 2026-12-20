import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AgentFeedStatusMessage,
  AgentGoneMessage,
  AgentStateMessage,
} from "@cairn/contract";

import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";
import { selectionForRow } from "../src/shared/fleet/selection.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const machines = ["jetliner", "mac"] as const;
const terminals = ["term_1", "term_2", "term_3"] as const;
// Two sessions over three terminals, so rows sharing a session are common.
const sessions = ["session-a", "session-b"] as const;

type Machine = (typeof machines)[number];
type Terminal = (typeof terminals)[number];

interface RosterEntry {
  readonly terminal: Terminal;
  readonly session: (typeof sessions)[number];
  /** The feed carries the launch and then reports it gone before the status. */
  readonly goneBeforeStatus: boolean;
}

type Step =
  | { readonly kind: "state"; readonly machine: Machine; readonly terminal: Terminal; readonly session: string; readonly newLaunch: boolean }
  | { readonly kind: "gone"; readonly machine: Machine; readonly pick: number }
  | { readonly kind: "reconnect"; readonly rosters: Readonly<Record<Machine, readonly RosterEntry[] | null>> }
  | { readonly kind: "bounce"; readonly machine: Machine; readonly roster: readonly RosterEntry[]; readonly rowsBeforeStatus: boolean };

const machineArbitrary = fc.constantFrom(...machines);
const rosterArbitrary = fc.uniqueArray(
  fc.record({
    terminal: fc.constantFrom(...terminals),
    session: fc.constantFrom(...sessions),
    goneBeforeStatus: fc.boolean(),
  }),
  { selector: (entry) => entry.terminal, maxLength: terminals.length },
);
const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("state" as const),
    machine: machineArbitrary,
    terminal: fc.constantFrom(...terminals),
    session: fc.constantFrom(...sessions),
    newLaunch: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("gone" as const), machine: machineArbitrary, pick: fc.nat() }),
  fc.record({
    kind: fc.constant("reconnect" as const),
    rosters: fc.record({
      jetliner: fc.option(rosterArbitrary, { nil: null }),
      mac: fc.option(rosterArbitrary, { nil: null }),
    }),
  }),
  fc.record({
    kind: fc.constant("bounce" as const),
    machine: machineArbitrary,
    roster: rosterArbitrary,
    rowsBeforeStatus: fc.boolean(),
  }),
);

function stateFrame(machine: string, terminal: string, session: string, occurrenceId: string): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: machine,
    agentId: terminal,
    name: `${machine}-${terminal}`,
    sessionId: session,
    paneId: `pane-${terminal}`,
    parentAgentId: null,
    questionId: null,
    occurrenceId,
    state: "waiting",
  };
}

function goneFrame(machine: string, terminal: string, session: string | null, occurrenceId: string): AgentGoneMessage {
  return {
    type: "agent.gone",
    nodeId: machine,
    agentId: terminal,
    sessionId: session,
    paneId: `pane-${terminal}`,
    occurrenceId,
    reason: "pane-closed",
  };
}

function statusFrame(machine: string, status: AgentFeedStatusMessage["status"]): AgentFeedStatusMessage {
  return status === "feed-available"
    ? { type: "agent.feed.status", nodeId: machine, status }
    : { type: "agent.feed.status", nodeId: machine, status, unavailable: "offline", reason: "feed closed" };
}

function rowKeys(snapshot: FleetSnapshot, machine: string): string[] {
  return snapshot.agents
    .filter((agent) => agent.machine === machine)
    .map((agent) => `${agent.id}/${agent.occurrenceId ?? "none"}`)
    .sort();
}

/** Drives the page's live source and checks every feed return against the roster that feed sent. */
class Run {
  public readonly source = new LiveFleetSource({ monotonicNow: () => 0, now: () => "2026-09-29T13:00:00.000Z" });
  private launches = 0;
  // The sidecar sends no agent frames for a machine whose feed it reports unavailable.
  private readonly unavailable = new Set<Machine>();

  public constructor() {
    for (const machine of machines) {
      this.source.receive(statusFrame(machine, "feed-available"));
    }
    this.source.setTransportState("live");
  }

  public apply(step: Step): void {
    switch (step.kind) {
      case "state": {
        if (this.unavailable.has(step.machine)) {
          return;
        }
        const current = this.source.snapshot().agents.find(
          (agent) => agent.machine === step.machine && agent.id === step.terminal,
        );
        const heldLaunch = step.newLaunch ? undefined : current?.occurrenceId;
        const occurrenceId = heldLaunch ?? this.mintLaunch();
        // A launch keeps its session; a new session is a new launch on the wire.
        const session = heldLaunch === undefined ? step.session : current?.sessionId ?? step.session;
        this.source.receive(stateFrame(step.machine, step.terminal, session, occurrenceId));
        return;
      }
      case "gone": {
        if (this.unavailable.has(step.machine)) {
          return;
        }
        const machineRows = this.source.snapshot().agents.filter((agent) => agent.machine === step.machine);
        const departing = machineRows[step.pick % Math.max(1, machineRows.length)];
        if (departing?.occurrenceId !== undefined) {
          this.source.receive(goneFrame(step.machine, departing.id, departing.sessionId, departing.occurrenceId));
        }
        return;
      }
      case "reconnect":
        this.reconnect(step.rosters);
        return;
      case "bounce":
        this.bounce(step.machine, step.roster, step.rowsBeforeStatus);
        return;
    }
  }

  private mintLaunch(): string {
    this.launches += 1;
    return `occurrence-${String(this.launches)}`;
  }

  /** Sends one roster's frames and returns the rows the feed still carries at its status. */
  private sendRoster(machine: Machine, roster: readonly RosterEntry[]): string[] {
    const expected: string[] = [];
    for (const entry of roster) {
      const occurrenceId = this.mintLaunch();
      this.source.receive(stateFrame(machine, entry.terminal, entry.session, occurrenceId));
      if (entry.goneBeforeStatus) {
        this.source.receive(goneFrame(machine, entry.terminal, entry.session, occurrenceId));
      } else {
        expected.push(`${entry.terminal}/${occurrenceId}`);
      }
    }
    return expected.sort();
  }

  // The sidecar replays every available machine's rows, then every machine's status.
  private reconnect(rosters: Readonly<Record<Machine, readonly RosterEntry[] | null>>): void {
    this.source.markTransportUnavailable();
    this.source.beginTransportRecovery();
    const expectedByMachine = new Map<Machine, string[]>();
    for (const machine of machines) {
      const roster = rosters[machine];
      expectedByMachine.set(machine, roster === null ? [] : this.sendRoster(machine, roster));
    }
    for (const machine of machines) {
      const available = rosters[machine] !== null;
      this.receiveStatus(machine, available ? "feed-available" : "feed-unavailable", expectedByMachine.get(machine) ?? []);
    }
    this.source.setTransportState("live");
  }

  // On a live socket the sidecar announces a reopened feed before the daemon's rows arrive.
  private bounce(machine: Machine, roster: readonly RosterEntry[], rowsBeforeStatus: boolean): void {
    this.receiveStatus(machine, "feed-unavailable", []);
    if (rowsBeforeStatus) {
      this.receiveStatus(machine, "feed-available", this.sendRoster(machine, roster));
      return;
    }
    this.receiveStatus(machine, "feed-available", []);
    const expected = this.sendRoster(machine, roster);
    assert.deepEqual(rowKeys(this.source.snapshot(), machine), expected);
  }

  private receiveStatus(machine: Machine, status: AgentFeedStatusMessage["status"], expected: readonly string[]): void {
    const otherMachine = machines.find((candidate) => candidate !== machine) ?? machine;
    const otherBefore = rowKeys(this.source.snapshot(), otherMachine);
    this.source.receive(statusFrame(machine, status));
    if (status === "feed-available") {
      this.unavailable.delete(machine);
    } else {
      this.unavailable.add(machine);
    }
    const snapshot = this.source.snapshot();
    assert.deepEqual(rowKeys(snapshot, machine), [...expected], `${machine} after ${status}`);
    assert.deepEqual(rowKeys(snapshot, otherMachine), otherBefore, `${otherMachine} changed by ${machine}'s ${status}`);
  }
}

function selectedCount(snapshot: FleetSnapshot, pick: number): { rows: number; selected: number } {
  const rows = snapshot.agents.filter((agent) => agent.sessionId !== null);
  const picked = rows[pick % Math.max(1, rows.length)];
  const selection = picked?.sessionId == null ? null : selectionForRow({ ...picked, sessionId: picked.sessionId });
  const markup = renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: snapshot.agents,
    machineFeeds: snapshot.feeds,
    selection,
  }));
  return { rows: rows.length, selected: markup.split('aria-current="true"').length - 1 };
}

void test("after a machine's feed returns the rail shows exactly the occurrences that feed carried, leaves the other machine alone, and selects at most one row", () => {
  fc.assert(fc.property(fc.array(stepArbitrary, { maxLength: 12 }), fc.nat(), (steps, pick) => {
    const run = new Run();
    for (const step of steps) {
      run.apply(step);
    }
    const { rows, selected } = selectedCount(run.source.snapshot(), pick);
    assert.equal(selected, rows === 0 ? 0 : 1);
  }));
});
