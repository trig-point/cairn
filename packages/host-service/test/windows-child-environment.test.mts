import assert from "node:assert/strict";
import test from "node:test";
import { inheritedModuleCachePath, windowsChildVariables } from "../src/windows-child-environment.ts";

const imageCache = "D:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache";

void test("CAI-6382: a child keeps an inherited module cache path unchanged and gets none when it is unset or empty", () => {
  assert.deepEqual(inheritedModuleCachePath({ PSModuleAnalysisCachePath: imageCache, PSModulePath: "D:\\Modules" }), { PSModuleAnalysisCachePath: imageCache });
  assert.deepEqual(inheritedModuleCachePath({}), {});
  assert.deepEqual(inheritedModuleCachePath({ PSModuleAnalysisCachePath: "" }), {});
});

void test("CAI-6382: a Windows child keeps the system root and module cache path and nothing else", () => {
  assert.deepEqual(windowsChildVariables({ SystemRoot: "D:\\Windows", PSModuleAnalysisCachePath: imageCache, PATH: "D:\\bin" }), { SystemRoot: "D:\\Windows", PSModuleAnalysisCachePath: imageCache });
  assert.deepEqual(windowsChildVariables({ SYSTEMROOT: "D:\\Windows" }), { SystemRoot: "D:\\Windows" });
  assert.deepEqual(windowsChildVariables({ SystemRoot: "", PSModuleAnalysisCachePath: "" }), {});
});
