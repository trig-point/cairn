import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayCleanupPaths, parseGatewayCleanupStatus, parseGatewayInstance } from "@cairn/contract/fleet";
import { createGatewayCleanupPublisher } from "../src/gateway-keys/status.ts";
import { assertOwnerOnly, privateTempDirectory } from "./private-file-fixtures.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";

void test("status publication preserves node fingerprints and replaces protected files atomically", async () => {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "cleanup-status-")));
  try {
    const directory = join(root, "private"); await mkdir(directory, { mode: 0o700 });
    const statePath = join(directory, "registry.json"); const paths = gatewayCleanupPaths(statePath);
    const diagnostics: string[] = [];
    const publish = await createGatewayCleanupPublisher(statePath, "gateway", "first-instance", (message) => diagnostics.push(message));
    const removal = { nodeId: "member", fingerprint: "a".repeat(64), storeAbsent: true, reason: "probe-unknown" } as const;
    const result = { expected: ["claude"], claude: { available: true, keys: [], cleanup: [removal] } } as const;
    await publish({ generation: 8, admitted: ["gateway"], result });
    const before = await stat(paths.status, { bigint: true });
    await assertOwnerOnly(paths.status);
    const status = parseGatewayCleanupStatus(await readFile(paths.status, "utf8"));
    assert.deepEqual(status.result.claude?.cleanup, [removal]);
    await publish({ generation: 9, admitted: ["gateway"], result });
    assert.notEqual((await stat(paths.status, { bigint: true })).ino, before.ino);
    assert.equal(parseGatewayCleanupStatus(await readFile(paths.status, "utf8")).generation, 9);
    await createGatewayCleanupPublisher(statePath, "gateway", "second-instance", (message) => diagnostics.push(message));
    assert.equal(parseGatewayInstance(await readFile(paths.instance, "utf8")).incarnation, "second-instance");
    assert.equal(parseGatewayCleanupStatus(await readFile(paths.status, "utf8")).incarnation, "first-instance");
    assert.deepEqual(diagnostics, []);
    await linkDirectory(directory, join(root, "redirect"));
    const refused = await createGatewayCleanupPublisher(join(root, "redirect", "registry.json"), "gateway", "unsafe", (message) => diagnostics.push(message));
    await refused({ generation: 10, admitted: ["gateway"], result });
    assert.equal(diagnostics.length, 2);
    for (const message of diagnostics) assert.match(message, /directory unqualified; restore .*redirect access/u);
    assert.equal(parseGatewayCleanupStatus(await readFile(paths.status, "utf8")).generation, 9);
  } finally { await rm(root, { recursive: true, force: true }); }
});
