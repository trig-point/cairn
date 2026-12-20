import assert from "node:assert/strict";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/uninstall-files.ts";
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-plan.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/uninstall-bootstrap.ts";
import "../src/snapshot-key-marker.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { domain, request, sandbox, uninstall, put, entryAt } from "./support/uninstall-fixture.mts";

void test("CAI-3199: a configured roster and notification folder lose only the files Cairn writes there, and an emptied configured folder is named", async () => sandbox(async (fixture) => {
  const roster = join(fixture.root, "elsewhere", "roster.json");
  const notify = join(fixture.root, "notify-state");
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as Record<string, unknown>;
  config.fleet = { dispatchRosterPath: roster };
  config.notifications = { hostNodeId: request.nodeId, bindHost: ["10", "0", "0", "208"].join("."), port: 8791, stateDirectory: notify,
    ntfy: { serverUrl: `https://ntfy.${domain}`, topic: "uninstall", token: "a".repeat(32) }, sources: { email: "b".repeat(32) } };
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  const cairn = [roster, `${roster}.lock`, join(dirname(roster), "agent-identities.json"), join(dirname(roster), "agent-identities.json.lock"),
    ...["notifications.db", "notifications.db-wal", "notifications.db-shm", "notifications.log"].map((name) => join(notify, name))];
  const theirs = [join(dirname(roster), "notes.txt"), join(dirname(fixture.paths.configPath), "models.env.backup")];
  for (const path of [...cairn, ...theirs]) await put(path, "bytes\n");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const path of cairn) assert.equal(await entryAt(path), undefined, path);
  for (const path of theirs) assert.ok(await readFile(path), path);
  assert.ok((await lstat(notify)).isDirectory(), "a configured folder is never removed");
  assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${notify}: `) && line.includes("Remove it with: rm -rf")), fixture.output.join("\n"));
  assert.equal(fixture.output.some((line) => line.startsWith(`Kept ${dirname(roster)}`)), false, "a folder that still holds the person's files is not named");
}));

await finishTests();
