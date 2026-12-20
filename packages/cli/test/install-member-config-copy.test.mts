import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { CairnConfigInput } from "@cairn/contract/config";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { memberFixture, memberRequest, memberUninstallContext, treeBytes } from "./member-install-fixture.mts";
import { recordLauncherFiles } from "./support/windows-member-fixture.mts";
import { memberConfigCopyPattern } from "../src/member-config-copy.ts";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";

type Fixture = Awaited<ReturnType<typeof memberFixture>>;
const rerun = { role: "member" as const, overwrite: false };
const changed = { ...rerun, allowBypass: false };

async function sandbox(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = await memberFixture();
  try { fixture.control.admission = { kind: "admitted", nodeId: "member-node" }; await body(fixture); } finally { await fixture.close(); }
}
async function installedThenChanged(fixture: Fixture): Promise<Buffer> {
  assert.equal((await runMemberInstall(memberRequest, fixture.context)).status, "written");
  return await readFile(fixture.paths.configPath);
}
async function copiesOf(fixture: Fixture): Promise<string[]> {
  const pattern = memberConfigCopyPattern(fixture.paths.configPath);
  return (await readdir(dirname(fixture.paths.configPath))).filter((name) => pattern.test(name)).map((name) => join(dirname(fixture.paths.configPath), name));
}
function withOperations(fixture: Fixture, override: (base: ConfigWriteOperations) => Partial<ConfigWriteOperations>) {
  const base = fixture.context.writeOperations ?? nodeConfigWriteOperations;
  return { ...fixture.context, writeOperations: { ...base, ...override(base) } };
}
const reasonOf = (outcome: Awaited<ReturnType<typeof runMemberInstall>>): string => (outcome.status === "refused" ? outcome.reason : "");
const refusalReason = (outcome: Awaited<ReturnType<typeof runMemberInstall>>): string => {
  assert.equal(outcome.status, "refused");
  return reasonOf(outcome);
};
const isCopy = (fixture: Fixture, path: string): boolean => memberConfigCopyPattern(fixture.paths.configPath).test(basename(path));

void test("a rerun that changes the config saves a verified copy of it first, and prints where", async () => sandbox(async (fixture) => {
  const original = await installedThenChanged(fixture);
  const events: string[] = [];
  const context = withOperations(fixture, (base) => ({
    commitWithoutReplacing: (from, to) => { events.push(isCopy(fixture, to) ? "copy" : "other"); return base.commitWithoutReplacing(from, to); },
    commitReplacing: (from, to) => { events.push(to === fixture.paths.configPath ? "replace" : "other"); return base.commitReplacing(from, to); },
  }));
  const outcome = await runMemberInstall(changed, context);
  assert.equal(outcome.status, "written", reasonOf(outcome));
  const [copy] = await copiesOf(fixture);
  assert.equal((await copiesOf(fixture)).length, 1);
  assert.ok(events.indexOf("copy") >= 0 && events.indexOf("copy") < events.indexOf("replace"), events.join(","));
  assert.deepEqual(await readFile(copy!), original);
  assert.notDeepEqual(await readFile(fixture.paths.configPath), original);
  assert.deepEqual(fixture.output.filter((line) => line.startsWith("Saved previous config:")), [`Saved previous config: ${copy}`]);
  if (process.platform !== "win32") assert.equal((await stat(copy!)).mode & 0o777, 0o600);
}));

void test("a copy that cannot be saved refuses before anything is replaced or applied", async () => sandbox(async (fixture) => {
  await installedThenChanged(fixture);
  const before = await treeBytes(fixture.root);
  const loaded = [...fixture.launchctl.loaded];
  const context = withOperations(fixture, (base) => ({ writeNewFile: (path, text) => path.includes(".member-backup.") ? Promise.reject(new Error("fixture copy refused")) : base.writeNewFile(path, text) }));
  assert.match(refusalReason(await runMemberInstall(changed, context)), /member-config-copy-failed: fixture copy refused; this pass replaced no config and changed no service/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual([...fixture.launchctl.loaded], loaded);
}));

void test("a config write that fails after a verified copy keeps the old config and the copy, and names the copy", async () => sandbox(async (fixture) => {
  const original = await installedThenChanged(fixture);
  const loaded = [...fixture.launchctl.loaded];
  const context = withOperations(fixture, (base) => ({ commitReplacing: (from, to) => to === fixture.paths.configPath ? Promise.reject(new Error("fixture config write refused")) : base.commitReplacing(from, to) }));
  const reason = refusalReason(await runMemberInstall(changed, context));
  const [copy] = await copiesOf(fixture);
  assert.match(reason, /member-install-unconfirmed/u);
  assert.ok(reason.includes(copy!), reason);
  assert.deepEqual(await readFile(fixture.paths.configPath), original);
  assert.deepEqual(await readFile(copy!), original);
  assert.deepEqual([...fixture.launchctl.loaded], loaded);
}));

void test("a follow-up pass saves the first pass's output, and the run prints both copies in order", async () => sandbox(async (fixture) => {
  const original = await installedThenChanged(fixture);
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  const outcome = await runMemberInstall(changed, fixture.context);
  assert.equal(outcome.status, "written", reasonOf(outcome));
  const printed = fixture.output.filter((line) => line.startsWith("Saved previous config: ")).map((line) => line.slice("Saved previous config: ".length));
  assert.equal(printed.length, 2);
  assert.deepEqual(await readFile(printed[0]!), original);
  assert.equal((JSON.parse(await readFile(printed[1]!, "utf8")) as CairnConfigInput).corpus?.canonicalNodeId, undefined);
  assert.equal((JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput).corpus?.canonicalNodeId, "host-node");
}));

// Test contract corrected because: the spec now has uninstall remove config backups; only names that merely look like one stay.
void test("uninstall removes each config copy, keeps look-alike names and names the folder that holds them", async () => sandbox(async (fixture) => {
  await installedThenChanged(fixture);
  const uninstall = async (...flags: string[]) => {
    if (fixture.windows !== undefined) await recordLauncherFiles(fixture.paths, fixture.windows.scheduler);
    return await runUninstallCommand(flags, memberUninstallContext(fixture));
  };
  assert.equal((await runMemberInstall(changed, fixture.context)).status, "written");
  const [copy] = await copiesOf(fixture);
  const directory = dirname(fixture.paths.configPath);
  const lookAlikes = ["config.json.member-backup", "notes.member-backup"].map((name) => join(directory, name));
  for (const path of lookAlikes) await writeFile(path, "{}");
  await uninstall();
  assert.ok(fixture.output.includes(`Would remove ${copy}.`), fixture.output.join("\n"));
  assert.ok(lookAlikes.every((path) => !fixture.output.includes(`Would remove ${path}.`)));
  await uninstall("--yes");
  await assert.rejects(stat(fixture.paths.configPath), { code: "ENOENT" });
  assert.deepEqual(await copiesOf(fixture), []);
  for (const path of lookAlikes) assert.equal(await readFile(path, "utf8"), "{}");
  assert.ok(fixture.output.includes(`Kept ${directory}: it also holds files Cairn did not write.`), fixture.output.join("\n"));
}));
