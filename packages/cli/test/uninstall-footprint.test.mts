import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as config from "@cairn/contract/config";
import * as installConfig from "@cairn/contract/install-config";
import { ALLOWED_TO_REMAIN, AUDIT_WRITES, BOOTSTRAP_WRITES, GATEWAY_RESOURCE_KINDS, KEPT_WITH_PROOF, LAUNCHER_WRITES, PATH_RESOLVERS, PLATFORM_WRITES, RECORD_FIELDS,
  RESOLVED_PATHS, SERVICE_KINDS, SHARED_WRITES, resolvedPaths, unclassified } from "./support/install-footprint.mts";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { unlistedHostState } from "@cairn/contract/host-state-list";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { runInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { treeBytes } from "./host-install-fixture.mts";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { stateLayout } from "../src/uninstall-layout.ts";
import { markSnapshotKey } from "../src/snapshot-key-marker.ts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { finishTests, test as sharedTest } from "./support/shared-test-powershell.mts";
import { request, type Fixture, sandbox, uninstallContext, put, windowsServices, rootedPath, remainingFiles, knownLeftovers, plantInventory, entryAt, assertSurvivors, ed25519PublicKey, fakeSigningTools, plantRollbackRecord, uninstall } from "./support/uninstall-fixture.mts";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const environment = { HOME: resolve("/fixture/home"), XDG_CONFIG_HOME: resolve("/fixture/config"), XDG_STATE_HOME: resolve("/fixture/state") };

function parsed(relativePath: string): ts.SourceFile {
  return ts.createSourceFile(relativePath, readFileSync(join(repository, relativePath), "utf8"), ts.ScriptTarget.Latest, true);
}

function descendants(node: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  node.forEachChild((child) => { found.push(child, ...descendants(child)); });
  return found;
}

function memberName(member: ts.Node): string | undefined {
  return (ts.isPropertySignature(member) || ts.isPropertyAssignment(member)) && ts.isIdentifier(member.name) ? member.name.text : undefined;
}

/** The property names of the type literal the named alias stands for. */
function aliasFields(file: ts.SourceFile, alias: string): string[] {
  const declaration = file.statements.find((statement): statement is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(statement) && statement.name.text === alias);
  assert.ok(declaration !== undefined && ts.isTypeLiteralNode(declaration.type), `${alias} is not a type literal in ${file.fileName}`);
  return declaration.type.members.map(memberName).filter((name) => name !== undefined);
}

/** Every string literal type a `kind` property takes anywhere in the file. */
function kindLiterals(file: ts.SourceFile): string[] {
  return descendants(file).filter((node): node is ts.PropertySignature => ts.isPropertySignature(node) && memberName(node) === "kind")
    .flatMap(({ type }) => type !== undefined && ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal) ? [type.literal.text] : []);
}

/** The `kind` values of the connector supervisor schema: each `kind: zod.literal("...")` under `supervisor:`. */
function supervisorKinds(file: ts.SourceFile): string[] {
  const supervisor = descendants(file).find((node) => ts.isPropertyAssignment(node) && memberName(node) === "supervisor");
  assert.ok(supervisor !== undefined, "the config schema has no supervisor");
  return descendants(supervisor).filter((node): node is ts.PropertyAssignment => ts.isPropertyAssignment(node) && memberName(node) === "kind")
    .flatMap(({ initializer }) => ts.isCallExpression(initializer) && initializer.arguments[0] !== undefined && ts.isStringLiteral(initializer.arguments[0])
      ? [initializer.arguments[0].text] : []);
}

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
/** fs functions that read, delete or change a mode; anything else imported from fs must be a classified write. */
const FS_NON_WRITES = new Set(["chmodSync", "existsSync", "lstatSync", "readFileSync", "readdirSync", "readlinkSync", "realpathSync", "rmSync", "statSync"]);
const FS_WRITES = new Set(["writeFileSync", "mkdirSync", "mkdtempSync", "renameSync"]);
const DESTINATION_SECOND = new Set(["renameSync"]);
// The checkout script's own wrapper; its inner writeFileSync and renameSync are rows too.
const WRITE_WRAPPERS = new Set(["writeAtomic"]);

/** Each file write in a bootstrap script as `<file> <call>(<path argument>)`, and every fs import it cannot classify. */
function bootstrapWrites(file: ts.SourceFile): { writes: string[]; problems: string[] } {
  const name = file.fileName.split("/").at(-1)!;
  const problems: string[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !FS_MODULES.has(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (statement.importClause?.name !== undefined || bindings === undefined || !ts.isNamedImports(bindings)) { problems.push(`${name}: a default or namespace fs import`); continue; }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (element.propertyName !== undefined) problems.push(`${name}: fs ${imported} imported under another name`);
      else if (!FS_NON_WRITES.has(imported) && !FS_WRITES.has(imported)) problems.push(`${name}: unclassified fs function ${imported}`);
    }
  }
  const writes = descendants(file).filter((node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression)
    && (FS_WRITES.has(node.expression.text) || WRITE_WRAPPERS.has(node.expression.text))).map((call) => {
    const callee = (call.expression as ts.Identifier).text;
    return `${name} ${callee}(${call.arguments[DESTINATION_SECOND.has(callee) ? 1 : 0]?.getText(file) ?? ""})`;
  });
  return { writes, problems };
}

/** Classified names the code no longer has; a row outliving its subject is as wrong as a missing one. */
function stale(actual: readonly string[], table: Readonly<Record<string, unknown>>): string[] {
  return unclassified(Object.keys(table), Object.fromEntries(actual.map((name) => [name, true])));
}

void test("CAI-3197: every exported path resolver has an uninstall disposition, and no row names a resolver that is gone", () => {
  const exported = [config, installConfig].flatMap((module) => Object.entries(module)).filter(([name, value]) => /^resolve[A-Z]/u.test(name) && typeof value === "function").map(([name]) => name);
  assert.ok(exported.length > 0, "no resolvers found");
  assert.deepEqual(unclassified(exported, PATH_RESOLVERS), [], "new path resolvers need a PATH_RESOLVERS row");
  assert.deepEqual(stale(exported, PATH_RESOLVERS), []);
});

void test("CAI-3197: every path the install resolvers return has an uninstall disposition, and a member names no path the host does not", () => {
  const fields = [...resolvedPaths(environment, "footprint-node").keys()];
  const member = fields.filter((field) => field.startsWith("member:"));
  assert.deepEqual(member.map((field) => field.replace(/^member:/u, "host:")).filter((field) => !fields.includes(field)), [], "member-only paths need a host row");
  const others = fields.filter((field) => !field.startsWith("member:"));
  assert.deepEqual(unclassified(others, RESOLVED_PATHS), [], "new resolved paths need a RESOLVED_PATHS row");
  assert.deepEqual(stale(others, RESOLVED_PATHS), []);
});

void test("CAI-3197: every field the install record can hold, every gateway resource kind and every service kind has an uninstall disposition", () => {
  const record = aliasFields(parsed("packages/cli/src/install-shared-types.ts"), "InstallRecord");
  assert.deepEqual(unclassified(record, RECORD_FIELDS), [], "new install record fields need a RECORD_FIELDS row");
  assert.deepEqual(stale(record, RECORD_FIELDS), []);
  const resources = kindLiterals(parsed("packages/cli/src/model-gateway-record.ts"));
  assert.deepEqual(unclassified(resources, GATEWAY_RESOURCE_KINDS), []);
  assert.deepEqual(stale(resources, GATEWAY_RESOURCE_KINDS), []);
  const services = supervisorKinds(parsed("packages/contract/src/config-schema.ts"));
  assert.deepEqual(unclassified(services, SERVICE_KINDS), []);
  assert.deepEqual(stale(services, SERVICE_KINDS), []);
});

void test("CAI-3197 red control: an unclassified name and a row for a name that is gone are both reported", () => {
  assert.deepEqual(unclassified(["resolveSetupLockPath", "resolveNewCachePath"], PATH_RESOLVERS), ["resolveNewCachePath"]);
  assert.deepEqual(stale(["launchd", "windows-task"], SERVICE_KINDS), ["systemd-user"]);
  const file = ts.createSourceFile("record.ts", "type InstallRecord = { version: 1; cacheFolder?: string };", ts.ScriptTarget.Latest, true);
  assert.deepEqual(unclassified(aliasFields(file, "InstallRecord"), RECORD_FIELDS), ["cacheFolder"]);
  const kinds = ts.createSourceFile("kinds.ts", "type A = Readonly<{ kind: \"network\" }>;", ts.ScriptTarget.Latest, true);
  assert.deepEqual(unclassified(kindLiterals(kinds), GATEWAY_RESOURCE_KINDS), ["network"]);
});

void test("every path an install writes is on the list a failed host update puts back, or on the one it leaves alone", async () => {
  const home = environment.HOME, local = join(home, "local-app-data"), nodeId = "local-node";
  const paths = installConfig.resolveHostInstallPaths(environment, nodeId);
  for (const platform of ["darwin", "win32"] as const) {
    const cairn = platform === "win32" ? join(local, "Cairn") : join(home, ".local", "share", "cairn");
    const config = dirname(paths.configPath);
    const roots = { connector: join(paths.cairnState, "connector"), state: paths.cairnState, fleet: join(paths.cairnState, "fleet-revocation.json"), config, roster: join(config, "dispatch-roster.json"),
      besideRoster: config, models: join(config, "models.env"), publisher: dirname(paths.publisherConfigPath), account: join(home, ".local", "state", "cairn"), herdr: paths.herdr,
      commands: platform === "win32" ? join(cairn, "bin") : join(home, ".local", "bin"), launcher: cairn, home };
    const spelled = { S: paths.cairnState, C: dirname(paths.configPath), H: home, L: local, X: paths.herdr };
    const planted = [...SHARED_WRITES, ...PLATFORM_WRITES[platform], ...AUDIT_WRITES.shared, ...AUDIT_WRITES[platform], LAUNCHER_WRITES[platform].record, ...LAUNCHER_WRITES[platform].launchers]
      .map((entry) => join(spelled[entry[0] as keyof typeof spelled], entry.slice(2)));
    const resolved = [...resolvedPaths(environment, nodeId)].filter(([field]) => ["removed", "kept"].includes(RESOLVED_PATHS[field]?.kind ?? "")).map(([, path]) => path);
    const layout = await stateLayout(paths, { ...environment, LOCALAPPDATA: local }, platform, [], process.execPath, [], false, []);
    const written = [...planted, ...resolved, ...layout.entries.map(({ path }) => path)];
    assert.deepEqual(written.filter((path) => !Object.values(roots).some((root) => path === root || path.startsWith(root + sep))), []);
    // The same walk as on a real host, over the paths an install writes.
    const below = (folder: string) => [...new Set(written.map((path) => path.split(sep).join("/")).filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1).split("/")[0]!))];
    assert.deepEqual(unlistedHostState(roots, (folder) => below(folder).filter((name) => name !== "").map((name) => ({ name, folder: true }))), [], `${platform}: add these to packages/contract/src/host-state-list.ts`);
  }
});

void test("CAI-3223: every file write in the bootstrap scripts has an uninstall disposition and a planted footprint file, and every kept one has its proof", () => {
  const scripts = join(repository, "scripts");
  const files = readdirSync(scripts).filter((entry) => /^bootstrap-.*\.mts$/u.test(entry) && !entry.endsWith(".test.mts")).sort();
  assert.deepEqual(files, ["bootstrap-checkout.mts", "bootstrap-tools.mts"]);
  const found = files.map((entry) => bootstrapWrites(parsed(`scripts/${entry}`)));
  assert.deepEqual(found.flatMap(({ problems }) => problems), []);
  const writes = found.flatMap(({ writes: rows }) => rows);
  assert.deepEqual(unclassified(writes, BOOTSTRAP_WRITES), [], "new bootstrap writes need a BOOTSTRAP_WRITES row");
  assert.deepEqual(stale(writes, BOOTSTRAP_WRITES), []);
  const guarded = new Set(KEPT_WITH_PROOF.flatMap(({ kept, proofs }) => [kept, ...proofs]));
  for (const platform of ["darwin", "win32"] as const) {
    const planted = [...SHARED_WRITES, ...PLATFORM_WRITES[platform], ...ALLOWED_TO_REMAIN, LAUNCHER_WRITES[platform].record, ...LAUNCHER_WRITES[platform].launchers];
    for (const [write, { kind, planted: entries }] of Object.entries(BOOTSTRAP_WRITES)) {
      assert.equal(entries === undefined, kind === "staging" || kind === "edited", `${write}: only staging and edited writes plant nothing`);
      for (const entry of entries?.[platform] ?? []) {
        assert.ok(entry.endsWith("/") ? planted.some((path) => path.startsWith(entry)) : planted.includes(entry), `${write}: ${entry} is not planted on ${platform}`);
        if (kind === "kept") assert.ok(guarded.has(entry), `${write}: kept ${entry} has no KEPT_WITH_PROOF row`);
      }
    }
  }
});

/** Each kept thing whose adoption files uninstall deleted, unless a ticket owns it; a ticketed one that kept them all is stale. */
async function lostProofs(fixture: Fixture, local: string): Promise<string[]> {
  const problems: string[] = [];
  for (const { kept, proofs, ticket } of KEPT_WITH_PROOF) {
    if (await entryAt(rootedPath(fixture, local, kept)) === undefined) continue;
    const lost: string[] = [];
    for (const proof of proofs) if (await entryAt(rootedPath(fixture, local, proof)) === undefined) lost.push(proof);
    if (lost.length > 0 && ticket === undefined) problems.push(`${kept} kept without ${lost.join(", ")}`);
    if (lost.length === 0 && ticket !== undefined) problems.push(`${kept} kept its proofs; drop ${ticket} from KEPT_WITH_PROOF`);
  }
  return problems;
}

/** Replaces the planted corpus record with one naming the authoring checkout, and adds the host key's public half. */
async function plantCorpusRecord(fixture: Fixture, local: string, survivors: Map<string, string>): Promise<string[]> {
  assert.equal(rootedPath(fixture, local, "S/keys/cairn-uninstall-host-corpus"), fixture.paths.keyPath, "KEPT_WITH_PROOF names the footprint test's node");
  await writeFile(fixture.paths.corpusBootstrapPath, `${JSON.stringify({ version: 2, completed: true, phase: "complete", nodeId: request.nodeId, root: fixture.paths.authoringRoot })}\n`);
  if (await entryAt(`${fixture.paths.keyPath}.pub`) === undefined) await put(`${fixture.paths.keyPath}.pub`, `ssh-ed25519 ${"C".repeat(68)} host key\n`);
  const proofs = KEPT_WITH_PROOF.filter(({ ticket }) => ticket === undefined).flatMap(({ proofs: files }) => files);
  for (const proof of proofs) survivors.set(rootedPath(fixture, local, proof), await readFile(rootedPath(fixture, local, proof), "utf8"));
  return proofs;
}

for (const platform of ["darwin", "win32"] as const) void sharedTest(`CAI-3197 ${platform}: uninstall leaves only checkouts, agent logins and the ticketed leftovers, keeps each kept thing's proof, and a rerun has nothing to remove`, async () => sandbox(async (fixture) => {
  const local = join(fixture.root, "local");
  const windows = platform === "win32" ? await windowsServices(fixture) : undefined;
  const context: UninstallContext = windows === undefined ? { ...uninstallContext(fixture), signingTools: fakeSigningTools().run }
    : { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: local } };
  const survivors = await plantInventory(fixture, platform, local, true);
  const snapshot = ed25519PublicKey(7, "aidb-corpus deploy key");
  await put(resolveSnapshotProducerPaths(fixture.paths, process.platform).publicKey, `${snapshot}\n`);
  await markSnapshotKey(resolveSnapshotProducerPaths(fixture.paths, process.platform).key);
  // cairn sign-herdr writes the rollback copy and its record together (CAI-3185).
  if (platform === "darwin") await plantRollbackRecord(fixture, rootedPath(fixture, local, "H/.local/bin/herdr.pre-sign"));
  const proofs = await plantCorpusRecord(fixture, local, survivors);
  const allowed = [...new Set([...ALLOWED_TO_REMAIN, ...proofs, ...(platform === "darwin" ? ["S/install-lock.db", "S/setup-lock.db"] : [])])].sort();
  const bootstrapped = fixture.launchctl.calls.filter(([, verb]) => verb === "bootstrap").map((call) => basename(call.at(-1)!, ".plist"));
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  await assertSurvivors(survivors);
  const leftovers = knownLeftovers(platform);
  const remaining = await remainingFiles(fixture, local);
  // A row the fix removed is stale: its PR deletes it from KNOWN_LEFTOVERS.
  assert.deepEqual([...leftovers].filter((entry) => !remaining.includes(entry)), [], "stale KNOWN_LEFTOVERS rows");
  assert.deepEqual(remaining.filter((entry) => !leftovers.has(entry)), allowed);
  assert.deepEqual(await lostProofs(fixture, local), []);
  // Every job install started is one uninstall stopped; the Windows run removes tasks through its own manager.
  if (platform === "darwin") assert.deepEqual(bootstrapped.filter((label) => fixture.launchctl.loaded.has(label)), []);
  const output = fixture.output.join("\n");
  for (const kept of [fixture.paths.authoringRoot, join(fixture.paths.corpusHome, "repo"), join(fixture.paths.cairnState, "connector", "attachments", "repo"),
    join(fixture.paths.cairnState, "backup", "canonical", "clone")]) {
    assert.ok(output.includes(`Kept ${kept}: Git checkout. Remove it with: ${platform === "win32" ? "Remove-Item -LiteralPath" : "rm -rf"} '${kept}'`), kept);
  }
  // Test contract corrected because: neither agent CLI has the server here, so no line may claim it was kept (CAI-3188).
  assert.doesNotMatch(output, /cairn-corpus MCP server/u);
  for (const herdr of [fixture.paths.herdr, join(fixture.paths.home, ".local", "state", "herdr")]) assert.ok(output.includes(`Kept ${herdr}: herdr's own folder`), herdr);
  assert.ok(fixture.output.some((line) => line.startsWith(`Kept GitHub deploy key cairn-${request.nodeId}-corpus (`)
    && line.includes("tester/corpus/settings/keys") && line.includes("for a kept checkout.")), output);
  assert.ok(fixture.output.some((line) => line.includes(`cairn-${request.nodeId}-snapshot`) && line.includes(snapshot)
    && line.includes("tester/corpus/settings/keys") && line.includes("kept checkout")), output);
  const holdsLeftover = (folder: string) => [...leftovers, ...proofs].some((entry) => rootedPath(fixture, local, entry).startsWith(`${folder}${sep}`));
  for (const gone of [dirname(fixture.paths.configPath), join(fixture.paths.home, ".config", "aidb-corpus"), join(fixture.paths.home, ".cairn")].filter((folder) => !holdsLeftover(folder))) {
    await assert.rejects(lstat(gone), { code: "ENOENT" }, gone);
  }
  const before = await treeBytes(fixture.root);
  for (const argumentsList of [["--yes"], []]) {
    fixture.output.length = 0;
    assert.equal(await runUninstallCommand(argumentsList, context), 0, fixture.output.join("\n"));
    assert.ok(fixture.output.includes("Nothing to remove."));
    assert.equal(fixture.output.some((line) => line.startsWith("GitHub deploy keys")), false, "both keys stay beside their kept checkouts");
    assert.ok(fixture.output.some((line) => line.includes(snapshot) && line.includes("kept checkout")), fixture.output.join("\n"));
    assert.deepEqual(await treeBytes(fixture.root), before);
    if (platform === "darwin") assert.deepEqual([...fixture.launchctl.loaded], []);
    await assert.rejects(lstat(fixture.paths.logDirectory), { code: "ENOENT" });
  }
  if (platform === "darwin") {
    assert.equal((await runInstall(request, fixture.context)).status, "written", fixture.output.join("\n"));
    assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.connector", "cairn.herdr", "cairn.sidecar"]);
    const credential = JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")) as { nodeId: string };
    assert.equal(credential.nodeId, request.nodeId);
  }
}));

void sharedTest("uninstall removes the stores beside a configured state file and leaves their neighbours", async () => sandbox(async (fixture) => {
  const hostConfig = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { sidecar?: { fleet?: { statePath?: string } } };
  const statePath = join(fixture.root, "elsewhere", "fleet.json");
  assert.ok(hostConfig.sidecar?.fleet, "the host config names a fleet");
  hostConfig.sidecar.fleet.statePath = statePath;
  await put(fixture.paths.configPath, JSON.stringify(hostConfig));
  const stores = [config.resolveArchitectureStorePath(statePath), config.resolveMachineReportsPath(statePath), config.resolveProvenBuildsPath(statePath)];
  const { runLockPath } = config.resolveFleetStateLockPaths(statePath);
  const owned = [...stores, ...stores.map((store) => `${store}.123.00000000-0000-4000-8000-000000000000.tmp`), runLockPath, `${runLockPath}-journal`, `${runLockPath}.holder.json`, `${runLockPath}.holder.db`];
  const neighbours = stores.map((store) => `${store}.backup`);
  for (const path of [...owned, ...neighbours]) await put(path, "{}");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const path of owned) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
  for (const neighbour of neighbours) assert.equal(await readFile(neighbour, "utf8"), "{}");
}));

void sharedTest("uninstall removes the setup check folder under a configured spawn root and nothing else there", async () => sandbox(async (fixture) => {
  const hostConfig = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector?: { paths: { spawnRoot?: string } } };
  const spawnRoot = join(fixture.root, "agents");
  assert.ok(hostConfig.connector, "the host config has a connector");
  hostConfig.connector.paths.spawnRoot = spawnRoot;
  await put(fixture.paths.configPath, JSON.stringify(hostConfig));
  const probe = join(spawnRoot, ".cairn", "setup-check");
  const inHome = join(fixture.paths.home, ".cairn", "setup-check");
  const neighbours = [join(spawnRoot, ".cairn", "notes.txt"), join(spawnRoot, "project.txt")];
  for (const path of [join(probe, "probe.txt"), join(inHome, "probe.txt"), ...neighbours]) await put(path, "{}");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const path of [probe, inHome]) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
  for (const path of neighbours) assert.equal(await readFile(path, "utf8"), "{}");
}));

for (const [title, folder, stays] of [["a checkout", "repo", true], ["a folder inside a checkout", join("repo", "inner"), true], ["a link", "link", false]] as const) {
  void sharedTest(`uninstall removes everything else when the start folder is ${title}`, async () => sandbox(async (fixture) => {
    const work = join(fixture.root, "work");
    const spawnRoot = join(work, folder);
    const real = folder === "link" ? join(work, "plain") : spawnRoot;
    const persons = [join(work, "repo", ".git", "HEAD"), join(real, "project.txt"), join(real, ".cairn", "notes.txt")];
    const probe = join(real, ".cairn", "setup-check");
    for (const path of [...persons, join(probe, "probe.txt")]) await put(path, "{}");
    if (folder === "link") await linkDirectory(real, spawnRoot);
    const hostConfig = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { paths: { spawnRoot?: string } } };
    hostConfig.connector.paths.spawnRoot = spawnRoot;
    await put(fixture.paths.configPath, JSON.stringify(hostConfig));
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    for (const path of [fixture.paths.configPath, fixture.paths.recordPath]) assert.equal(await entryAt(path), undefined, path);
    const lines = fixture.output.join("\n").split("\n").filter((line) => line.includes(join(".cairn", "setup-check")) && line.includes(work));
    if (stays) assert.ok(lines.length === 1 && lines[0]!.startsWith(`Kept ${probe}: Git checkout or worktree retained: ${join(work, "repo")}.`), lines.join("\n"));
    else assert.deepEqual(lines, [`Removed ${probe}.`]);
    assert.equal(await entryAt(probe) !== undefined, stays);
    assert.ok(await entryAt(spawnRoot) !== undefined, "the start folder itself stays");
    for (const path of persons) assert.equal(await readFile(path, "utf8"), "{}");
  }));
}

void sharedTest("a start folder spelled in another letter case does not list the check folder twice on Windows", { skip: process.platform === "linux" ? "Needs a file system that ignores letter case" : false }, async () => sandbox(async (fixture) => {
  const { home } = fixture.paths;
  await put(join(home, ".cairn", "setup-check", "probe.txt"), "{}");
  const layout = await stateLayout(fixture.paths, { ...fixture.context.environment, LOCALAPPDATA: join(fixture.root, "local") }, "win32", [], process.execPath, [], false, [], { spawnRoot: home.toUpperCase() });
  assert.equal(layout.entries.filter(({ path }) => path.toLowerCase() === join(home, ".cairn", "setup-check").toLowerCase()).length, 1);
}));

for (const platform of ["darwin", "win32"] as const) void sharedTest(`archive uninstall ${platform} removes the installed tree and a killed bootstrap's partial stage`, async () => sandbox(async (fixture) => {
  const local = join(fixture.root, "local");
  const windows = platform === "win32" ? await windowsServices(fixture) : undefined;
  const context = { ...(windows?.context ?? uninstallContext(fixture)), environment: { ...fixture.context.environment, LOCALAPPDATA: local } };
  const tools = platform === "win32" ? join(local, "Cairn", "tools") : join(fixture.paths.home, ".local/share/cairn/tools");
  const releases = join(tools, "releases"), installed = join(releases, "cairn-fixture"), stage = join(tools, ".cairn-archive-partial");
  for (const path of [releases, installed, stage]) await recordReceipt(context.environment, platform, "bootstrap", { kind: "folder", path }, "created");
  await put(join(installed, "packages/cli/dist/bin.js"), "installed CLI");
  await put(join(stage, "archive.tar.gz"), "partial download");
  await put(join(stage, "cairn-fixture/node_modules/native.node"), "partial unpack");
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  for (const path of [installed, stage, tools]) await assert.rejects(lstat(path), { code: "ENOENT" });
}));

await finishTests();
