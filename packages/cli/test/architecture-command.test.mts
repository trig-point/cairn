import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { MAP_FILE_LIMITS, REPOSITORY_MAP_FILE } from "@cairn/contract/architecture";
import { runArchitectureCommand } from "../src/architecture-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { gitIn } from "./support/backup-sandbox.mts";

const CODE = "src/run.ts";
const PASSED = "Checked 2 boxes, 0 connections and 2 pointers: no problems.";
const timeout = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

const box = (id: string, kind: string, parent: string | null, path: string) => ({
  id, kind, name: id, technology: "TypeScript", description: "", details: "Runs it.", parent, pointers: [{ path, symbol: "function run" }],
});
const map = (path = CODE) => JSON.stringify({
  boxes: [box("app", "system", null, CODE), box("worker", "program", "app", path)],
  connections: [],
  levels: [{ level: null, groups: [{ name: "All", boxes: ["app"] }] }, { level: "app", groups: [{ name: "Programs", boxes: ["worker"] }] }],
});

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function commit(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) await write(root, path, content);
  gitIn(root, ["add", "--all"]);
  gitIn(root, ["-c", "user.name=test", "-c", "user.email=test", "commit", "--quiet", "--allow-empty", "-m", "files"]);
}

async function folder(context: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cairn-architecture-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repository(context: TestContext, files: Readonly<Record<string, string>> = { [REPOSITORY_MAP_FILE]: map(), [CODE]: "function run() {}" }): Promise<string> {
  const root = await folder(context);
  gitIn(root, ["init", "--quiet"]);
  gitIn(root, ["config", "core.autocrlf", "false"]);
  await commit(root, files);
  return root;
}

async function check(directory: string, ...args: string[]) {
  const stdout: string[] = [], stderr: string[] = [];
  const exitCode = await runArchitectureCommand(["check", ...args], {
    environment: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "" }, directory, print: line => stdout.push(line), warn: line => stderr.push(line),
  });
  return { exitCode, stdout, stderr };
}

const passed = { exitCode: 0, stdout: [PASSED], stderr: [] };
const failed = (...problems: string[]) => ({ exitCode: 1, stdout: [], stderr: [...problems.map(problem => `FAIL: ${problem}`), `${problems.length} problem(s) in ${REPOSITORY_MAP_FILE}`] });
const refused = (reason: string) => ({ exitCode: 1, stdout: [], stderr: [`cairn architecture check: ${reason}`] });

void test("a committed map passes from a folder inside another repository, whatever else is uncommitted", timeout, async context => {
  const root = await repository(context);
  await write(root, "src/notes.md", "draft");
  assert.deepEqual(await check(join(root, "src")), passed);
  assert.deepEqual(await check(join(root, "src"), join("..", REPOSITORY_MAP_FILE)), passed);
  assert.deepEqual(await check(join(root, "src"), join(root, REPOSITORY_MAP_FILE)), passed);
});

void test("a problem the model check finds is printed on its own line with the box", timeout, async context => {
  const root = await repository(context, { [REPOSITORY_MAP_FILE]: map(), [CODE]: "function stop() {}" });
  assert.deepEqual(await check(root), failed(`box "app": ${CODE} does not contain "function run"`, `box "worker": ${CODE} does not contain "function run"`));
  const hostile = JSON.parse(map()) as { boxes: { pointers: { path: string; symbol: string }[] }[] };
  hostile.boxes[1]!.pointers = [{ path: CODE, symbol: "a\u001b[2J\u0007\u009b\nb" }];
  await commit(root, { [REPOSITORY_MAP_FILE]: JSON.stringify(hostile), [CODE]: "function run() {}" });
  assert.deepEqual(await check(root), failed(`box "worker": ${CODE} does not contain "a [2J b"`));
});

void test("a pointer at a symlink names the box and the real file", timeout, async context => {
  const root = await repository(context, { [REPOSITORY_MAP_FILE]: map("tools/run"), [CODE]: "function run() {}", "tools/run": "../src/run.ts" });
  // Recorded as a link without creating one, which Windows may not allow.
  gitIn(root, ["config", "core.symlinks", "false"]);
  const blob = gitIn(root, ["rev-parse", "HEAD:tools/run"]).trim();
  gitIn(root, ["update-index", "--cacheinfo", `120000,${blob},tools/run`]);
  await commit(root, {});
  assert.deepEqual(await check(root), failed(`box "worker": tools/run is a symlink; point at ${CODE}`));
});

void test("a pointed-at file with a staged or unstaged change is refused", timeout, async context => {
  const root = await repository(context);
  await write(root, CODE, "function run() { return 1; }");
  const dirty = failed(...["app", "worker"].map(id => `box "${id}": ${CODE} has uncommitted changes; commit or undo them`));
  assert.deepEqual(await check(root), dirty);
  gitIn(root, ["add", CODE]);
  assert.deepEqual(await check(root), dirty);
});

void test("a map that is not committed as it stands is refused", timeout, async context => {
  const root = await repository(context, { [CODE]: "function run() {}" });
  await write(root, REPOSITORY_MAP_FILE, map());
  assert.deepEqual(await check(root), refused(`Commit the map first: ${REPOSITORY_MAP_FILE} is not committed`));
  await commit(root, {});
  await write(root, REPOSITORY_MAP_FILE, `${map()}\n`);
  assert.deepEqual(await check(root), refused(`${REPOSITORY_MAP_FILE} has uncommitted changes; commit or undo them`));
});

void test("a map or file the host would not read is refused with the host's limit", timeout, async context => {
  const many = JSON.parse(map()) as { boxes: { pointers: { path: string; symbol: string }[] }[] };
  many.boxes[1]!.pointers = Array.from({ length: MAP_FILE_LIMITS.pointerFiles }, (_, index) => ({ path: `src/${index}.ts`, symbol: "function run" }));
  const root = await repository(context, { [REPOSITORY_MAP_FILE]: " ".repeat(MAP_FILE_LIMITS.mapBytes + 1) });
  assert.deepEqual(await check(root), refused(`the map is ${MAP_FILE_LIMITS.mapBytes + 1} bytes, over the limit of ${MAP_FILE_LIMITS.mapBytes}`));
  await commit(root, { [REPOSITORY_MAP_FILE]: JSON.stringify(many) });
  assert.deepEqual(await check(root), failed(`the map points at ${MAP_FILE_LIMITS.pointerFiles + 1} files, over the limit of ${MAP_FILE_LIMITS.pointerFiles}`));
  await commit(root, { [REPOSITORY_MAP_FILE]: map(), [CODE]: "function run".padEnd(MAP_FILE_LIMITS.fileBytes + 1) });
  assert.deepEqual(await check(root), failed(...["app", "worker"].map(id => `box "${id}": ${CODE} is ${MAP_FILE_LIMITS.fileBytes + 1} bytes, over the limit of ${MAP_FILE_LIMITS.fileBytes}`)));
  await commit(root, { [CODE]: "function run".padEnd(513_264) });
  assert.deepEqual(await check(root), failed(...["app", "worker"].map(id => `box "${id}": ${CODE} is 513264 bytes, over the limit of 512000`)));
  await commit(root, { [CODE]: "function run\0" });
  assert.deepEqual(await check(root), failed(...["app", "worker"].map(id => `box "${id}": ${CODE} is a binary file`)));
});

void test("pointed-at files over the total limit are refused", timeout, async context => {
  const count = Math.floor(MAP_FILE_LIMITS.totalBytes / MAP_FILE_LIMITS.fileBytes) + 1;
  const paths = Array.from({ length: count }, (_, index) => `src/${index}.ts`);
  const many = JSON.parse(map()) as { boxes: { pointers: { path: string; symbol: string }[] }[] };
  many.boxes[1]!.pointers = paths.map(path => ({ path, symbol: "function run" }));
  const full = "function run".padEnd(MAP_FILE_LIMITS.fileBytes);
  const root = await repository(context, { [REPOSITORY_MAP_FILE]: JSON.stringify(many), [CODE]: "function run", ...Object.fromEntries(paths.map(path => [path, full])) });
  assert.deepEqual(await check(root), failed(`the pointed-at files are ${count * MAP_FILE_LIMITS.fileBytes + "function run".length} bytes together, over the limit of ${MAP_FILE_LIMITS.totalBytes}`));
});

void test("a missing map or a folder that is not a checkout fails", timeout, async context => {
  const root = await repository(context, { [CODE]: "function run() {}" });
  assert.deepEqual(await check(root), refused(`there is no map at ${REPOSITORY_MAP_FILE}`));
  const plain = await check(await folder(context));
  assert.equal(plain.exitCode, 1);
  assert.match(plain.stderr.join("\n"), /^cairn architecture check: not inside a git checkout/u);
});
