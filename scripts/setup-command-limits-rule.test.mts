import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { ESLint, Linter, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/setup-command-limits.mjs") as { default: Rule.RuleModule }).default;
const filename = "packages/cli/src/setup-rule-fixture.ts";
const ruleId = "cairn/setup-command-limits";
const accepted = 'import { runOutsideCommand as run } from "./outside-command.ts"; async function setup() { try { return await run(context, request, operation); } catch (cause) { privateLog(cause); return { state: "unknown" }; } }';
const rejected = 'const options = { timeout: 5_000 }; AbortSignal.timeout(2_000); const TOOL_TIMEOUT_MS = 3 * 1000; const dynamic = { timeoutMs: runtime.limit }; setTimeout(recover, 5000);';
function check(code: string, count?: number) {
  return new Linter().verify(code, [{ files: ["**/*.ts"], languageOptions: { parser: typescriptEslint.parser, globals: { setTimeout: "readonly" } },
    plugins: { cairn: { rules: { "setup-command-limits": rule } } }, rules: { [ruleId]: ["error", { files: count === undefined ? {} : {
      [filename]: { count, reason: "setup retains a reviewed limit." },
    } }] } }], { filename: join(process.cwd(), filename) });
}

void test("setup limits reject literals and unreadable slots while wrapper calls pass", () => {
  assert.deepEqual(check(rejected).map(message => message.messageId), ["literal", "literal", "literal", "unanalyzable", "literal"]);
  assert.deepEqual(check(accepted), []);
  assert.deepEqual(check('const limits = { bytes: 5000, pollMilliseconds: 5000 }; try { JSON.parse(text); } catch { recover(); }'), []);
});

void test("command catches require a parameter and reject unread parameters", () => {
  const header = 'import { runOutsideCommand as command, createSetupCommandRunner } from "./outside-command.ts";';
  const code = `${header} const alias = command; try { alias(context); } catch { recover(); }
    const run = (createSetupCommandRunner(context) satisfies ToolRunner) as ToolRunner; run!().catch(() => recover());
    try { await (((async () => command(context)) satisfies () => Promise<unknown>) as () => Promise<unknown>)!(); } catch { recover(); }
    try { command(context); } catch (cause) { recover(); } command(context).catch((cause) => recover());`;
  assert.deepEqual(check(code).map(message => message.messageId), ["dropped", "dropped", "dropped", "unusedVar", "unusedVar"]);
  assert.deepEqual(check(`${header} function local(command) { try { command(); } catch { recover(); } } try { const deferred = () => command(context); } catch { recover(); }`), []);
});

void test("counted command allowances reject additions, removals and empty files", () => {
  assert.deepEqual(check(rejected, 5), []);
  assert.equal(check(rejected, 4).filter(message => message.messageId === "count").length, 1);
  assert.equal(check(rejected, 6).filter(message => message.messageId === "count").length, 1);
  assert.equal(check("", 1)[0]?.messageId, "count");
});

void test("repository config enables command checks and rejects stale allowance keys", async () => {
  const eslint = new ESLint({ overrideConfig: typescriptEslint.configs.disableTypeChecked });
  for (const file of [filename, "packages/cli/src/setup/cloudflare-rule-fixture.ts", "packages/cli/src/uninstall-rule-fixture.ts",
    "packages/cli/src/install-host.ts", "packages/cli/src/install-member.ts", "packages/cli/src/host-install-config.ts", "packages/cli/src/member-install-config.ts"]) {
    const config = await eslint.calculateConfigForFile(file) as { rules: Record<string, unknown[]> };
    assert.equal(config.rules[ruleId]?.[0], 2, file);
    assert.deepEqual(config.rules["preserve-caught-error"], [2, { requireCatchParameter: true }]);
  }
  const allowances = JSON.parse(readFileSync(new URL("./setup-command-allowances.json", import.meta.url), "utf8")) as { files: Record<string, { count: number; reason: string }> };
  for (const file of Object.keys(allowances.files)) {
    assert.equal(existsSync(join(process.cwd(), file)), true, file);
    const config = await eslint.calculateConfigForFile(file) as { rules: Record<string, unknown[]> };
    assert.equal(config.rules[ruleId]?.[0], 2, file);
  }
  const result = await eslint.lintText(rejected, { filePath: filename });
  assert.equal(result[0]?.fatalErrorCount, 0);
  assert.equal(result[0]?.messages.filter(message => message.ruleId === ruleId).length, 5);
  const control = new ESLint({ overrideConfig: [typescriptEslint.configs.disableTypeChecked, { rules: { [ruleId]: "off" } }] });
  assert.equal((await control.lintText(rejected, { filePath: filename }))[0]?.messages.filter(message => message.ruleId === ruleId).length, 0);
});
