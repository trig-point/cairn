import assert from "node:assert/strict";
import test from "node:test";
import {
  agentInstructions,
  GUIDE_NAMES,
  GUIDES,
  guideVersionLine,
  guideWithVersion,
  INSTRUCTIONS_HEAD_LIMIT,
  INSTRUCTIONS_LIMIT,
  ROLE_GUIDES,
  roleGuide,
  roleGuideLine,
} from "../src/guides.ts";

/** Shapes a public text must not hold; no list of real names. */
function privateShapes(text: string): string[] {
  const paths = text.match(/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\|~\/)\S*|\b[A-Z]{2,}-\d+\b|agent-config/gu) ?? [];
  const names = (text.match(/[\w-]+/gu) ?? []).filter(word => (/orch/iu.test(word) && !/^(?:orch|orchestrat(?:e|es|or|ors|ion|ing)|--orchestrator)$/iu.test(word)) || /-director$/iu.test(word));
  return [...paths, ...names];
}

void test("the start text fits its limits and says the essentials first", () => {
  const text = agentInstructions();
  assert.ok(text.length <= INSTRUCTIONS_LIMIT, `${text.length} characters`);
  const first = text.split("\n")[0]!;
  assert.ok(first.length <= 240, `${first.length} characters in the first line`);
  for (const phrase of ["`guide_read`", "`plan` before you write code or tickets", "`ask` before you ask them", "`review` before you review a change"]) assert.ok(first.includes(phrase), `not in the first line: ${phrase}`);
  const head = text.slice(0, INSTRUCTIONS_HEAD_LIMIT);
  const places = [
    "Cairn runs and watches",
    "`plan` before",
    "`ask` before",
    "`review` before",
    "even if they seem to be away",
    "Before you start agents with Cairn, read it with `orchestrator`.",
    "ask that agent",
    "own rules and skills come first",
  ].map(phrase => head.indexOf(phrase));
  assert.ok(places.every(place => place >= 0), `missing from the first ${INSTRUCTIONS_HEAD_LIMIT} characters: ${places.join()}`);
  assert.deepEqual(places, [...places].sort((left, right) => left - right));
  const long = agentInstructions([...GUIDES, { name: "later", when: "x".repeat(2_000), text: "" }]);
  assert.ok(long.startsWith(text), "a later guide only adds after the text there is");
});

void test("the list holds the exact set of guides in order", () => {
  assert.deepEqual(GUIDES.map(guide => [guide.name, guide.when]), [
    ["ask", "Before you ask the person to decide something, or need them while they are away"],
    ["plan", "When the person wants something new built, before you write tickets or code"],
    ["review", "Before you review a change or a pull request"],
    ["orchestrator", "When you are an orchestrator, or before you start agents with Cairn"],
    ["director", "When you are the director, coordinating orchestrators for the person"],
  ]);
});

void test("the review guide sends a repair after a passed review to its own check, and one after a held review to a second review", () => {
  const repair = GUIDES[2].text.split("## Repair")[1]!;
  const lines = repair.split("\n");
  assert.match(lines.find(line => line.includes("held"))!, /review the repaired commit once more/u);
  const passed = lines.find(line => line.startsWith("If it passed"))!;
  for (const part of ["cairn review-repair", "in the background", "--head <repaired commit>", "--author for every model", "full name", "pass, fail, not-needed (the repaired commit has a passed review and no open serious findings) or not-checked"]) assert.ok(passed.includes(part), part);
  assert.match(repair, /Without a pull request, review the repaired commit instead\. Do the same if the count was no-result\.$/mu);
});

void test("the role guide map holds orchestrator and director and builds one line for named and unnamed agents", () => {
  const expectedEntries = [
    ["orchestrator", "orchestrator"],
    ["director", "director"],
  ] as const;
  assert.deepEqual(Object.entries(ROLE_GUIDES), expectedEntries);
  assert.equal(roleGuide("orchestrator"), "orchestrator");
  assert.equal(roleGuide("director"), "director");
  assert.equal(roleGuide("lane"), undefined);
  assert.equal(roleGuide(undefined), undefined);

  for (const [role, guide] of expectedEntries) {
    const named = roleGuideLine(role, { name: "crew-lead", nodeId: "box-1" });
    assert.ok(named !== undefined, role);
    for (const required of ["crew-lead", "box-1", "`guide_read`", `\`${guide}\``, `\`cairn guide ${guide}\``]) {
      assert.ok(named.includes(required), `${role}: ${required}`);
    }
    assert.doesNotMatch(named, /Ask the person to give this agent a name/u);

    for (const blank of [undefined, null, "", "   "]) {
      const unnamed = roleGuideLine(role, { name: blank, nodeId: "box-1" });
      assert.ok(unnamed !== undefined, `${role} ${String(blank)}`);
      for (const required of [
        "box-1",
        "Ask the person to give this agent a name first",
        "`guide_read`",
        `\`${guide}\``,
        `\`cairn guide ${guide}\``,
      ]) {
        assert.ok(unnamed.includes(required), `${role} ${String(blank)}: ${required}`);
      }
    }
  }
  assert.equal(roleGuideLine("lane", { name: "worker", nodeId: "box-1" }), undefined);
});

void test("guide version formatting maps unknown and unreadable to Cairn version unknown", () => {
  const commit = "a".repeat(40);
  assert.equal(guideVersionLine("unknown"), "Cairn version unknown");
  assert.equal(guideVersionLine("unreadable"), "Cairn version unknown");
  assert.equal(guideVersionLine(""), "Cairn version unknown");
  assert.equal(guideVersionLine(commit), `Cairn version ${commit}`);
  const rendered = guideWithVersion(GUIDES[0], commit);
  assert.ok(rendered.endsWith(`\n\nCairn version ${commit}\n`));
});

void test("every guide that a guide names exists", () => {
  const known = new Set<string>(GUIDE_NAMES);
  const found: string[] = [];
  for (const guide of GUIDES) {
    const references = [
      ...guide.text.matchAll(/\bcairn guide ([a-z][a-z0-9-]*)/gu),
      ...guide.text.matchAll(/\bguide\s+`([a-z][a-z0-9-]*)`/gu),
      ...guide.text.matchAll(/`([a-z][a-z0-9-]*)`\s+guide\b/gu),
    ];
    for (const match of references) {
      const target = match[1]!;
      found.push(`${guide.name}->${target}`);
      assert.ok(known.has(target), `${guide.name} names missing guide ${target}`);
    }
  }
  assert.ok(found.includes("plan->plan"));
  assert.ok(found.includes("orchestrator->review"));
  assert.ok(found.includes("director->director"));
  assert.ok(found.includes("director->ask"));
});

void test("each guide is under 40 lines", () => {
  for (const guide of GUIDES) assert.ok(guide.text.trimEnd().split("\n").length < 40, guide.name);
});

void test("no guide or start text holds a private name", () => {
  // Joined here, because the config guard refuses a home path written out.
  const shapes = [["", "Users", "someone", "x"].join("/"), ["C:", "Users", "someone"].join("\\"), ["~", "notes"].join("/"), "ABC-123", "agent-config", "abc-orch", "neworch", "abc-director"];
  assert.deepEqual(privateShapes(shapes.join(" ")), shapes);
  assert.deepEqual(privateShapes("the orchestrator, --orchestrator and the director"), []);
  for (const text of [agentInstructions(), ...GUIDES.map(guide => `${guide.name} ${guide.when} ${guide.text}`)]) {
    assert.deepEqual(privateShapes(text), []);
  }
});
