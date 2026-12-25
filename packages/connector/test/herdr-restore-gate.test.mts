import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkHerdrConfig, HerdrRestoreGate, HERDR_CHECK_RETRY_MS } from "../src/model-gateway/herdr-restore-gate.ts";
import { daemonHerdrConfigLocator, herdrConfigFromEnvironment, herdrConfigLocator } from "../src/herdr-server-config.ts";

const disabled = "[session]\nresume_agents_on_restore = false\n";
const unsafe = "herdr-native-restore-unverified";
const installed = (path: string) => Promise.resolve({ path });

void test("Herdr restore retries a failed unchanged config after its delay and shares the new check", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-retry-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.toml");
  writeFileSync(configPath, disabled);
  const pending = Promise.withResolvers<boolean>();
  const checking = Promise.withResolvers<void>();
  let now = 0;
  let calls = 0;
  const gate = new HerdrRestoreGate(() => ({ configPath, installConfigDirectory: root, executable: process.execPath }), installed, () => {
    calls++;
    if (calls === 1) return Promise.reject(new Error("validator timed out"));
    checking.resolve();
    return pending.promise;
  }, () => now);
  gate.generationChanged(1);
  assert.equal(await gate.verify(), unsafe);
  now = HERDR_CHECK_RETRY_MS - 1;
  assert.equal(await gate.verify(), unsafe);
  assert.equal(calls, 1);
  now++;
  const verdicts = Promise.all([gate.verify(), gate.verify()]);
  assert.equal(gate.report(), unsafe);
  await Promise.race([checking.promise, verdicts.then(() => assert.fail("retry returned without running the validator"))]);
  assert.equal(calls, 2);
  pending.resolve(true);
  assert.deepEqual(await verdicts, [undefined, undefined]);
  now += HERDR_CHECK_RETRY_MS;
  assert.equal(await gate.verify(), undefined);
  assert.equal(calls, 2);
});

void test("Herdr restore requires a proven binding, an explicit false, and no upgrade backup", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-gate-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "override.toml");
  const backup = join(root, "config.toml.cairn-member-restore.json");
  const binding = { configPath, installConfigDirectory: root, executable: process.execPath };
  const gate = new HerdrRestoreGate(generation => generation === 1 ? binding : undefined, installed, () => Promise.resolve(true));
  assert.equal(gate.report(), "herdr-config-unverified");
  gate.generationChanged(1);
  assert.equal(await gate.verify(), unsafe);
  for (const config of ["[session]\n", disabled.replace("false", "true"), "[session\n", disabled.replace("false", '"false"')]) {
    writeFileSync(configPath, config);
    assert.equal(await gate.verify(), unsafe);
  }
  writeFileSync(configPath, disabled);
  assert.equal(await gate.verify(), undefined);
  writeFileSync(backup, "{}");
  assert.equal(gate.report(), unsafe);
  writeFileSync(backup, JSON.stringify({ kept: true }));
  assert.equal(await gate.verify(), undefined);
  rmSync(backup);
  assert.equal(await gate.verify(), undefined);
  gate.generationChanged(2);
  assert.equal(gate.report(), "herdr-config-unverified");
});

void test("Herdr restore discards a validator verdict after a file or daemon generation change", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-cache-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.toml");
  writeFileSync(configPath, disabled);
  const binding = { configPath, installConfigDirectory: root, executable: process.execPath };
  let checks = 0;
  const pending = Promise.withResolvers<boolean>();
  const gate = new HerdrRestoreGate(() => binding, installed, () => {
    checks++;
    return checks === 2 ? pending.promise : Promise.resolve(checks === 1);
  });
  gate.generationChanged(1);
  assert.equal(await gate.verify(), undefined);
  assert.equal(gate.report(), undefined);
  assert.equal(checks, 1);
  writeFileSync(configPath, disabled + "# changed\n");
  assert.equal(gate.report(), unsafe);
  const stale = gate.verify();
  gate.generationChanged(2);
  assert.equal(await gate.verify(), unsafe);
  pending.resolve(true);
  assert.equal(await stale, unsafe);
  assert.equal(checks, 3);
});

void test("Herdr restore requires the vendor validator to succeed with its exact acknowledgement", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-command-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "override.toml");
  const binding = { configPath, installConfigDirectory: root, executable: process.execPath };
  writeFileSync(configPath, disabled + 'startup_per_agent_delay_ms = "invalid"\n');
  const cases = [
    new Error("config: issues found"),
    Object.assign(new Error("timed out"), { killed: true }),
    Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
    { stdout: "config: issues found\n", stderr: "" },
    { stdout: "config: ok\n", stderr: "warning" },
    { stdout: "config: ok\n", stderr: "" },
  ];
  for (const [index, outcome] of cases.entries()) {
    if (index === cases.length - 1) writeFileSync(configPath, disabled);
    const invocations: unknown[] = [];
    const gate = new HerdrRestoreGate(() => binding, installed, target => checkHerdrConfig(target, (program, argv, options) => {
      invocations.push([program, argv, options.env, options.timeout]);
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    }));
    gate.generationChanged(7);
    assert.equal(await gate.verify(), index === cases.length - 1 ? undefined : unsafe);
    assert.deepEqual(invocations, [[process.execPath, ["config", "check"], { HERDR_CONFIG_PATH: configPath, PATH: "/usr/bin:/bin" }, 2_000]]);
  }
});

void test("the running Herdr's config wins over the installed path", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-running-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "installed.toml");
  const loaded = join(root, "loaded.toml");
  writeFileSync(configPath, disabled);
  writeFileSync(loaded, disabled.replace("false", "true"));
  const binding = { configPath, installConfigDirectory: root, executable: process.execPath };
  const gate = new HerdrRestoreGate(() => binding, () => Promise.resolve({ path: loaded }), () => Promise.resolve(true));
  gate.generationChanged(1);
  assert.equal(await gate.verify(), unsafe);
  const unread = new HerdrRestoreGate(() => binding, () => Promise.resolve({ problem: "no server" }), () => Promise.resolve(true));
  unread.generationChanged(1);
  assert.deepEqual([await unread.verify(), unread.detail], ["herdr-config-unverified", "no server"]);
  // A caller that only reads report() still gets the running config found and checked.
  const checked = Promise.withResolvers<void>();
  const unawaited = new HerdrRestoreGate(() => binding, installed, () => { checked.resolve(); return Promise.resolve(true); });
  unawaited.generationChanged(1);
  await checked.promise;
});

void test("a generation reported ten times is located and checked once", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-repeat-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.toml");
  writeFileSync(configPath, disabled);
  let located = 0;
  let checked = 0;
  const gate = new HerdrRestoreGate(() => ({ configPath, installConfigDirectory: root, executable: process.execPath }),
    (path) => { located++; return Promise.resolve({ path }); }, () => { checked++; return Promise.resolve(true); });
  for (let list = 0; list < 10; list++) {
    gate.generationChanged(1);
    assert.equal(await gate.verify(), undefined);
  }
  assert.deepEqual([located, checked], [1, 1]);
  const linked = join(root, "linked.toml");
  symlinkSync(configPath, linked);
  const through = new HerdrRestoreGate(() => ({ configPath: linked, installConfigDirectory: root, executable: process.execPath }), installed);
  through.generationChanged(1);
  assert.deepEqual([await through.verify(), through.detail], [unsafe, "the Herdr config is not a regular file under 1 MiB"]);
});

void test("an unknown answer of config check starts nothing and unknown keys alone pass", async () => {
  const binding = { configPath: "/c/config.toml", installConfigDirectory: "/c", executable: process.execPath };
  const keys = "unknown config section [nope]; ignoring section\nunknown config key session.other; ignoring key\n";
  for (const [row, stdout, passes, code, stderr] of [
    ["unknown keys", `config: issues found\n${keys}`, true],
    ["a fallback to defaults", "config: issues found\nconfig parse error: bad\n; using defaults\n", false],
    ["a reworded complaint beside them", `config: issues found\n${keys}some other problem\n`, false],
    ["no lines at all", "config: issues found\n", false],
    ["another exit code", `config: issues found\n${keys}`, false, 2],
    ["words on stderr", `config: issues found\n${keys}`, false, 1, "warning"],
  ] as const) {
    const failed = Object.assign(new Error("exit"), { code: code ?? 1, stdout, stderr: stderr ?? "" });
    assert.equal(await checkHerdrConfig(binding, () => Promise.reject(failed)), passes, row);
  }
});

void test("the server's environment names one config, or nothing is proved", async () => {
  const read = (...entries: string[]) => herdrConfigFromEnvironment(["herdr", "server", ...entries], "darwin");
  assert.deepEqual(read("HOME=/u", "API_KEY=secret"), { path: join("/u", ".config", "herdr", "config.toml") });
  assert.deepEqual(read("HOME=/u", "XDG_CONFIG_HOME=/x"), { path: join("/x", "herdr", "config.toml") });
  assert.deepEqual(read("HERDR_CONFIG_PATH=/c.toml", "HOME=/u"), { path: "/c.toml" });
  for (const entries of [["HOME=/opt/a", "b"], ["HERDR_CONFIG_PATH=relative", "HOME=/u"], ["HOME=/u", "HOME=/v"], ["PATH=/bin"]]) {
    const found = read(...entries);
    assert.ok("problem" in found, entries.join(" "));
    assert.doesNotMatch(found.problem, /opt|relative|secret/u);
  }
  assert.deepEqual(herdrConfigFromEnvironment(["HOME=/opt/a b"], "linux"), { path: join("/opt/a b", ".config", "herdr", "config.toml") });
  const locate = (platform: NodeJS.Platform, command: string) => herdrConfigLocator({
    platform, shellPid: () => Promise.resolve(7), parentOf: () => Promise.resolve({ pid: 6, command }),
    environmentOf: () => Promise.resolve(["HOME=/u"]),
  })("/installed.toml");
  assert.deepEqual(await locate("darwin", "/opt/herdr"), { path: join("/u", ".config", "herdr", "config.toml") });
  assert.ok("problem" in await locate("darwin", "/bin/zsh"));
  assert.deepEqual(await locate("win32", "anything"), { path: "/installed.toml" });
  const asked: unknown[] = [];
  await daemonHerdrConfigLocator({ request: (_node, method, params) => {
    if (method === "pane.list") return Promise.resolve({ panes: [{ pane_id: "gone" }, { pane_id: "no-shell" }, { pane_id: "next" }] });
    asked.push(params.pane_id);
    return params.pane_id === "gone" ? Promise.reject(new Error("pane_not_found")) : Promise.resolve({ process_info: {} });
  } }, "node", "darwin")("/installed.toml");
  assert.deepEqual(asked, ["gone", "no-shell", "next"]);
});
