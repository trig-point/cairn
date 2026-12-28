import assert from "node:assert/strict";
import test from "node:test";
import { GATEWAY_ROUTE_LABEL, type LaunchRoutes } from "@cairn/contract/fleet";
import { createGatewayStartRefusal } from "../src/gateway-accounts.ts";
import { GatewayPause } from "../src/gateway-pause.ts";
import { startStageRun } from "./spawn-stages-harness.mts";

const gateway = { route: "configured", label: GATEWAY_ROUTE_LABEL };
const routes = { claude: gateway, codex: { route: "none" }, gemini: { route: "configured", label: "Gemini gateway" },
  muse: { route: "configured", label: "Muse gateway" } } as unknown as LaunchRoutes;

void test("while the gateways move a start through them is refused, and one on its own sign-in is not", () => {
  let moving = false;
  const refusal = createGatewayStartRefusal({ launchRoutesFor: () => routes, moving: () => moving });
  assert.equal(refusal("node", "claude", false), undefined);
  moving = true;
  assert.deepEqual([refusal("node", "claude", false), refusal("node", "gemini", false), refusal("node", "codex", true), refusal("node", "muse", false)],
    ["Gateways are moving", "Gateways are moving", "Gateways are moving", "Gateways are moving"]);
  assert.equal(refusal("node", "codex", false), undefined);
  const unreported = createGatewayStartRefusal({ launchRoutesFor: () => undefined, moving: () => true });
  assert.deepEqual([unreported("node", "claude", false), unreported("node", "muse", false), unreported("node", "grok", false)], ["Gateways are moving", "Gateways are moving", undefined]);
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
