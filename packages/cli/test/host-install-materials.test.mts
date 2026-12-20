import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { inspectHostMaterials, publishHostMaterials } from "../src/host-install-materials.ts";
import type { KeyRunner } from "../src/install-shared-types.ts";
import { createWindowsConfigWriteOperations } from "../src/windows-private-publication.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

for (const ending of ["\n", "\r\n"]) void test(`generated and recovered deploy public keys have identical canonical bytes with ${JSON.stringify(ending)} tool output`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-key-text-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const paths = { credentialPath: join(root, "credential.json"), keyPath: join(root, "deploy-key") };
  const runner: KeyRunner = async (argumentsList) => {
    if (argumentsList[0] === "-y") return { exitCode: 0, stdout: `ssh-ed25519 dGVzdA==${ending}` };
    assert.equal(argumentsList[0], "-t");
    const output = argumentsList[argumentsList.indexOf("-f") + 1]!;
    await writeFile(output, "synthetic private key", { mode: 0o600 });
    await writeFile(`${output}.pub`, `ssh-ed25519 dGVzdA== ignored-comment${ending}`, { mode: 0o600 });
    return { exitCode: 0, stdout: "" };
  };
  const operations = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const generated = await publishHostMaterials(paths, "canonical-node", { credentialText: undefined, publicKey: undefined, keyAction: "generate" }, runner, undefined, {}, operations);
  const expected = "ssh-ed25519 dGVzdA== cairn-canonical-node-corpus\n";
  assert.equal(await readFile(`${paths.keyPath}.pub`, "utf8"), expected);
  assert.equal(generated, expected.trimEnd());
  await rm(`${paths.keyPath}.pub`);
  const problems: string[] = [];
  const plan = await inspectHostMaterials(paths, "canonical-node", runner, problems);
  assert.deepEqual(problems, []);
  assert.equal(plan.keyAction, "recover");
  const recovered = await publishHostMaterials(paths, "canonical-node", plan, runner, undefined, {}, operations);
  assert.equal(await readFile(`${paths.keyPath}.pub`, "utf8"), expected);
  assert.equal(recovered, generated);
});
