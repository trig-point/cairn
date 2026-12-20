import assert from "node:assert/strict";
import test from "node:test";
import {
  createPaneMachineState,
  reducePaneMachine,
  type PaneConnectionConfig,
  type PaneMachineCommand,
  type PaneMachineState,
} from "../src/features/terminal/state-machine.ts";

const paneConfig: PaneConnectionConfig = {
  nodeId: "jetliner",
  sessionId: "session-1",
  paneId: "w1D:p1",
};

const holdsLease = { kind: "yours", epoch: 7 } as const;

function attachedHolder(): PaneMachineState {
  let state = createPaneMachineState(paneConfig);
  state = reducePaneMachine(state, { type: "socket-status", status: "authenticated" }).state;
  state = reducePaneMachine(state, { type: "lease-changed", authority: holdsLease }).state;
  return state;
}

function resizeCommands(commands: readonly PaneMachineCommand[]): PaneMachineCommand[] {
  return commands.filter((command) => command.type === "resize");
}

void test("a fit change re-emits a resize at the new size but not at an unchanged one", () => {
  let state = attachedHolder();
  const first = reducePaneMachine(state, {
    type: "browser-resized",
    geometry: { width: 180, height: 50 },
  });
  assert.equal(resizeCommands(first.commands).length, 1);
  state = first.state;

  const unchanged = reducePaneMachine(state, {
    type: "browser-resized",
    geometry: { width: 180, height: 50 },
  });
  assert.deepEqual(resizeCommands(unchanged.commands), [], "an unchanged fit sends nothing");

  const changed = reducePaneMachine(unchanged.state, {
    type: "browser-resized",
    geometry: { width: 100, height: 30 },
  });
  const resizes = resizeCommands(changed.commands);
  assert.equal(resizes.length, 1);
  const message = resizes[0]!.type === "resize" ? resizes[0]!.message : undefined;
  assert.deepEqual(message?.geometry, { width: 100, height: 30 });
});

void test("losing the lease stops the viewer resizing", () => {
  let state = attachedHolder();
  state = reducePaneMachine(state, {
    type: "browser-resized",
    geometry: { width: 180, height: 50 },
  }).state;
  state = reducePaneMachine(state, { type: "lease-changed", authority: undefined }).state;
  const transition = reducePaneMachine(state, {
    type: "browser-resized",
    geometry: { width: 90, height: 28 },
  });
  assert.deepEqual(resizeCommands(transition.commands), []);
});
