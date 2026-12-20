#!/usr/bin/env node
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { runInstall } from "./support/isolated-install-commands.mts";
import { fixtureCliResolver, fixtureLaunchctl } from "./host-install-fixture.mts";

const home = process.env.HOME;
const source = process.argv[2];
assert.ok(home !== undefined && source !== undefined);
assert.ok(!Object.keys(process.env).some((name) => name.startsWith("AIDB_") || name === "CAIRN_CORPUS_WRITE_LOCK_DB"));
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const domain = ["example", "test"].join(".");
const supervisor = fixtureLaunchctl(join(home, "scheduler-fixture", "host-agents"));
const output: string[] = [];
const result = await runInstall({
  role: "host", nodeId: "scratch-host", overwrite: false,
  browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/cai-2271-fixture.git`, reviewResearchHost: "scratch-host",
  snapshotProducerRoot: source,
}, { docker: ABSENT_DOCKER,
  environment: process.env, platform: "darwin", repositoryRoot, runningNodeVersion: process.version,
  host: { manager: supervisor.manager, resolveCli: fixtureCliResolver, readiness: () => Promise.resolve({ ready: true }) },
  print: (line) => { if (!line.startsWith("Sidecar passphrase") && !line.startsWith("6.")) output.push(line); },
  warn: () => {},
});
assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
process.stdout.write(`${JSON.stringify({ paths: resolveHostInstallPaths(process.env, "scratch-host"), output, supervisor: "host-service scheduler/readiness fixture" })}\n`);
