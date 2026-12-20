import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkHerdrConfig, HerdrRestoreGate, HERDR_CHECK_RETRY_MS } from "../src/model-gateway/herdr-restore-gate.ts";

const disabled = "[session]\nresume_agents_on_restore = false\n";
const unsafe = "herdr-native-restore-unverified";

void test("Herdr restore retries a failed unchanged config after its delay and shares the new check", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-restore-retry-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.toml");
  writeFileSync(configPath, disabled);
  const pending = Promise.withResolvers<boolean>();
  const checking = Promise.withResolvers<void>();
  let now = 0;
  let calls = 0;
  const gate = new HerdrRestoreGate(() => ({ configPath, installConfigDirectory: root, executable: process.execPath }), () => {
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
  const gate = new HerdrRestoreGate(generation => generation === 1 ? binding : undefined, () => Promise.resolve(true));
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
  const gate = new HerdrRestoreGate(() => binding, () => {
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
    const gate = new HerdrRestoreGate(() => binding, target => checkHerdrConfig(target, (program, argv, options) => {
      invocations.push([program, argv, options.env, options.timeout]);
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    }));
    gate.generationChanged(7);
    assert.equal(await gate.verify(), index === cases.length - 1 ? undefined : unsafe);
    assert.deepEqual(invocations, [[process.execPath, ["config", "check"], { HERDR_CONFIG_PATH: configPath, PATH: "/usr/bin:/bin" }, 2_000]]);
  }
});
