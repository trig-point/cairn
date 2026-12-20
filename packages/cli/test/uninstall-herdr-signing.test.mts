import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveHerdrSigningStateDirectory } from "@cairn/contract/config";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/uninstall-herdr-signing.ts";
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
import { type Fixture, sandbox, uninstallContext, uninstall, put, SIGNING_HASH, LOGIN_KEYCHAIN, fakeSigningTools, plantRollbackRecord } from "./support/uninstall-fixture.mts";

const IDENTITY_LINE = `Kept the keychain identity herdr local code signing (${SIGNING_HASH}). Remove it with: security delete-identity -Z ${SIGNING_HASH} '${LOGIN_KEYCHAIN}'`;

const SCREEN_RECORDING_LINE = "Kept herdr's Screen Recording permission. Remove it in System Settings > Privacy & Security > Screen & System Audio Recording.";

async function plantSignedHerdr(fixture: Fixture) {
  const target = join(fixture.paths.home, ".local", "bin", "herdr");
  const copy = `${target}.pre-sign`;
  await put(target, "signed herdr\n");
  await put(copy, "original herdr\n");
  await plantRollbackRecord(fixture, copy);
  return { target, copy };
}

void test("CAI-3185: the keychain identity is named by its exact hash, with the signing state folder present and again once it is gone", async () => sandbox(async (fixture) => {
  await put(join(resolveHerdrSigningStateDirectory(fixture.paths.home), "sign.lock"), "");
  const tools = fakeSigningTools({ identity: "herdr local code signing" });
  for (const run of [1, 2]) {
    fixture.output.length = 0;
    assert.equal(await uninstall(fixture, { signingTools: tools.run }), 0, fixture.output.join("\n"));
    assert.ok(fixture.output.includes(IDENTITY_LINE), `${String(run)}\n${fixture.output.join("\n")}`);
    assert.ok(fixture.output.includes(SCREEN_RECORDING_LINE), fixture.output.join("\n"));
  }
  await assert.rejects(lstat(resolveHerdrSigningStateDirectory(fixture.paths.home)), { code: "ENOENT" });
}));

void test("CAI-3185: a keychain that cannot be checked is named, everything else is still removed, and the summary is incomplete", async () => sandbox(async (fixture) => {
  const tools = fakeSigningTools({ locked: true });
  assert.equal(await uninstall(fixture, { signingTools: tools.run }), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Could not check the login keychain for herdr local code signing."), fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall incomplete: the login keychain was not checked for herdr local code signing."), fixture.output.join("\n"));
  assert.equal(fixture.output.includes("Cairn uninstall completed."), false);
  for (const gone of [fixture.paths.configPath, fixture.paths.recordPath]) await assert.rejects(lstat(gone), { code: "ENOENT" }, gone);
}));

void test("CAI-3185: a herdr still signed by Cairn is restored from its recorded .pre-sign copy", async () => sandbox(async (fixture) => {
  const { target, copy } = await plantSignedHerdr(fixture);
  const tools = fakeSigningTools({ signed: [target] });
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), signingTools: tools.run }), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Would restore ${target} from ${copy}.`), fixture.output.join("\n"));
  assert.equal(await readFile(target, "utf8"), "signed herdr\n");
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { signingTools: tools.run }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Restored ${target} from ${copy}.`), fixture.output.join("\n"));
  assert.equal(await readFile(target, "utf8"), "original herdr\n");
  await assert.rejects(lstat(copy), { code: "ENOENT" });
}));

void test("CAI-3185: a herdr no longer signed by Cairn is left as it is, and only its recorded .pre-sign copy is removed", async () => sandbox(async (fixture) => {
  const { target, copy } = await plantSignedHerdr(fixture);
  const tools = fakeSigningTools();
  assert.equal(await uninstall(fixture, { signingTools: tools.run }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Removed ${copy}.`), fixture.output.join("\n"));
  assert.equal(await readFile(target, "utf8"), "signed herdr\n");
  await assert.rejects(lstat(copy), { code: "ENOENT" });
}));

await finishTests();
