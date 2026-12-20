import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { TEST_HANG_CEILING_MILLISECONDS } from "../test/helpers.mts";

const runFile = promisify(execFile);
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = process.env.CAIRN_SNAPSHOT_SMOKE_ROOT;
assert.ok(scratch !== undefined, "CAIRN_SNAPSHOT_SMOKE_ROOT must name an owned scratch directory");
const home = await mkdtemp(join(scratch, "home-"));
const source = join(scratch, "standalone-S", "ops", "corpus-snapshot");
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AIDB_") && name !== "CAIRN_CORPUS_WRITE_LOCK_DB"));
Object.assign(environment, { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_DATA_HOME: join(home, ".local", "share") });
const node = process.execPath;
const relativeDocument = "_global/personal/scratch/first-snapshot.md";
const documentBytes = "---\ntitle: First scratch snapshot\nkind: guide\n---\n\nCommitted scratch document.\n";

async function run(program: string, arguments_: string[], childEnvironment = environment) {
  return runFile(program, arguments_, { env: childEnvironment, cwd: home, timeout: TEST_HANG_CEILING_MILLISECONDS, maxBuffer: 4 * 1024 * 1024 });
}

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

function printedCommand(output: string[], label: string, script: string): string {
  const candidates = output.filter((line) => line.startsWith(`${label}: `));
  assert.equal(candidates.length, 1);
  const command = candidates[0]!.slice(label.length + 2);
  assert.equal(command, `env -u AIDB_CORPUS_CONFIG HOME=${quote(home)} ${quote(node)} ${quote(script)}`);
  return command;
}

async function absent(path: string) { await assert.rejects(lstat(path), { code: "ENOENT" }); }

async function container(mode: string, configPath: string, expectedCommit = "") {
  const containerName = `cairn2271-composition-${mode}`;
  const arguments_ = ["run", "--rm", "--name", containerName, "--network", "none", "--user", `${String(process.getuid!())}:${String(process.getgid!())}`, "--mount", `type=bind,src=${repository},dst=${repository},readonly`, "--mount", `type=bind,src=${home},dst=${home}`, "--workdir", repository];
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) arguments_.push("--env", `${name}=${environment[name]}`);
  arguments_.push("node:22.23.4-bookworm", "node", join(repository, "packages/sidecar/smoke/installed-corpus-composition.mts"), mode, configPath, relativeDocument, expectedCommit, join(home, "expected-document.md"));
  const result = await run("docker", arguments_);
  process.stdout.write(result.stdout);
}

async function firstRunEvidence(root: string, commit: string): Promise<void> {
  const pointer = join(root, "current");
  assert.ok((await lstat(pointer)).isSymbolicLink());
  const target = await realpath(pointer);
  assert.equal(target, join(root, "snapshots", commit));
  assert.ok((await readlink(pointer)).includes(commit));
  const metadataPath = join(target, ".snapshot.json");
  const statusPath = join(root, "fetch-status.json");
  for (const path of [metadataPath, statusPath]) assert.ok(((await lstat(path)).mode & 0o444) !== 0, `${path} must be readable`);
  const metadata = await json(metadataPath);
  assert.equal(metadata.commit, commit);
  assert.equal(metadata.fetchedTip, commit);
  for (const key of ["materializedAt", "fetchedAt"]) assert.ok(Number.isFinite(Date.parse(String(metadata[key]))), key);
  const status = await json(statusPath);
  assert.ok(status.outcome === "fetched" || status.outcome === "unchanged", String(status.outcome));
  assert.equal(status.fetchedTip, commit);
  assert.ok(Number.isFinite(Date.parse(String(status.lastSuccessAt))));
  assert.equal(await readFile(join(target, relativeDocument), "utf8"), documentBytes);
}

async function manifestExit(expected: number): Promise<string> {
  try {
    const result = await run(node, [join(repository, "scripts/verify-corpus-manifest.mts")]);
    assert.equal(expected, 0);
    return result.stdout;
  } catch (error) {
    const result = error as Error & { code: number; stdout: string; stderr: string };
    assert.equal(result.code, expected, result.stderr);
    if (expected === 4) assert.match(result.stderr, /UNOBSERVED/u);
    return `${result.stdout}${result.stderr}`;
  }
}

void test("printed host checklist crosses source bootstrap, loader, deployed producer and composed transport", async () => {
  assert.equal(process.platform, "darwin");
  assert.equal(process.version, "v22.23.4");
  await mkdir(home, { recursive: true });
  const installed = await run(node, [join(repository, "packages/cli/test/host-install-snapshot-driver.mts"), source]);
  const receipt = JSON.parse(installed.stdout) as { paths: { configPath: string; publisherConfigPath: string; keyPath: string }; output: string[] };
  const { configPath, publisherConfigPath, keyPath } = receipt.paths;
  const config = await json(configPath);
  const publisherBytes = await readFile(publisherConfigPath, "utf8");
  const publisher = JSON.parse(publisherBytes) as { corpusHome: string };
  assert.equal((config.paths as Record<string, unknown>).corpusRoot, publisher.corpusHome);
  assert.equal((config.corpus as Record<string, unknown> | undefined)?.canonicalNodeId, undefined);
  assert.ok(receipt.output.includes("corpus: pending; this installer has not verified snapshot readiness."));
  const bin = join(dirname(publisherConfigPath), "bin");
  const key = join(dirname(publisherConfigPath), "id_ed25519");
  const plist = join(home, "Library", "LaunchAgents", "cairn.corpus-snapshot.plist");
  await absent(bin); await absent(key); await absent(plist);
  await writeFile(join(home, "expected-document.md"), documentBytes);
  await container("no-corpus", configPath);
  const bootstrap = printedCommand(receipt.output, "corpus key bootstrap command", join(source, "setup-credentials.mts"));
  const loader = printedCommand(receipt.output, "corpus guarded loader command", join(source, "load-agent.mts"));
  const firstRun = printedCommand(receipt.output, "corpus first-run command", join(bin, "install.mts"));
  assert.ok(receipt.output.indexOf(`corpus key bootstrap command: ${bootstrap}`) < receipt.output.findIndex((line) => line.includes("Allow write access unticked")));
  assert.ok(receipt.output.findIndex((line) => line.includes("strict SSH host-key")) < receipt.output.indexOf(`corpus guarded loader command: ${loader}`));
  await run("/bin/zsh", ["-c", bootstrap]);
  const keyStats = await lstat(key);
  assert.equal(keyStats.mode & 0o777, 0o600);
  assert.equal(keyStats.uid, process.getuid!());
  assert.equal(keyStats.isSymbolicLink(), false);
  assert.notEqual(key, keyPath);
  assert.match(await readFile(`${key}.pub`, "utf8"), /^ssh-ed25519 /u);
  await absent(bin); await absent(plist);
  assert.equal(await readFile(publisherConfigPath, "utf8"), publisherBytes);
  process.stdout.write("bootstrap: separate key/public half created at intended paths, mode 0600; bin/plist absent; publisher unchanged; GitHub admission and SSH host keys unverified\n");

  const working = join(home, "fixture-authoring");
  const remote = join(home, "fixture-remote.git");
  await mkdir(dirname(join(working, relativeDocument)), { recursive: true });
  await writeFile(join(working, relativeDocument), documentBytes);
  await run("git", ["init", "--initial-branch=main", working]);
  await run("git", ["-C", working, "add", "."]);
  await run("git", ["-C", working, "-c", "user.name=Scratch fixture", "-c", "user.email=scratch@example.invalid", "commit", "-m", "Scratch snapshot"]);
  const commit = (await run("git", ["-C", working, "rev-parse", "HEAD"])).stdout.trim();
  await run("git", ["clone", "--bare", working, remote]);
  const gitConfig = join(home, "producer-private.gitconfig");
  await writeFile(gitConfig, `[url "file://${remote}"]\n\tinsteadOf = git@${BACKUP_GITHUB_SSH_HOST}:tester/cai-2271-fixture.git\n`);
  const producerEnvironment = { ...environment, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" };
  const tools = join(home, "supervisor-tools");
  const calls = join(home, "producer-scheduler-calls.jsonl");
  const loaded = join(home, "producer-scheduler-loaded");
  await mkdir(tools);
  await writeFile(join(tools, "id"), `#!${node}\nimport assert from 'node:assert/strict';\nassert.deepEqual(process.argv.slice(2), ['-u']);\nprocess.stdout.write('${String(process.getuid!())}\\n');\n`);
  await writeFile(join(tools, "launchctl"), `#!${node}\nimport assert from 'node:assert/strict';\nimport { appendFile, access, writeFile } from 'node:fs/promises';\nconst args = process.argv.slice(2);\nawait appendFile(${JSON.stringify(calls)}, JSON.stringify(args)+'\\n');\nassert.ok(['print','bootout','bootstrap'].includes(args[0]));\nassert.ok(args.slice(1).every((value) => value === ${JSON.stringify(`gui/${String(process.getuid!())}`)} || value === ${JSON.stringify(`gui/${String(process.getuid!())}/cairn.corpus-snapshot`)} || value === ${JSON.stringify(`gui/${String(process.getuid!())}/com.aidb.corpus.install`)} || value === ${JSON.stringify(plist)}));\nif (args[0] === 'bootstrap') { await writeFile(${JSON.stringify(loaded)}, 'fixture RunAtLoad acknowledged'); }\nelse { try { await access(${JSON.stringify(loaded)}); process.stdout.write('fixture loaded\\n'); } catch { process.stderr.write('Could not find service\\n'); process.exitCode = 113; } }\n`);
  await chmod(join(tools, "id"), 0o755); await chmod(join(tools, "launchctl"), 0o755);
  const loaderEnvironment = { ...producerEnvironment, PATH: `${tools}:${environment.PATH}` };
  await absent(bin); await absent(plist); await absent(loaded);
  await assert.rejects(run(join(tools, "launchctl"), ["print", `gui/${String(process.getuid!())}/cairn.corpus-snapshot`], loaderEnvironment), { code: 113 });
  const loaderResult = await run("/bin/zsh", ["-c", loader], loaderEnvironment);
  process.stdout.write(loaderResult.stderr);
  const definition = JSON.parse((await run("plutil", ["-convert", "json", "-o", "-", plist])).stdout) as { ProgramArguments: string[]; EnvironmentVariables: { HOME: string }; StartInterval: number; RunAtLoad: boolean; Label: string };
  assert.deepEqual(definition.ProgramArguments, [node, join(bin, "install.mts")]);
  assert.equal(definition.EnvironmentVariables.HOME, home);
  assert.equal(definition.StartInterval, 300); assert.equal(definition.RunAtLoad, true); assert.equal(definition.Label, "cairn.corpus-snapshot");
  const moduleNames = ["cleanup.mts", "config.mts", "credentials.mts", "current-pointer.mts", "fetch-status.mts", "install.mts", "installer-lock.mts", "load-agent.mts", "setup-credentials.mts", "snapshot.mts"];
  for (const name of moduleNames) assert.deepEqual(await readFile(join(bin, name)), await readFile(join(source, name)));
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown), [["print", `gui/${String(process.getuid!())}/cairn.corpus-snapshot`], ["print", `gui/${String(process.getuid!())}/com.aidb.corpus.install`], ["print", `gui/${String(process.getuid!())}/cairn.corpus-snapshot`], ["bootstrap", `gui/${String(process.getuid!())}`, plist]]);
  process.stdout.write("loader: actual source command/copies/plist verified; child-only id/launchctl scheduler fixture, no native launchd qualification\n");
  const produced = await run("/bin/zsh", ["-c", firstRun], producerEnvironment);
  process.stdout.write(produced.stderr);
  assert.equal(await readFile(publisherConfigPath, "utf8"), publisherBytes);
  await firstRunEvidence(publisher.corpusHome, commit);
  process.stdout.write(`first-run: current/snapshot metadata/fetch success/document bytes match bare-remote commit ${commit}; private child file-only Git rewrite, no SSH admission proof\n`);
  await run("/bin/zsh", ["-c", firstRun], producerEnvironment);
  await firstRunEvidence(publisher.corpusHome, commit);
  assert.equal((await json(join(publisher.corpusHome, "fetch-status.json"))).outcome, "unchanged");
  await container("read", configPath, commit);
  const enabled = await json(configPath);
  const restored = { ...enabled };
  if (config.corpus === undefined) delete restored.corpus;
  else restored.corpus = config.corpus;
  assert.ok(isDeepStrictEqual(restored, config), "only corpus.canonicalNodeId and an initially absent corpus object may differ");
  assert.equal((enabled.corpus as Record<string, unknown>).canonicalNodeId, (config.daemon as Record<string, unknown>).nodeId);
  process.stdout.write((await run(node, [join(repository, "packages/mcp/test/installed-corpus-consumers.mts"), configPath, commit])).stdout);

  const statusPath = join(publisher.corpusHome, "fetch-status.json");
  const statusBytes = await readFile(statusPath);
  for (const invalid of ["", "{", JSON.stringify({ ...(await json(statusPath)), outcome: "skipped" }), JSON.stringify({ ...(await json(statusPath)), outcome: "failed" })]) {
    await writeFile(statusPath, invalid); await assert.rejects(firstRunEvidence(publisher.corpusHome, commit));
  }
  await rm(statusPath); await assert.rejects(firstRunEvidence(publisher.corpusHome, commit));
  await writeFile(statusPath, statusBytes); await chmod(statusPath, 0o000); await assert.rejects(firstRunEvidence(publisher.corpusHome, commit)); await chmod(statusPath, 0o644);
  await firstRunEvidence(publisher.corpusHome, commit);
  process.stdout.write("first-run oracle controls: empty, malformed, skipped, failed, missing and unreadable fetch evidence all refused\n");

  const manifest = join(dirname(publisher.corpusHome), "manifest.json");
  await run(node, [join(repository, "scripts/corpus-manifest.mts"), "generate", publisher.corpusHome, manifest]);
  const baseline = await json(manifest);
  assert.ok(JSON.stringify(baseline).includes("fetch-status.json"));
  assert.ok(JSON.stringify(baseline).includes("current"));
  assert.ok(JSON.stringify(baseline).includes(`snapshots/${commit}/${relativeDocument}`));
  assert.ok(JSON.stringify(baseline).includes(`repo/${relativeDocument}`));
  process.stdout.write(await manifestExit(0));
  const changedFile = join(publisher.corpusHome, "repo", relativeDocument);
  await writeFile(changedFile, "changed recorded scratch file\n");
  process.stdout.write(await manifestExit(3));
  await writeFile(changedFile, documentBytes);
  const retained = `${manifest}.retained`;
  await rename(manifest, retained); process.stdout.write(await manifestExit(4));
  await writeFile(manifest, "{"); process.stdout.write(await manifestExit(4)); await rm(manifest);
  await rename(retained, manifest); await chmod(manifest, 0o000); process.stdout.write(await manifestExit(4)); await chmod(manifest, 0o644);
  process.stdout.write(await manifestExit(0));
});
