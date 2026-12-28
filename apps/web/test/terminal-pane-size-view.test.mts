import assert from "node:assert/strict";
import test from "node:test";
import type { PaneSnapshotMessage, ServerMessage } from "@cairn/contract";
import {
  createPaneMachineState,
  paneLeaseChangedEvent,
  reducePaneMachine,
  resizeReplyMatches,
  type PaneConnectionConfig,
  type PaneMachineCommand,
  type PaneMachineEvent,
  type PaneMachineState,
} from "../src/features/terminal/state-machine.ts";
import { LeaseStateStore, type LeaseState } from "../src/features/lease/state.ts";
import { keptGrid } from "../src/features/terminal/fixedSize.ts";
import { fixedSizeNotice } from "../src/shared/paneSize.ts";
import { createPaneSizeSender } from "../src/features/transport/pane-size.ts";

const paneConfig: PaneConnectionConfig = { nodeId: "node-1", sessionId: "session-1", paneId: "pane-1" };
const ownFit = { width: 150, height: 44 } as const;
const watchedGrid = { width: 90, height: 30 } as const;

type Step = Readonly<{ state: PaneMachineState; commands: readonly PaneMachineCommand[] }>;

function run(state: PaneMachineState, ...events: readonly PaneMachineEvent[]): Step {
  const commands: PaneMachineCommand[] = [];
  let current = state;
  for (const event of events) {
    const transition = reducePaneMachine(current, event);
    commands.push(...transition.commands);
    current = transition.state;
  }
  return { state: current, commands };
}

function resizes(step: Step): Readonly<{ requestId: string; epoch: number; width: number; height: number }>[] {
  return step.commands.flatMap((command) => command.type === "resize" && "epoch" in command.message
    ? [{
        requestId: command.message.requestId,
        epoch: command.message.epoch,
        width: command.message.geometry.width,
        height: command.message.geometry.height,
      }]
    : []);
}

function snapshot(state: PaneMachineState, geometry: PaneSnapshotMessage["geometry"] = watchedGrid): PaneMachineEvent {
  const message: PaneSnapshotMessage = {
    type: "pane.snapshot",
    full: true,
    geometry,
    epochReason: "resubscribe",
    requestId: state.activeAttachRequestId ?? "none",
    paneId: state.paneId,
    epoch: 1,
    sequence: 0,
    truncated: false,
    data: "",
  };
  return { type: "server-message", message };
}

/** A page watching the pane: its grid is the pane's, and its own fit is what it would size it to. */
function attachedPage(leaseKind: string | undefined, config: PaneConnectionConfig = paneConfig): PaneMachineState {
  let state = run(
    createPaneMachineState(config),
    { type: "browser-resized", geometry: watchedGrid, resizeTarget: watchedGrid, ownFit },
    { type: "socket-status", status: "authenticated" },
  ).state;
  state = run(state, snapshot(state)).state;
  if (leaseKind !== undefined) {
    state = run(state, { type: "lease-changed", authority: { kind: leaseKind, epoch: 1 } }).state;
  }
  return state;
}

type PaneResizedReply = Extract<
  ServerMessage,
  { type: "pane.resized" }
>;

function resized(requestId: string, overrides: Partial<PaneResizedReply> = {}): ServerMessage {
  return {
    type: "pane.resized",
    requestId,
    nodeId: "node-1",
    paneId: "pane-1",
    geometry: ownFit,
    outcome: "applied",
    requested: ownFit,
    confirmed: "rows",
    ...overrides,
  };
}

void test("a page with no holder sends its own fit once it has viewed the attached pane", () => {
  const page = attachedPage("unclaimed");
  assert.deepEqual(resizes(run(page)), []);
  const viewed = run(page, { type: "viewed" });
  assert.deepEqual(resizes(viewed).map(({ width, height, epoch }) => ({ width, height, epoch })), [
    { ...ownFit, epoch: 1 },
  ]);
  assert.equal(viewed.state.latestResizeSend?.kind, "view");
  assert.deepEqual(resizes(run(viewed.state, { type: "viewed" })).length, 1, "each view is sent again");
});

void test("a view before the pane is attached waits for the attach and then sends once", () => {
  let state = run(
    createPaneMachineState(paneConfig),
    { type: "browser-resized", geometry: watchedGrid, resizeTarget: watchedGrid, ownFit },
    { type: "lease-changed", authority: { kind: "lease-unknown", epoch: 1 } },
    { type: "viewed" },
    { type: "socket-status", status: "authenticated" },
  ).state;
  const attached = run(state, snapshot(state));
  assert.deepEqual(resizes(attached).map(({ width, height }) => ({ width, height })), [ownFit]);
  state = attached.state;
  assert.equal(state.viewPending, false);
});

void test("a view during another page's hold is kept, and sent once the hold is released", () => {
  const held = run(attachedPage("held-by-someone-else"), { type: "viewed" });
  assert.deepEqual(resizes(held), [], "nothing the sidecar would refuse is sent");
  const released = run(held.state, { type: "lease-changed", authority: { kind: "unclaimed", epoch: 1 } });
  assert.deepEqual(resizes(released).map(({ width, height }) => ({ width, height })), [ownFit]);
});

void test("another page's hold that lapses sends the open page's own fit once", () => {
  for (const reason of ["expired", "disconnected"]) {
    const held = run(attachedPage("held-by-someone-else"), { type: "view-focus-changed", focused: true });
    assert.deepEqual(resizes(held), []);
    const lapsed = paneLeaseChangedEvent({ kind: "stale-owner", epoch: 1, reason });
    const ended = run(held.state, lapsed);
    assert.deepEqual(resizes(ended).map(({ width, height }) => ({ width, height })), [ownFit], reason);
    assert.deepEqual(resizes(run(ended.state, lapsed)), [], "one size per change");
  }
  const refused = run(attachedPage("held-by-someone-else"), { type: "view-focus-changed", focused: true },
    paneLeaseChangedEvent({ kind: "stale-owner", epoch: 2, reason: "stale-owner" }));
  assert.deepEqual(resizes(refused), [], "a refusal does not say the other hold ended");
});

const look: PaneMachineEvent = { type: "view-focus-changed", focused: true };
const away: PaneMachineEvent = { type: "view-focus-changed", focused: false };

/** Another page's hold lapses while this page is not looked at; then it is looked at again. */
function lapseUnseen(...events: readonly PaneMachineEvent[]): void {
  const lapsed = paneLeaseChangedEvent({ kind: "stale-owner", epoch: 1, reason: "disconnected" });
  const ended = run(attachedPage("held-by-someone-else"), ...events, lapsed);
  assert.deepEqual(resizes(ended), []);
  assert.deepEqual(resizes(run(ended.state, look)).map(({ width, height }) => ({ width, height })), [ownFit]);
}

void test("a page focused and then blurred sends no size at the lapse, and one at the next look", () => {
  lapseUnseen(look, away);
});

void test("a page viewed without focus and then hidden sends no size at the lapse, and one at the next look", () => {
  lapseUnseen(away, { type: "viewed" }, away);
});

void test("a focused page that had already viewed sends its fit again when another page's hold ends", () => {
  const viewed = run(attachedPage("unclaimed"), { type: "view-focus-changed", focused: true });
  assert.equal(resizes(viewed).length, 1);
  const taken = run(viewed.state, { type: "lease-changed", authority: { kind: "held-by-someone-else", epoch: 2 } });
  assert.deepEqual(resizes(taken), [], "looking does not take the pane from its holder");
  const released = run(taken.state, { type: "lease-changed", authority: { kind: "unclaimed", epoch: 2 } });
  assert.deepEqual(resizes(released).map(({ width, height }) => ({ width, height })), [ownFit]);
  const unfocused = run(taken.state, { type: "view-focus-changed", focused: false },
    { type: "lease-changed", authority: { kind: "unclaimed", epoch: 2 } });
  assert.deepEqual(resizes(unfocused), [], "a page nobody looks at sends nothing");
});

void test("a non-holder's fit change is sent while the page is visible and focused, and not otherwise", () => {
  const page = attachedPage("unclaimed");
  const narrower = { width: 120, height: 44 } as const;
  const unfocused = run(page, { type: "browser-resized", geometry: watchedGrid, resizeTarget: watchedGrid, ownFit: narrower });
  assert.deepEqual(resizes(unfocused), []);
  const focused = run(page, { type: "view-focus-changed", focused: true });
  assert.equal(resizes(focused).length, 1, "becoming visible and focused is a view");
  const fitChange = run(focused.state, {
    type: "browser-resized",
    geometry: watchedGrid,
    resizeTarget: watchedGrid,
    ownFit: narrower,
  });
  assert.deepEqual(resizes(fitChange).map(({ width, height }) => ({ width, height })), [narrower]);
  const sameFit = run(fitChange.state, { type: "browser-resized", geometry: watchedGrid, resizeTarget: watchedGrid, ownFit: narrower });
  assert.deepEqual(resizes(sameFit), [], "an unchanged fit is not a fit change");
});

void test("a differing-row revert answering the latest send marks the pane reverted", () => {
  const sent = run(attachedPage("unclaimed"), { type: "viewed" });
  const requestId = sent.state.latestResizeSend!.requestId;
  const revert = resized(requestId, { geometry: { width: ownFit.width, height: 30 }, outcome: "reverted" });
  assert.equal(resizeReplyMatches(sent.state, revert), true, "a revert is matched by its request, not its rows");
  const reverted = run(sent.state, { type: "server-message", message: revert }).state;
  assert.equal(reverted.resizeReverted, true);
});

void test("a viewer repaints at each applied grid and recovers the latest grid after a stall", () => {
  const clipped = { width: 62, height: 62 };
  const wide = { width: 225, height: 62 };
  const resizedWindow = { width: 180, height: 48 };
  let state = run(attachedPage("lease-unknown"), {
    type: "browser-resized", geometry: clipped, resizeTarget: wide, ownFit: wide,
  }).state;
  state = run(state, snapshot(state, clipped)).state;
  for (const grid of [wide, resizedWindow]) {
    const sent = run(state, {
      type: "browser-resized", geometry: state.geometry, resizeTarget: grid, ownFit: grid,
    }, { type: "viewed" });
    const requestId = resizes(sent).at(-1)?.requestId;
    assert.ok(requestId);
    const settled = run(sent.state, {
      type: "server-message", message: resized(requestId, { geometry: grid, requested: grid }),
    });
    const attach = settled.commands.find((command) => command.type === "attach");
    assert.deepEqual(attach?.message.geometry, grid, `applied ${grid.width} columns after ${state.geometry?.width}`);
    const painted = reducePaneMachine(settled.state, snapshot(settled.state, grid));
    assert.deepEqual(painted.frame?.geometry, grid);
    state = painted.state;
  }
  const recovered = run(state, { type: "stream-stalled", requestId: undefined });
  const attach = recovered.commands.find((command) => command.type === "attach");
  assert.deepEqual(attach?.message.geometry, resizedWindow);
  const repainted = reducePaneMachine(recovered.state, snapshot(recovered.state, resizedWindow));
  assert.deepEqual(repainted.frame?.geometry, resizedWindow);
});

void test("a reply from a previous occurrence with a coincidentally equal geometry is ignored", () => {
  const before = run(attachedPage("unclaimed", { ...paneConfig, occurrenceId: "occ-1" }), { type: "viewed" });
  const earlierId = before.state.latestResizeSend!.requestId;
  let moved = run(before.state, {
    type: "config-changed",
    config: { ...paneConfig, occurrenceId: "occ-2" },
  }).state;
  moved = run(moved, snapshot(moved), { type: "lease-changed", authority: { kind: "unclaimed", epoch: 1 } }).state;
  const reply = resized(earlierId, { outcome: "reverted", geometry: ownFit });
  assert.equal(resizeReplyMatches(moved, reply), false);
  assert.notEqual(run(moved, { type: "server-message", message: reply }).state.resizeReverted, true);
});

const agentKey = { nodeId: "node-1", sessionId: "session-1" } as const;

function holdGrant(epoch: number) {
  return {
    type: "lease.granted", ...agentKey, requestId: "lease-replay", ownerId: "page-a", epoch,
    expiresAt: "2026-09-05T12:05:00.000Z",
  } as const;
}

/**
 * A viewed page that read another page's hold, lost its connection and is subscribed again. Its
 * resizes are the ones the pane machine sends for the readings the lease store publishes.
 */
function reconnectedPage(): Readonly<{
  store: LeaseStateStore;
  sent: () => unknown[];
  runTimeLimit: () => void;
}> {
  let timeLimit = (): void => assert.fail("no replay wait was started");
  const store = new LeaseStateStore({
    schedule: (_delayMs, callback) => {
      timeLimit = callback;
      return () => undefined;
    },
  });
  let page = attachedPage(undefined);
  const commands: PaneMachineCommand[] = [];
  const feed = (...events: readonly PaneMachineEvent[]): void => {
    const step = run(page, ...events);
    page = step.state;
    commands.push(...step.commands);
  };
  store.subscribe((_key, reading: LeaseState) => feed(paneLeaseChangedEvent(reading)));
  store.setConnectionIdentity("page-b");
  store.receive(holdGrant(3));
  feed({ type: "viewed" });
  store.markConnectionLost();
  store.beginResumeSettling();
  store.beginRosterReplay();
  store.setConnectionIdentity("page-b");
  return {
    store,
    sent: () => resizes({ state: page, commands }).map(({ width, height }) => ({ width, height })),
    runTimeLimit: () => timeLimit(),
  };
}

void test("a hold that ended while the page was offline sends the page's size once the replay is over", () => {
  const page = reconnectedPage();
  assert.deepEqual(page.sent(), []);
  page.store.endRosterReplay();
  page.store.endRosterReplay();
  assert.deepEqual(page.sent(), [ownFit]);
});

void test("a hold the replay names again, at a lower epoch, stays another page's", () => {
  const page = reconnectedPage();
  page.store.receive(holdGrant(1));
  page.store.endRosterReplay();
  assert.equal(page.store.get(agentKey).kind, "held-by-someone-else");
  assert.deepEqual(page.sent(), []);
});

void test("a replay wait that reaches its time limit ends no hold", () => {
  const page = reconnectedPage();
  page.runTimeLimit();
  assert.equal(page.store.isResumeSettling(), false);
  assert.equal(page.store.get(agentKey).kind, "held-by-someone-else");
  assert.deepEqual(page.sent(), []);
});

void test("a hold learned after the replay is over survives a later status", () => {
  const page = reconnectedPage();
  page.store.endRosterReplay();
  page.store.beginClaim(agentKey, "claim-b");
  page.store.receive({
    type: "lease.rejected", ...agentKey, requestId: "claim-b", reason: "already-owned", ownerId: "page-c", epoch: 3,
  });
  page.store.endRosterReplay();
  assert.equal(page.store.get(agentKey).kind, "held-by-someone-else");
});

void test("this page's own hold, named for a row not listed yet, is not read as ended", () => {
  const page = reconnectedPage();
  page.store.receive({ ...holdGrant(4), ownerId: "page-b" });
  page.store.endRosterReplay();
  assert.equal(page.store.get(agentKey).kind, "held-by-someone-else");
  assert.deepEqual(page.sent(), []);
  page.store.observeListed(agentKey, "occurrence-1");
  assert.equal(page.store.get(agentKey).kind, "yours");
});

void test("a view of a kept pane sends no size, holding the input or with a keyboard open, and sends its own once released", () => {
  const keyboardOpen: PaneMachineEvent = { type: "browser-resized", geometry: watchedGrid, resizeTarget: { width: 48, height: 12 }, ownFit: { width: 48, height: 12 } };
  const fixed: PaneMachineEvent = { type: "fixed-size-changed", fixed: true };
  const release: PaneMachineEvent = { type: "fixed-size-changed", fixed: false };
  const holder = run(attachedPage(undefined), fixed, { type: "lease-changed", authority: { kind: "yours", epoch: 1 } }, keyboardOpen, { type: "viewed" });
  assert.deepEqual(resizes(holder), [], "the view that holds the input");
  const other = run(attachedPage("unclaimed"), fixed, keyboardOpen, { type: "view-focus-changed", focused: true }, { type: "viewed" });
  assert.deepEqual(resizes(other), [], "a second view");
  assert.deepEqual(resizes(run(holder.state, release)).map(({ width, height }) => ({ width, height })), [{ width: 48, height: 12 }]);
});

void test("a view draws the kept grid, and the machine's own only when the size cannot be kept", () => {
  const kept = { width: 120, height: 40 };
  const states = ["off", "kept", "setting", "cannot-keep", "unavailable", undefined] as const;
  assert.deepEqual(states.map((state) => keptGrid(state, 90, 30)), [undefined, kept, kept, { width: 90, height: 30 }, undefined, undefined]);
  assert.deepEqual(keptGrid("cannot-keep", undefined, undefined), kept);
});

void test("a press the host did not save answers false, by its result or its error", async () => {
  const sent: string[] = [];
  const sender = createPaneSizeSender((payload) => { sent.push((JSON.parse(payload) as { requestId: string }).requestId); return true; });
  const target = { nodeId: "node-1", paneId: "pane-1", cairnAgentId: "cairn-one" };
  const presses = [sender.press(target, true), sender.press(target, true), sender.press(target, false)];
  sender.receive({ type: "agent.pane-size.set.result", requestId: sent[0]!, outcome: "unavailable" });
  sender.receive({ type: "error", requestId: sent[1]!, code: "unauthorized", message: "no" });
  sender.receive({ type: "agent.pane-size.set.result", requestId: sent[2]!, outcome: "done" });
  assert.deepEqual(await Promise.all(presses), [false, false, true]);
  assert.equal(await createPaneSizeSender(() => false).press(target, true), false);
});

void test("once a pane is kept an attach names the kept grid, never a resize that had timed out", () => {
  const sent = run(attachedPage(undefined), { type: "lease-changed", authority: { kind: "yours", epoch: 1 } });
  const timedOut = run(sent.state, { type: "resize-timed-out", requestId: sent.state.latestResizeSend!.requestId, nativeGeometry: watchedGrid });
  const fixed = run(timedOut.state, { type: "fixed-size-changed", fixed: true });
  assert.equal(fixed.state.resizeRecovery ?? false, false);
  const attached = run(fixed.state, { type: "socket-status", status: "reconnecting" }, { type: "socket-status", status: "authenticated" });
  const attach = attached.commands.find((command) => command.type === "attach");
  assert.deepEqual(attach?.type === "attach" && "geometry" in attach.message ? attach.message.geometry : undefined, { width: 120, height: 40 });
});

void test("the switch's line says what failed for this agent only, and why it cannot be pressed", () => {
  assert.equal(fixedSizeNotice("off", "a", "a"), "Not saved");
  assert.equal(fixedSizeNotice("off", "a", "b"), undefined);
  assert.equal(fixedSizeNotice("cannot-keep", undefined, "a"), "Can't keep the size.");
  assert.equal(fixedSizeNotice("unavailable", undefined, "a"), "Not available on the host");
  assert.equal(fixedSizeNotice("kept", undefined, "a"), undefined);
});

void test("a kept size that cannot be kept draws and attaches the rows the pane has when only those are known", () => {
  const grid = keptGrid("cannot-keep", undefined, 55);
  assert.deepEqual(grid, { width: 120, height: 55 });
  assert.deepEqual(keptGrid("setting", undefined, 55), { width: 120, height: 40 });
  const fixed = run(attachedPage(undefined), { type: "fixed-size-changed", fixed: true, grid });
  const attached = run(fixed.state, { type: "socket-status", status: "reconnecting" }, { type: "socket-status", status: "authenticated" });
  const attach = attached.commands.find((command) => command.type === "attach");
  assert.deepEqual(attach?.type === "attach" && "geometry" in attach.message ? attach.message.geometry : undefined, grid);
});
