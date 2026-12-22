import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RuleTester } from "eslint";
import webNodeImportClosureRule from "./web-node-import-closure-rule.mts";
import { inspectNodeTestEntry } from "./web-node-import-closure.mts";

const fixtureDirectory = mkdtempSync(join(import.meta.dirname, "__eslint_rule_fixtures__", "node-closure-rule-"));
const acceptedPath = join(fixtureDirectory, "accepted.mjs");
const rejectedPath = join(fixtureDirectory, "rejected.mjs");
const siblingPath = join(fixtureDirectory, "sibling.mjs");
writeFileSync(siblingPath, "export const sibling = true;\n");
writeFileSync(acceptedPath, 'import "./sibling.mjs";\n');
writeFileSync(rejectedPath, 'import "./missing.mjs";\n');
try {
  const ruleTester = new RuleTester();
  ruleTester.run("web-node-import-closure", webNodeImportClosureRule, {
    valid: [{ code: 'import "./sibling.mjs";', filename: acceptedPath }],
    invalid: [{
      code: 'import "./missing.mjs";',
      filename: rejectedPath,
      errors: [{ messageId: "invalidNodeImportClosure" }],
    }],
  });

  const packageSource = join(fixtureDirectory, "packages", "chat-view", "src");
  mkdirSync(packageSource, { recursive: true });
  writeFileSync(join(packageSource, "..", "package.json"), JSON.stringify({ exports: { "./plain": "./src/plain.ts", "./view": "./src/view.ts" } }));
  writeFileSync(join(packageSource, "plain.ts"), "export const plain = true;\n");
  writeFileSync(join(packageSource, "view.ts"), 'import "./component.tsx";\n');
  writeFileSync(join(packageSource, "component.tsx"), "export const component = true;\n");
  const findingsFor = (specifier: string): string[] => {
    const entry = join(fixtureDirectory, "entry.mts");
    writeFileSync(entry, `import "${specifier}";\n`);
    return inspectNodeTestEntry(entry, fixtureDirectory).map((finding) => `${finding.specifier}: ${finding.reason}`);
  };
  assert.deepEqual(findingsFor("@cairn/chat-view/view"), ["./component.tsx: Node cannot load .tsx files in a node-run import closure"]);
  assert.deepEqual(findingsFor("@cairn/chat-view/plain"), []);
} finally {
  rmSync(fixtureDirectory, { recursive: true, force: true });
}
