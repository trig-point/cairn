import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, posix } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { readTestTimeout } from "./run-package-tests.mts";

const heavy = fileURLToPath(new URL("./heavy.mts", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));
const posixOnly = { skip: process.platform === "win32" };

type Setup = Readonly<{ ledger?: "path" | "home"; refuse?: boolean; environment?: NodeJS.ProcessEnv }>;

/** A package folder with a stand-in package manager, and optionally a stand-in `task-ledger`. */
function run(context: TestContext, { ledger, refuse = false, environment = {} }: Setup) {
  const directory = mkdtempSync(join(tmpdir(), "heavy "));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "package.json"), '{"name":"@fixture/pkg"}');
  const manager = join(directory, "pnpm.mjs");
  writeFileSync(manager, 'console.log(JSON.stringify(["ran", ...process.argv.slice(2)])); process.exitCode = 23;');
  const bin = ledger === "home" ? join(directory, ".local", "bin") : join(directory, "bin");
  if (ledger !== undefined) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "task-ledger"), `#!/usr/bin/env node
const argv = process.argv.slice(2);
console.log(JSON.stringify(["ledger", ...argv.slice(0, 6)]));
if (${String(refuse)}) { console.error("task-ledger: damaged limit file; the command did not start"); process.exit(75); }
const [command, ...args] = argv.slice(argv.indexOf("--") + 1);
process.exit(require("node:child_process").spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
`);
    chmodSync(join(bin, "task-ledger"), 0o755);
  }
  const result = spawnSync(process.execPath, [heavy, "typecheck", "one.test.ts", "--flag"], {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: [ledger === "path" ? bin : "", dirname(process.execPath), "/usr/bin", "/bin"].filter(Boolean).join(delimiter),
      HOME: directory, npm_execpath: manager, ...environment,
    },
    timeout: readTestTimeout(undefined, "hangCeilingMs"),
    windowsHide: true,
  });
  const lines = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { ...result, lines };
}

const inner = ["ran", "run", "typecheck:direct", "one.test.ts", "--flag"];
const held = ["ledger", "run", "--kind", "heavy", "--label", "@fixture/pkg#typecheck", "--"];

void test("on GitHub Actions the inner script runs directly, with its arguments and exit code", (context) => {
  const result = run(context, { ledger: "path", environment: { GITHUB_ACTIONS: "true" } });
  assert.deepEqual(result.lines, [inner], result.stderr);
  assert.equal(result.status, 23);
});

void test("an installed task-ledger runs the inner script in a heavy place", posixOnly, (context) => {
  for (const ledger of ["path", "home"] as const) {
    const result = run(context, { ledger });
    assert.deepEqual(result.lines, [held, inner], `${ledger}: ${result.stderr}`);
    assert.equal(result.status, 23);
  }
});

void test("without task-ledger one line says so and the inner script runs", posixOnly, (context) => {
  const result = run(context, {});
  assert.deepEqual(result.lines, [inner], result.stderr);
  assert.equal(result.stderr, "heavy: task-ledger not installed; running without a place\n");
  assert.equal(result.status, 23);
});

void test("a task-ledger that gives no place stops the script with its reason", posixOnly, (context) => {
  const result = run(context, { ledger: "path", refuse: true });
  assert.equal(result.status, 75);
  assert.deepEqual(result.lines, [held]);
  assert.match(result.stderr, /damaged limit file/u);
});

const workspaceNames = ["build", "typecheck", "test"];
const rootNames = [...workspaceNames, "typecheck:strict", "test:scripts", "lint", "lint:baseline"];

/** What keeps a package's heavy scripts from waiting in line; `folder` is relative to the repository root. */
function problems(folder: string, scripts: Record<string, string>, names: readonly string[]): string[] {
  const script = posix.join(posix.relative(folder, "."), "scripts/heavy.mts");
  return names.filter((name) => scripts[name] !== undefined).flatMap((name) => {
    const direct = scripts[`${name}:direct`];
    if (scripts[name] !== `node ${script} ${name}`) return [`${folder || "."}: ${name} does not go through ${script}`];
    if (direct === undefined || direct.includes("heavy.mts")) return [`${folder || "."}: ${name} has no ${name}:direct`];
    return [];
  });
}

void test("the check rejects an unwrapped script and accepts a wrapped pair", () => {
  assert.deepEqual(problems("packages/a", { build: "tsc", typecheck: "node ../../scripts/heavy.mts typecheck" }, workspaceNames), [
    "packages/a: build does not go through ../../scripts/heavy.mts",
    "packages/a: typecheck has no typecheck:direct",
  ]);
  assert.deepEqual(problems("", { build: "node scripts/heavy.mts build", "build:direct": "tsc" }, rootNames), []);
});

void test("every build, typecheck and test in the workspace and the heavy root scripts wait in line", () => {
  const read = (folder: string) => (JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  const folders = ["apps", "packages"].flatMap((group) => readdirSync(join(root, group))
    .map((name) => `${group}/${name}`).filter((folder) => existsSync(join(root, folder, "package.json"))));
  assert.ok(folders.length > 20, String(folders.length));
  const found = folders.flatMap((folder) => problems(folder, read(folder), workspaceNames));
  assert.deepEqual([...problems("", read(""), rootNames), ...found], []);
  assert.deepEqual(rootNames.filter((name) => read("")[name] === undefined), []);
});

/** Where the repository would run something on a push again; `hooks` is what its hook folders hold. */
function pushHooks(scripts: Record<string, string>, hooks: readonly string[]): string[] {
  return [
    ...hooks.filter((path) => path.endsWith("/pre-push")),
    ...Object.entries(scripts).filter(([, script]) => /hooksPath|git-?hooks|\bhusky\b|\blefthook\b|pre-push/iu.test(script)).map(([name]) => name),
  ];
}

void test("the repository brings no push hook and no script installs one", () => {
  assert.deepEqual(pushHooks({ prepare: "node scripts/configure-git-hooks.mts", build: "tsc" }, [".githooks/pre-push"]), [".githooks/pre-push", "prepare"]);
  const manifests = ["", ...["apps", "packages"].flatMap((group) => readdirSync(join(root, group)).map((name) => `${group}/${name}`))]
    .filter((folder) => existsSync(join(root, folder, "package.json")));
  const hooks = [".githooks", ".husky"].filter((folder) => existsSync(join(root, folder)))
    .flatMap((folder) => readdirSync(join(root, folder)).map((name) => `${folder}/${name}`));
  const installers = manifests.flatMap((folder) => pushHooks(
    (JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}, [],
  ));
  assert.deepEqual([...pushHooks({}, hooks), ...installers], []);
});

void test("a script that Turbo starts inside a held place takes no second one", posixOnly, (context) => {
  const directory = mkdtempSync(join(tmpdir(), "heavy turbo "));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const { globalPassThroughEnv } = JSON.parse(readFileSync(join(root, "turbo.json"), "utf8")) as { globalPassThroughEnv: string[] };
  const manager = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { packageManager: string }).packageManager;
  mkdirSync(join(directory, "bin"));
  mkdirSync(join(directory, "a"));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "fixture", packageManager: manager }));
  writeFileSync(join(directory, "pnpm-workspace.yaml"), 'packages:\n  - "a"\n');
  writeFileSync(join(directory, "turbo.json"), JSON.stringify({ globalPassThroughEnv, tasks: { typecheck: { cache: false } } }));
  writeFileSync(join(directory, "a", "package.json"), JSON.stringify({
    name: "a", scripts: { typecheck: `node ${JSON.stringify(heavy)} typecheck`, "typecheck:direct": "echo inner-ran" },
  }));
  // At a limit of one, a run without the marker would wait for the place its own parent holds.
  writeFileSync(join(directory, "bin", "task-ledger"), `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (process.env.CAIRN_HEAVY_HELD !== "outer") { console.error("would wait for its own place"); process.exit(75); }
const [command, ...args] = argv.slice(argv.indexOf("--") + 1);
process.exit(require("node:child_process").spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
`);
  chmodSync(join(directory, "bin", "task-ledger"), 0o755);
  const result = spawnSync(join(root, "node_modules", ".bin", "turbo"), ["run", "typecheck", "--ui=stream"], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "false", CAIRN_HEAVY_HELD: "outer", PATH: [join(directory, "bin"), process.env.PATH].join(delimiter) },
    timeout: readTestTimeout(undefined, "hangCeilingMs"),
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /inner-ran/u);
});

void test("a script started by one that already said task-ledger is missing does not say it again", posixOnly, (context) => {
  const result = run(context, { environment: { CAIRN_HEAVY_NOTICED: "1" } });
  assert.deepEqual(result.lines, [inner], result.stderr);
  assert.equal(result.stderr, "");
});
