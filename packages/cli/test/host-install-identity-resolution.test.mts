import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { parseInstallArguments } from "../src/cli-main.ts";
import { resolveHostInstallRequest } from "../src/host-install-config.ts";

const domain = ["example", "test"].join(".");

async function sandbox(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>): Promise<void> {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

async function fixture() {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-host-resolution-"));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, "saved-host");
  const config = buildHostInstallConfig({ nodeId: "saved-host", browserOrigin: `https://browser.${domain}`,
    uplinkHostname: `uplink.${domain}`, tunnelName: "cairn", reviewResearchHostNodeId: "research-node",
    environment, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  await mkdir(dirname(paths.configPath), { recursive: true });
  await mkdir(dirname(paths.recordPath), { recursive: true });
  await writeFile(paths.configPath, JSON.stringify(config));
  return { root, environment, paths, config };
}

function parsed(nodeId?: string, hostname = "other-host") {
  const request = parseInstallArguments(["install", "--role", "host", ...(nodeId === undefined ? [] : ["--node-id", nodeId])], hostname);
  if (request.role !== "host") assert.fail("expected a host request");
  return request;
}

void test("saved identity resolves verbatim without reading a broken record or validating the discarded default", async () => sandbox(async (state) => {
  await mkdir(state.paths.recordPath);
  for (const input of [parsed(undefined, "bad/default"), parsed("saved-host")]) {
    const result = await resolveHostInstallRequest(input, state.environment);
    assert.deepEqual(result, { request: { role: "host", nodeId: "saved-host", overwrite: false } });
    if (!("request" in result)) assert.fail("resolution refused");
    assert.equal(Object.hasOwn(result.request, "nodeIdDefaulted"), false);
    assert.deepEqual(await resolveHostInstallRequest(result.request, state.environment), result);
  }
}));
