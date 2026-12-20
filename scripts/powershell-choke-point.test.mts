import assert from "node:assert/strict";
import { Linter, RuleTester, type Rule } from "eslint";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import typescriptEslint from "typescript-eslint";

import { check, generateAllowances, type Collected } from "./check-powershell-choke-point.mts";

const loadModule = createRequire(import.meta.url);
const { default: rule, collected } = loadModule("../eslint-rules/powershell-choke-point.mjs") as {
  default: Rule.RuleModule;
  collected: Collected[];
};

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser, sourceType: "module" } });
const SHARED = "packages/hs/src/ps.ts";
const launcher = { value: [""], result: [], arguments: "launch", reason: "runs a script" };
const builder = { value: [""], result: [""], arguments: "launch", reason: "builds an invocation" };
const options = (extra: Record<string, unknown> = {}) => [{
  shared: [SHARED],
  guarded: {
    [`${SHARED}#runScript`]: launcher,
    [`${SHARED}#scriptInvocation`]: builder,
    "packages/demo/src/jobs.ts#jobInvocation": builder,
    "packages/contract/src/values.ts#EXECUTABLES": { value: ["windowsTask"], result: [], arguments: "data", reason: "names powershell.exe" },
  },
  internal: {},
  barrels: { "packages/hs/src/index.ts#runScript": `${SHARED}#runScript` },
  packages: { "@cairn/hs": "packages/hs/src/index.ts", "@cairn/hs/ps": SHARED, "@cairn/demo/jobs": "packages/demo/src/jobs.ts", "@cairn/contract/config": "packages/contract/src/values.ts" },
  files: {},
  ...extra,
}];
const IMPORT = 'import { runScript, scriptInvocation } from "@cairn/hs/ps";\nimport { spawn } from "node:child_process";\n';
const at = (file: string) => join(process.cwd(), file);
// One case in a file with no allowance; each counted use is one error.
const unallowed = (code: string, uses: number) => ({ code: IMPORT + code, filename: at("packages/demo/src/new.ts"), options: options(), errors: Array.from({ length: uses }, () => ({ messageId: "use" })) });
const allowed = (count: number, extra: Record<string, unknown> = {}) => options({ files: { "packages/demo/src/old.ts": { count, reason: "runScript in readJobs" } }, ...extra });

tester.run("cairn/powershell-choke-point", rule, {
  valid: [
    { code: `${IMPORT}runScript(tool, "op", "Get-Job");`, filename: at("packages/demo/src/old.ts"), options: allowed(1) },
  ],
  invalid: [
    // A new direct PowerShell start in a file with no allowance.
    unallowed('spawn("powershell.exe", ["-NoProfile"], { windowsHide: true });', 1),
  ],
});

void it("regenerates the guarded export and caller count for an overloaded native-file wrapper", async () => {
  const nativeFile = "packages/host-service/src/native-file.ts";
  const wrapper = "packages/demo/src/load-key.ts";
  const caller = "packages/demo/src/use-key.ts";
  const seed = { guarded: { [`${nativeFile}#inspectNativeFile`]: { ...launcher, arguments: "data" as const } }, internal: {}, barrels: {}, files: {} };
  const linter = new Linter();
  const generated = await generateAllowances(seed, (entries) => {
    collected.length = 0;
    const config = {
      files: ["**/*.ts"],
      languageOptions: { parser: typescriptEslint.parser },
      plugins: { cairn: { rules: { "powershell-choke-point": rule } } },
      rules: { "cairn/powershell-choke-point": ["error", { ...entries, shared: [nativeFile], packages: { "@cairn/host-service/native-file": nativeFile, "@cairn/demo/load-key": wrapper } }] },
    } satisfies Linter.Config;
    linter.verify(`
      import { inspectNativeFile, isPrivateNativeReading } from "@cairn/host-service/native-file";
      export function loadKey(path: string): Promise<string>;
      export async function loadKey(path: string): Promise<string> {
        if (!isPrivateNativeReading(await inspectNativeFile(path, "file"), path)) throw new Error("private path required");
        return "ready";
      }
    `, config, wrapper);
    linter.verify('import { loadKey } from "@cairn/demo/load-key"; loadKey("key");', config, caller);
    return collected;
  });
  assert.equal(generated.guarded[`${wrapper}#loadKey`]?.arguments, "launch");
  assert.equal(generated.files[caller]?.count, 1);
});

void describe("check-powershell-choke-point runner", () => {
  const root = mkdtempSync(join(tmpdir(), "choke-point-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("scripts/powershell-choke-point-allowances.json", JSON.stringify({ guarded: {}, internal: {}, barrels: {}, files: {} }));
  put("packages/demo/package.json", JSON.stringify({ name: "@cairn/demo", exports: { ".": "./dist/index.js" } }));
  put("packages/demo/src/index.ts", "export const shell = \"bash\";\n");


  void it("fails a PowerShell start hidden behind a blanket disable or a repository ignore", async () => {
    put("eslint.config.mjs", 'export default [{ ignores: ["packages/**"] }];\n');
    put("packages/demo/src/start.ts", '/* eslint-disable */\nexport const program = "powershell.exe";\n');
    const { problems, output } = await check(root, false);
    assert.deepEqual(problems, ["the PowerShell choke-point rule reported errors"]);
    assert.match(output, /a PowerShell string is a PowerShell use in a file with no allowance/u);
  });


});
