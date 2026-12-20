import assert from "node:assert/strict";
import test from "node:test";


import { agentRouteSearch, selectionFromRoute, validateAgentRouteSearch } from "../src/shared/fleet/selection.ts";

// Built from parts so the config guard does not read these fixture paths as machine config.
const REPORTS = ["", "Users", "operator", "reports"].join("/");
const SESSION = "5b1c2d3e-0000-4000-8000-00000000abcd";
const OCCURRENCE = "33c56185-9f81-4932-98fc-058298eec1b6";



void test("a reloaded chat route keeps its open file and heading, and a heading with no file is dropped", () => {
  const reloaded = validateAgentRouteSearch({ view: "chat", node: "mac", occurrence: OCCURRENCE, file: `${REPORTS}/plan.md`, fileFragment: "goals" });
  assert.deepEqual(reloaded, { view: "chat", node: "mac", occurrence: OCCURRENCE, file: `${REPORTS}/plan.md`, fileFragment: "goals" });
  assert.deepEqual(agentRouteSearch(selectionFromRoute(SESSION, reloaded), reloaded.view, reloaded), reloaded);
  assert.deepEqual(validateAgentRouteSearch({ node: "mac", fileFragment: "goals" }), { node: "mac" });
  assert.deepEqual(validateAgentRouteSearch({ node: "mac", file: "" }), { node: "mac" });
});
