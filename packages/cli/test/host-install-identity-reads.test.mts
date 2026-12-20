import assert from "node:assert/strict";
import * as filesystem from "node:fs/promises";
import { join } from "node:path";
import test, { mock } from "node:test";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";

const domain = ["example", "test"].join(".");
const environment = { HOME: join(process.cwd(), "uncreated-resolution-proof") };
const paths = resolveHostInstallPaths(environment, "saved-host");
const config = buildHostInstallConfig({ nodeId: "saved-host", browserOrigin: `https://browser.${domain}`,
  uplinkHostname: `uplink.${domain}`, tunnelName: "cairn", reviewResearchHostNodeId: "research-node",
  environment, repositoryRoot: environment.HOME, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
const reads: string[] = [];
mock.module("node:fs/promises", { namedExports: { ...filesystem, readFile: (path: unknown) => {
  reads.push(String(path));
  assert.equal(path, paths.configPath, "identity selection opened a path outside the config");
  return Promise.resolve(JSON.stringify(config));
} } });
const { resolveHostInstallRequest } = await import("../src/host-install-config.ts");

void test("conflicting explicit identity reads only the config, before any ID-derived path", async () => {
  for (const nodeId of ["other-host", "Saved-Host"]) for (const overwrite of [false, true]) {
    reads.length = 0;
    assert.deepEqual(await resolveHostInstallRequest({ role: "host", nodeId, overwrite }, environment), {
      refused: `${paths.configPath}:daemon.nodeId cannot change`,
    });
    assert.deepEqual(reads, [paths.configPath]);
  }
});

void test("selection uses saved identity without opening the record or any ID-derived file", async () => {
  reads.length = 0;
  assert.deepEqual(await resolveHostInstallRequest({ role: "host", nodeId: "bad/default", nodeIdDefaulted: true, overwrite: false }, environment), {
    request: { role: "host", nodeId: "saved-host", overwrite: false },
  });
  assert.deepEqual(reads, [paths.configPath]);
});
