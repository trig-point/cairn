import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { treeBytes } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { checkLegacySnapshots, removeLegacySnapshots } from "../src/member-legacy-snapshots.ts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const put = async (path: string, text: string) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

/** A member state folder from an earlier build, a fake service manager holding `jobs`, and an authoring folder beside the root. */
async function sandbox(jobs: Readonly<Record<string, "owned" | "changed">>, authoringRoot?: (paths: ReturnType<typeof resolveHostInstallPaths>) => string) {
  // The macOS temp folder sits under a linked /var, which the removal guard refuses as an ancestor.
  roots.push(await realpath(await mkdtemp(join(tmpdir(), "member-legacy-"))));
  const home = join(roots.at(-1)!, "home");
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const definitions = [{ path: join(home, "agents", "cairn.corpus-snapshot.plist"), text: "recorded" }];
  const live = new Map(Object.entries(jobs).map(([label, kind]) => [label, kind === "owned" ? definitions : [{ ...definitions[0]!, text: "changed" }]]));
  const manager = { inspect: (target: ServiceTarget) => Promise.resolve(live.has(serviceName(target)) ? { status: "present", definitions: live.get(serviceName(target)), loaded: true, running: true } : { status: "absent" }),
    remove: (target: ServiceTarget) => { live.delete(serviceName(target)); return Promise.resolve({ outcome: "removed" }); } } as unknown as ServiceManager;
  const recorded = { target: { kind: "launchd", label: "cairn.corpus-snapshot" }, recorded: definitions, pending: null, adopted: false, appliedDigest: null };
  await put(paths.recordPath, JSON.stringify({ version: 1, services: "cairn.corpus-snapshot" in jobs ? { "cairn.corpus-snapshot": recorded } : {}, pendingRestarts: [], tunnelDigest: null }));
  for (const entry of ["snapshots/a/doc.md", "leases/a/1-reader", "current.json", "repo/.git/HEAD", "fetch-status.json"]) await put(join(paths.corpusHome, entry), entry);
  await put(join(paths.authoringRoot, "doc.md"), "authoring\n");
  if (authoringRoot !== undefined) await put(paths.publisherConfigPath, JSON.stringify({ corpusHome: paths.corpusHome, canonical: { host: "fleet-node:host", authoringRoot: authoringRoot(paths) }, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }));
  const output: string[] = [];
  const context = { environment, platform: "darwin" as const, manager };
  return { home, paths, live, output, check: () => checkLegacySnapshots(context, (line) => output.push(line)),
    remove: () => removeLegacySnapshots(context, new AbortController().signal, (line) => output.push(line)) };
}

await test("an owned old job goes first, then snapshots, leases and the pointer, each named; repo, fetch status and authoring stay", options, async () => {
  const member = await sandbox({ "cairn.corpus-snapshot": "owned" });
  const authoring = await treeBytes(member.paths.authoringRoot);
  assert.equal((await member.check()).state, "absent");
  await member.remove();
  const gone = ["snapshots", "leases", "current.json"].map((name) => join(member.paths.corpusHome, name));
  for (const path of gone) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual(member.output, [`Kept ${join(member.paths.corpusHome, "repo")}: Git checkout. Remove it with: rm -rf '${join(member.paths.corpusHome, "repo")}'`,
    "Removed service cairn.corpus-snapshot.", ...gone.map((path) => `Removed ${path}.`)]);
  assert.deepEqual([...member.live.keys()], []);
  assert.deepEqual(await treeBytes(member.paths.authoringRoot), authoring);
  for (const kept of ["repo/.git/HEAD", "fetch-status.json"]) assert.ok((await lstat(join(member.paths.corpusHome, kept))).isFile());
  assert.equal((await member.check()).state, "done-and-ours");
});

await test("a job this install does not own, a guard refusal and a missing root each remove nothing", options, async () => {
  for (const [jobs, authoring, expected] of [
    [{ "com.aidb.corpus.install": "changed" }, undefined, "done-and-ours"], [{ "cairn.corpus-snapshot": "changed" }, undefined, "done-and-ours"],
    [{}, (paths: ReturnType<typeof resolveHostInstallPaths>) => paths.cairnState, "conflicting"]] as const) {
    const member = await sandbox(jobs, authoring);
    const before = await treeBytes(member.home);
    const checked = await member.check();
    assert.equal(checked.state, expected);
    await (expected === "conflicting" ? assert.rejects(member.remove(), /snapshot root overlaps authoring root or agent CLI login/u) : member.remove());
    assert.deepEqual(await treeBytes(member.home), before);
    assert.deepEqual([...member.live.keys()], Object.keys(jobs));
    assert.match(checked.state === "conflicting" ? checked.reason : member.output[0]!, expected === "conflicting" ? /snapshot root overlaps/u : /^Left .+: old snapshot job .+ is not this install's\.$/u);
  }
  const fresh = await sandbox({});
  await rm(fresh.paths.corpusHome, { recursive: true });
  assert.equal((await fresh.check()).state, "done-and-ours");
  assert.deepEqual(fresh.output, []);
  const spent = await sandbox({});
  for (const name of ["snapshots", "leases", "current.json"]) await rm(join(spent.paths.corpusHome, name), { recursive: true });
  const spentBefore = await treeBytes(spent.home);
  await spent.remove();
  assert.deepEqual(await treeBytes(spent.home), spentBefore);
  const linked = await sandbox({ "cairn.corpus-snapshot": "owned" });
  await symlink(linked.paths.authoringRoot, join(linked.paths.corpusHome, "snapshots", "b"), process.platform === "win32" ? "junction" : "dir");
  const linkedBefore = await treeBytes(linked.home);
  await assert.rejects(linked.remove(), /Old snapshot folders left: symlinked uninstall path/u);
  assert.deepEqual([await treeBytes(linked.home), [...linked.live.keys()]], [linkedBefore, ["cairn.corpus-snapshot"]]);
});
