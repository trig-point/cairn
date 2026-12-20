import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RuleTester } from "eslint";
import webNodeImportClosureRule from "./web-node-import-closure-rule.mts";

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
} finally {
  rmSync(fixtureDirectory, { recursive: true, force: true });
}
