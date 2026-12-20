import assert from "node:assert/strict";
import test from "node:test";
import { planeConfigDigest } from "../src/host-install-services.ts";

void test("changing gateway balancers restarts the admission publisher, while relay transport settings do not", () => {
  const config = { modelRelay: { gatewayNodeId: "gateway", balancers: ["claude"], port: 8424 } };
  const initial = planeConfigDigest(JSON.stringify(config));
  assert.equal(planeConfigDigest(JSON.stringify({ modelRelay: { ...config.modelRelay, port: 8425 } })), initial);
  assert.notEqual(planeConfigDigest(JSON.stringify({ modelRelay: { ...config.modelRelay, balancers: ["claude", "codex"] } })), initial);
});
