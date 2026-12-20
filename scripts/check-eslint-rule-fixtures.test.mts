import test from "node:test";
import { checkEslintRuleFixtures } from "./check-eslint-rule-fixtures.mts";


void test("the repository config reports each fixture's expected rule and severity", async () => {
  await checkEslintRuleFixtures();
});
