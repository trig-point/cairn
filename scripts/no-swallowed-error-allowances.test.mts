import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allowanceFor, allowanceText, collect, existingPaths, measureSources, planAllowances } from "./no-swallowed-error-allowances.mts";

const entry = (count: number) => ({ count, reason: "load: catch without a binding." });

void test("lowering a count or removing a file needs no raise", () => {
  const plan = planAllowances({ "a.ts": entry(3), "b.ts": entry(1) }, { "a.ts": entry(2) });
  assert.deepEqual(plan, { next: { "a.ts": entry(2) }, raised: [] });
});

void test("a higher count or a new file is listed as a raise", () => {
  const plan = planAllowances({ "a.ts": entry(1) }, { "a.ts": entry(2), "c.ts": entry(1) });
  assert.deepEqual(plan.raised, ["a.ts", "c.ts"]);
});

void test("the reason names each function and shape in source order, counting repeats", () => {
  assert.deepEqual(allowanceFor([
    { function: "load", shape: "catch without a binding" },
    { function: "cleanup", shape: "silent .catch handler" },
    { function: "load", shape: "catch without a binding" },
  ]), { count: 3, reason: "load: catch without a binding (x2); cleanup: silent .catch handler." });
});

const source = (text: string) => ({ path: "packages/example/src/example.ts", absolute: join(process.cwd(), "packages/example/src/example.ts"), text });

void test("a site under a disable directive is not counted, the same as lint", () => {
  const text = "function load() { try { read(); } catch {} }\n// eslint-disable-next-line cairn/no-swallowed-error -- reviewed\ntry { read(); } catch {}";
  assert.deepEqual(collect(text, source(text).absolute, process.cwd()), [{ function: "load", shape: "catch without a binding" }]);
});

void test("no remaining violation writes an empty allowance file", () => {
  const measured = measureSources([source("export const ready = true;")], process.cwd());
  assert.deepEqual(measured, {});
  assert.equal(allowanceText(planAllowances({ "packages/example/src/example.ts": entry(1) }, measured).next), "{}\n");
});

void test("no file in scope is an error, not an empty allowance file", () => {
  assert.throws(() => measureSources([], process.cwd()), /no file in scope/u);
});

void test("a listed path that is no longer on disk is skipped", (context) => {
  const root = mkdtempSync(join(tmpdir(), "no-swallowed-error-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "kept.ts"), "export {};\n");
  assert.deepEqual(existingPaths(root, ["kept.ts", "deleted.ts"]), ["kept.ts"]);
});

void test("a file outside the root the rule runs from fails instead of counting zero", (context) => {
  const root = mkdtempSync(join(tmpdir(), "no-swallowed-error-root-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const text = "try { read(); } catch {}";
  assert.throws(() => collect(text, source(text).absolute, root), /the rule did not run/u);
});
