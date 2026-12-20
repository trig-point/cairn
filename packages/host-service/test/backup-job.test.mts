import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { backupJobServiceSpec, PINNED_NODE_VERSION, readNodeProgramVersion } from "../src/index.ts";

void test("the backup job runs cairn backup run on its job file once per interval, with only HOME and no agent CLI", () => {
  const spec = backupJobServiceSpec({
    target: { kind: "launchd", label: "cairn-backup-canonical" },
    role: "canonical",
    nodeProgram: "/opt/node/bin/node",
    cliPath: "/opt/cairn/packages/cli/dist/bin.js",
    jobPath: "/opt/state/cairn/backup/canonical/job.json",
    intervalSeconds: 3600,
    homeDirectory: "/opt/home",
  });

  assert.deepEqual(spec, {
    target: { kind: "launchd", label: "cairn-backup-canonical" },
    program: "/opt/node/bin/node",
    arguments: ["/opt/cairn/packages/cli/dist/bin.js", "backup", "run", "--job", "/opt/state/cairn/backup/canonical/job.json"],
    workingDirectory: "/opt/state/cairn/backup/canonical",
    environment: { HOME: "/opt/home" },
    agentCommands: [],
    run: { kind: "every", intervalSeconds: 3600 },
  });
});

void test("the pinned Node is the repository's engines.node", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as { engines: { node: string } };
  assert.equal(PINNED_NODE_VERSION, `v${manifest.engines.node}`);
});

void test("the real version reader reports this Node's version and nothing for a program that cannot run", async () => {
  assert.equal(await readNodeProgramVersion(process.execPath), process.version);
  assert.equal(await readNodeProgramVersion(join(tmpdir(), "cairn-no-such-node")), undefined);
});
