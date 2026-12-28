import assert from "node:assert/strict";
import test from "node:test";
import { agentInstructions, GUIDES, INSTRUCTIONS_HEAD_LIMIT, INSTRUCTIONS_LIMIT } from "../src/guides.ts";

/** Shapes a public text must not hold; no list of real names. */
function privateShapes(text: string): string[] {
  const paths = text.match(/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\|~\/)\S*|\b[A-Z]{2,}-\d+\b|agent-config/gu) ?? [];
  const names = (text.match(/[\w-]+/gu) ?? []).filter(word => (/orch/iu.test(word) && !/^orchestrat(?:e|es|or|ors|ion|ing)$/iu.test(word)) || /-director$/iu.test(word));
  return [...paths, ...names];
}

void test("the start text fits its limits and says the essentials first", () => {
  const text = agentInstructions();
  assert.ok(text.length <= INSTRUCTIONS_LIMIT, `${text.length} characters`);
  const first = text.split("\n")[0]!;
  assert.ok(first.length <= 240, `${first.length} characters in the first line`);
  for (const phrase of ["`guide_read`", "`plan` before you write code or tickets", "`ask` before you ask them", "`review` before you review a change"]) assert.ok(first.includes(phrase), `not in the first line: ${phrase}`);
  const head = text.slice(0, INSTRUCTIONS_HEAD_LIMIT);
  const places = ["Cairn runs and watches", "`plan` before", "`ask` before", "`review` before", "even if they seem to be away", "ask that agent", "own rules and skills come first"]
    .map(phrase => head.indexOf(phrase));
  assert.ok(places.every(place => place >= 0), `missing from the first ${INSTRUCTIONS_HEAD_LIMIT} characters: ${places.join()}`);
  assert.deepEqual(places, [...places].sort((left, right) => left - right));
  const long = agentInstructions([...GUIDES, { name: "later", when: "x".repeat(2_000), text: "" }]);
  assert.ok(long.startsWith(text), "a later guide only adds after the text there is");
});

void test("the list holds the ask guide, the plan guide and then the review guide", () => {
  assert.deepEqual(GUIDES.map(guide => [guide.name, guide.when]), [
    ["ask", "Before you ask the person to decide something, or need them while they are away"],
    ["plan", "When the person wants something new built, before you write tickets or code"],
    ["review", "Before you review a change or a pull request"],
  ]);
});

void test("each guide is under 40 lines", () => {
  for (const guide of GUIDES) assert.ok(guide.text.trimEnd().split("\n").length < 40, guide.name);
});

void test("no guide or start text holds a private name", () => {
  // Joined here, because the config guard refuses a home path written out.
  const shapes = [["", "Users", "someone", "x"].join("/"), ["C:", "Users", "someone"].join("\\"), ["~", "notes"].join("/"), "ABC-123", "agent-config", "abc-orch", "neworch", "abc-director"];
  assert.deepEqual(privateShapes(shapes.join(" ")), shapes);
  assert.deepEqual(privateShapes("the orchestrator and the director"), []);
  for (const text of [agentInstructions(), ...GUIDES.map(guide => `${guide.name} ${guide.when} ${guide.text}`)]) {
    assert.deepEqual(privateShapes(text), []);
  }
});
