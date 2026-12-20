import assert from "node:assert/strict";
import test from "node:test";
import { effectiveFleetRole, fleetNodeRoleSchema } from "../src/fleet.ts";

void test("the plane's own node is host with or without a self row, and other nodes take their row's role", () => {
  const rows = [
    { nodeId: "plane", role: "director" as const },
    { nodeId: "lead", role: "orchestrator" as const },
    { nodeId: "worker" },
  ];
  assert.equal(effectiveFleetRole("plane", "plane", rows), "host");
  assert.equal(effectiveFleetRole("plane", "plane", rows.slice(1)), "host");
  assert.equal(effectiveFleetRole("plane", "lead", rows), "orchestrator");
  assert.equal(effectiveFleetRole("plane", "worker", rows), "member");
  assert.equal(effectiveFleetRole("plane", "stranger", rows), undefined);
  assert.equal(fleetNodeRoleSchema.safeParse("host").success, false, "host is not a role that carries standing");
});
