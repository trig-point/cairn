import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configuredGatewayDockerEndpoint } from "../src/gateway-docker-endpoint.ts";

void test("the gateway Docker endpoint comes only from a gateway config, and a broken config refuses instead of falling back", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-gateway-endpoint-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(configuredGatewayDockerEndpoint({ XDG_CONFIG_HOME: home }), undefined);
  await mkdir(join(home, "cairn"));
  for (const [text, expected] of [[{ mode: "gateway", dockerHost: "ssh://cairn@gateway-guest" }, "ssh://cairn@gateway-guest"], [{ mode: "client", dockerHost: "ssh://cairn@gateway-guest" }, undefined],
    [{ mode: "gateway", dockerHost: "tcp://localhost:2375" }, Error], ["{not json", Error]] as const) {
    await writeFile(join(home, "cairn", "config.json"), typeof text === "string" ? text : JSON.stringify({ connector: { modelGateway: text } }));
    if (expected === Error) assert.throws(() => configuredGatewayDockerEndpoint({ XDG_CONFIG_HOME: home }));
    else assert.equal(configuredGatewayDockerEndpoint({ XDG_CONFIG_HOME: home }), expected);
  }
});
