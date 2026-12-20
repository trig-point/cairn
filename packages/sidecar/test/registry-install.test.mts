import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  machineSecretHash,
  readRegistrySnapshot,
  validateMachineRegistry,
  type RegistrySnapshot,
} from "../src/registry-install.ts";

const secretA = "registry-install-secret-a";
const secretB = "registry-install-secret-b";
const credentialA = { nodeId: "machine-a", secret: secretA };
const credentialB = { nodeId: "machine-b", secret: secretB };
const empty: RegistrySnapshot = { generation: 0, admitted: [], revokedHashes: [] };

void test("pure preview accepts empty and valid rows without changing the committed snapshot", () => {
  assert.deepEqual(validateMachineRegistry([], empty), []);
  assert.equal(JSON.stringify(validateMachineRegistry([{ nodeId: credentialA.nodeId, credential: credentialA }], empty)) === JSON.stringify([
    { nodeId: credentialA.nodeId, secretHash: machineSecretHash(secretA) },
  ]), true);
  assert.deepEqual(empty, { generation: 0, admitted: [], revokedHashes: [] });
});

void test("pure preview refuses duplicate ids, duplicate secrets, mismatched ids, revoked and transferred secrets", () => {
  const rows = [
    { nodeId: credentialA.nodeId, credential: credentialA },
    { nodeId: credentialB.nodeId, credential: credentialB },
  ];
  assert.match(validationRefusal([rows[0]!, rows[0]!], empty), /appears twice/u);
  assert.match(validationRefusal([
    rows[0]!, { nodeId: credentialB.nodeId, credential: { ...credentialB, secret: secretA } },
  ], empty), /another row already uses/u);
  assert.match(validationRefusal([{ nodeId: credentialB.nodeId, credential: credentialA }], empty), /credential file for/u);
  assert.match(validationRefusal(rows, { ...empty, revokedHashes: [machineSecretHash(secretA)] }), /revoked/u);
  assert.match(validationRefusal(rows, {
    generation: 1,
    admitted: [{ nodeId: "another-machine", secretHash: machineSecretHash(secretA), credentialGeneration: 1 }],
    revokedHashes: [],
  }), /admitted under/u);
});

void test("a row with a bad role or crew refuses the whole registry", () => {
  const member = { nodeId: credentialA.nodeId, credential: credentialA };
  const row = { nodeId: credentialB.nodeId, credential: credentialB };
  for (const [label, bad, reason] of [
    ["an unknown role", { ...row, role: "captain" as unknown as "member" }, /has an unknown role/u],
    ["a crew on a member", { ...row, role: "member" as const, crew: "ops" }, /crew that does not match its role/u],
    ["a crew on a row with no role", { ...row, crew: "ops" }, /crew that does not match its role/u],
    ["a director with no crew", { ...row, role: "director" as const }, /crew that does not match its role/u],
    ["an orchestrator with no crew", { ...row, role: "orchestrator" as const }, /crew that does not match its role/u],
  ] as const) {
    assert.match(validationRefusal([member, bad], empty), reason, label);
  }
});

function validationRefusal(
  rows: Parameters<typeof validateMachineRegistry>[0],
  previous: RegistrySnapshot,
): string {
  const outcome = validateMachineRegistry(rows, previous);
  if (typeof outcome !== "string") {
    assert.fail("the preview must refuse this candidate");
  }
  return outcome;
}

async function withState(run: (directory: string, statePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cai2056-registry-read-"));
  try {
    await run(directory, join(directory, "fleet-state.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

void test("read-only snapshot distinguishes missing from a present empty committed document and writes nothing", async () => {
  await withState(async (directory, statePath) => {
    assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "missing" });
    assert.deepEqual(await readdir(directory), []);
    const contents = `${JSON.stringify({ version: 1, ...empty })}\n`;
    await writeFile(statePath, contents, { mode: 0o600 });
    const before = await lstat(statePath);
    assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "present", snapshot: empty });
    const after = await lstat(statePath);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.ctimeMs, before.ctimeMs);
    assert.equal(await readFile(statePath, "utf8"), contents);
    assert.deepEqual(await readdir(directory), ["fleet-state.json"]);
  });
});

void test("read-only snapshot rejects empty, malformed, wrong-version and contradictory documents", async () => {
  await withState(async (_directory, statePath) => {
    const hash = machineSecretHash(secretA);
    for (const document of ["", "{", JSON.stringify({ version: 3, ...empty }), JSON.stringify({
      version: 1,
      generation: 1,
      admitted: [{ nodeId: credentialA.nodeId, secretHash: hash, credentialGeneration: 1 }],
      revokedHashes: [hash],
    })]) {
      await writeFile(statePath, document, { mode: 0o600 });
      assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "malformed" });
    }
  });
});

void test("read-only snapshot refuses unsafe file modes, directories and symlink paths without repairing them", {
  skip: process.platform === "win32" ? "Windows has no POSIX file modes and symlinks need a privilege" : false,
}, async () => {
  await withState(async (directory, statePath) => {
    await writeFile(statePath, JSON.stringify({ version: 1, ...empty }), { mode: 0o600 });
    await chmod(statePath, 0o644);
    assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "unreadable" });
    assert.equal((await lstat(statePath)).mode & 0o777, 0o644);
    await chmod(statePath, 0o600);
    const linkPath = join(directory, "state-link.json");
    await symlink(statePath, linkPath);
    assert.deepEqual(await readRegistrySnapshot(linkPath), { kind: "unreadable" });
    assert.deepEqual(await readRegistrySnapshot(directory), { kind: "unreadable" });
    await chmod(directory, 0o755);
    assert.deepEqual(await readRegistrySnapshot(statePath), { kind: "unreadable" });
    assert.equal((await lstat(directory)).mode & 0o777, 0o755);
    await chmod(directory, 0o700);
    const directoryLink = `${directory}-link`;
    await symlink(directory, directoryLink);
    try {
      assert.deepEqual(await readRegistrySnapshot(join(directoryLink, "fleet-state.json")), { kind: "unreadable" });
    } finally {
      await rm(directoryLink);
    }
    assert.deepEqual(await readRegistrySnapshot("relative.json"), { kind: "unreadable" });
  });
});
