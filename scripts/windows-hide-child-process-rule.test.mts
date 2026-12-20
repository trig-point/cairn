import {  RuleTester, type Rule } from "eslint";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import typescriptEslint from "typescript-eslint";

const loadModule = createRequire(import.meta.url);
const rule = (loadModule("../eslint-rules/windows-hide-child-process.mjs") as { default: Rule.RuleModule }).default;

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser, sourceType: "module" } });
const header = 'import { spawn, spawnSync, execFile, exec } from "node:child_process";\nimport { promisify } from "node:util";\n';
const valid = (code: string) => ({ code: header + code });
const problem = (api: string, reason: string) => ({ messageId: "unprovable", data: { api, reason } });
const invalid = (code: string, api: string, reason: string) => ({ code: header + code, errors: [problem(api, reason)] });

tester.run("cairn/windows-hide-child-process", rule, {
  valid: [
    valid('spawn("git", ["status"], { stdio: "ignore", windowsHide: true });'),
  ],
  invalid: [
    // Options that cannot be proved at the call site.
    invalid('spawn("git", ["status"]);', "spawn", "no options object"),

    // A launcher that is not a direct call or a promisify.

    // Ways into child_process other than a named import of a launcher.


    // Generated source has to be fully literal around every launch.

    // Reviewed allowances.
  ],
});
