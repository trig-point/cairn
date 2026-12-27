import assert from "node:assert/strict";
import test from "node:test";
import { GATEWAY_ROUTE_LABEL, type LaunchRoutes } from "@cairn/contract/fleet";
import { createGatewayStartRefusal } from "../src/gateway-accounts.ts";
import { GatewayPause } from "../src/gateway-pause.ts";
import { startStageRun } from "./spawn-stages-harness.mts";

const gateway = { route: "configured", label: GATEWAY_ROUTE_LABEL };
const routes = { claude: gateway, codex: { route: "none" }, gemini: gateway } as unknown as LaunchRoutes;

void test("while the gateways move a start through them is refused, and one let through is held for its whole time", async () => {
  const clock = { now: 1_000_000 };
  let moving = false;
  const pause = new GatewayPause({ paused: () => Promise.resolve(moving), now: () => clock.now, transitMilliseconds: 1_000 });
  const refusal = createGatewayStartRefusal({ launchRoutesFor: () => routes, moving: () => moving, pause, startMilliseconds: 30_000 });
  clock.now += 600_000;
  assert.equal(refusal("node", "claude", false), undefined);
  moving = true;
  assert.deepEqual([refusal("node", "claude", false), refusal("node", "gemini", false), refusal("node", "codex", true)],
    ["Gateways are moving", "Gateways are moving", "Gateways are moving"]);
  assert.equal(refusal("node", "codex", false), undefined, "its own sign-in");
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["start"] });
  clock.now += 30_999;
  assert.equal((await pause.state()).state, "waiting");
  clock.now += 1;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
  moving = false;
  assert.equal(refusal("node", "claude", false), undefined);
});

void test("the pause isn't reached while a connected machine has not said it heard", async () => {
  const clock = { now: 0 };
  let unheard = ["office-mac"];
  const pause = new GatewayPause({ paused: () => Promise.resolve(true), now: () => clock.now, unheard: () => unheard });
  clock.now = 600_000;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["machine:office-mac"] });
  unheard = [];
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
});

void test("a spawn the move refuses reaches no machine and says why", async () => {
  const run = await startStageRun(undefined, { gatewayStartRefusal: () => "Gateways are moving" });
  const answer = await run.finished;
  assert.equal(answer.type === "error" && answer.message, "Gateways are moving");
  assert.deepEqual(run.harness.dispatcher.actions, []);
});

void test("only a route reported as none starts during a move: no report and another label are refused and held", async () => {
  const pause = new GatewayPause({ paused: () => Promise.resolve(true), now: () => 0 });
  let reported: LaunchRoutes | undefined;
  const refusal = createGatewayStartRefusal({ launchRoutesFor: () => reported, moving: () => true, pause, startMilliseconds: 30_000 });
  assert.equal(refusal("node", "claude", false), "Gateways are moving", "no route reported");
  reported = { claude: { route: "configured", label: "another proxy" } } as unknown as LaunchRoutes;
  assert.equal(refusal("node", "claude", false), "Gateways are moving", "another label");
  assert.equal(refusal("node", "muse", false), undefined);
  let moving = false;
  const holding = createGatewayStartRefusal({ launchRoutesFor: () => undefined, moving: () => moving, pause, startMilliseconds: 30_000 });
  assert.equal(holding("node", "codex", false), undefined);
  moving = true;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["restart", "start"] });
});
