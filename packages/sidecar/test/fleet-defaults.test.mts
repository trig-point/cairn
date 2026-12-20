import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetDefaultsSource } from "../src/fleet-defaults.ts";

void test("source lifecycle distinguishes missing, unreadable, malformed, ready and empty without publishing a failed document", () => {
  let input: string | Error = Object.assign(new Error("missing"), { code: "ENOENT" });
  const source = new FleetDefaultsSource("fixture", () => { if (input instanceof Error) throw input; return input; });
  assert.deepEqual(source.status(), { state: "missing", version: null });
  input = "MODEL_LANE_X=gpt-6.1-sol\n";
  source.start(() => undefined); source.close();
  const good = source.current(); assert.ok(good);
  for (const [failure, expected] of [[Object.assign(new Error("denied"), { code: "EACCES" }), "unreadable"], ["MODEL_SECRET=secret-value", "malformed"], [Object.assign(new Error("gone"), { code: "ENOENT" }), "missing"]] as const) {
    input = failure; source.start(() => undefined); source.close();
    assert.equal(source.current(), undefined); assert.deepEqual(source.status(), { state: expected, version: good.version });
  }
  input = "# empty family\n";
  source.start(() => undefined); source.close();
  const empty = source.current(); assert.ok(empty); assert.deepEqual(empty.values, {}); assert.notEqual(empty.version, good.version);
});

void test("real filesystem startup writes reach the cache without a second change", () => {
  const root = mkdtempSync(join(tmpdir(), "cairn-defaults-register-"));
  const path = join(root, "models.env");
  writeFileSync(path, "MODEL_LANE_X=gpt-6.2-sol\n");
  const source = new FleetDefaultsSource(path);
  try {
    source.start(() => undefined);
    writeFileSync(path, "MODEL_LANE_X=gpt-6-luna\n");
    assert.equal(source.current()?.values.MODEL_LANE_X, "gpt-6-luna");
    writeFileSync(path, "invalid registry");
    assert.equal(source.current(), undefined);
    assert.equal(source.status().state, "malformed");
    writeFileSync(path, "# empty family\n");
    assert.deepEqual(source.current()?.values, {});
    rmSync(path);
    assert.equal(source.current(), undefined);
    assert.equal(source.status().state, "missing");
    writeFileSync(path, "MODEL_LANE_X=gpt-6.2-sol\n");
    assert.equal(source.current()?.values.MODEL_LANE_X, "gpt-6.2-sol");
    source.close();
    source.start(() => undefined);
    writeFileSync(path, "MODEL_LANE_X=gpt-6-luna\n");
    assert.equal(source.current()?.values.MODEL_LANE_X, "gpt-6-luna");
  } finally {
    source.close();
    rmSync(root, { recursive: true, force: true });
  }
});
