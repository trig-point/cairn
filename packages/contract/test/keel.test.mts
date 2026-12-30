import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { planKeelTasks, readKeel, readReclassifiedComment, refusedSectionNames } from "../src/keel.ts";
import { KEEL_TASK_TEXT_MAX, KEEL_TASK_TITLE_CUT, KEEL_WAITS_FOR_MAX } from "../src/tracked-work.ts";

const entry = (task: string, fields: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ task, ticket: null, noPr: null, dependsOn: [], complexity: null, gate: null, ...fields });
const fence = (json: string, tag = "json keel"): string => `\`\`\`${tag}\n${json}\n\`\`\``;
const keelSection = (json: string): string => `## Keel\n\n${fence(json)}\n`;
const blockOf = (tasks: readonly unknown[]): string => JSON.stringify({ version: 1, tasks });
/** Rows start on line 3. */
const fileOf = (rows: readonly string[], tasks: readonly unknown[], tail = keelSection(blockOf(tasks))): string =>
  `# Tasks\n\n${rows.join("\n")}\n\n${tail}`;

const rows = ["- [ ] 1.1 A", "- [ ] 1.2 B"];
const tasks = [entry("1.1"), entry("1.2", { dependsOn: ["1.1"] })];
const validBlock = blockOf(tasks);

await test("every rejection names its reason and the offending line or task, and returns no task data", () => {
  const cases: readonly (readonly [string, string, string, Readonly<{ line?: number; task?: string }>])[] = [
    ["mistagged keel fence", fileOf(rows, tasks, `## Keel\n\n${fence(validBlock, "keel")}\n`), "mistagged-block", { line: 8 }],
    ["mistagged fence in the keel section", fileOf(rows, tasks, `## Keel\n\n${fence(validBlock, "json")}\n`), "mistagged-block", { line: 8 }],
    ["two keel sections", fileOf(rows, tasks, `## Keel\n\nnone\n\n${keelSection(validBlock)}`), "duplicate-section", { line: 10 }],
    ["two keel blocks", fileOf(rows, tasks, `## Keel\n\n${fence(validBlock)}\n\n${fence(validBlock)}\n`), "duplicate-block", { line: 12 }],
    ["keel section without a block", fileOf(rows, tasks, "## Keel\n\nTo do.\n"), "missing-block", { line: 6 }],
    ["unclosed block", fileOf(rows, tasks, `## Keel\n\n\`\`\`json keel\n${validBlock}\n`), "unclosed-block", { line: 8 }],
    ["block before the end", fileOf(rows, tasks, `${keelSection(validBlock)}\nMore prose.\n`), "misplaced-block", { line: 8 }],
    ["block outside a keel section", fileOf(rows, tasks, `## Plan\n\n${fence(validBlock)}\n`), "misplaced-block", { line: 8 }],
    ["block under a nested heading", fileOf(rows, tasks, `## Keel\n\n### Data\n\n${fence(validBlock)}\n`), "misplaced-block", { line: 10 }],
    ["block in a list", fileOf(rows, tasks, `## Keel\n\n- ${fence(validBlock).replaceAll("\n", "\n  ")}\n`), "misplaced-block", { line: 8 }],
    ["capital X", fileOf(["- [X] 1.1 A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["star bullet", fileOf(["* [ ] 1.1 A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["extra space after the dash", fileOf(["-  [ ] 1.1 A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["no space before the box", fileOf(["-[ ] 1.1 A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["no title after the ID", fileOf(["- [ ] 1.1", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["linked ID", fileOf(["- [ ] [1.1](#a) A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["prose after the box", fileOf(["- [ ] Task 1.1 A", rows[1]!], tasks), "malformed-row", { line: 3 }],
    ["row inside an example fence", fileOf([...rows, "", "```md", "- [ ] 1.3 Example", "```"], tasks), "row-outside-list", { line: 7, task: "1.3" }],
    ["row inside an HTML comment", fileOf([...rows, "", "<!--", "- [ ] 1.3 Hidden", "-->"], tasks), "row-outside-list", { line: 7, task: "1.3" }],
    ["invalid JSON", fileOf(rows, tasks, keelSection(`${validBlock},`)), "invalid-json", { line: 9 }],
    ["YAML-only syntax", fileOf(rows, tasks, keelSection("version: 1\ntasks: []")), "invalid-json", { line: 9 }],
    ["duplicate key", fileOf(rows, tasks, keelSection(`{"version": 1,\n"version": 1, "tasks": []}`)), "duplicate-key", { line: 10 }],
    ["escaped duplicate key", fileOf(rows, tasks, keelSection(`{"version": 1, "tasks": [], "\\u0074asks": []}`)), "duplicate-key", { line: 9 }],
    ["nested duplicate key", fileOf(rows, tasks, keelSection(validBlock.replace(`"dependsOn":["1.1"]`, `"dependsOn":[],"dependsOn":["1.1"]`))), "duplicate-key", { line: 9 }],
    ["version 2", fileOf(rows, tasks, keelSection(validBlock.replace(`"version":1`, `"version":2`))), "invalid-block", { line: 9 }],
    ["unknown top-level field", fileOf(rows, tasks, keelSection(JSON.stringify({ version: 1, tasks, waves: [] }))), "invalid-block", { line: 9 }],
    ["missing field", fileOf(rows, [tasks[0], { ...tasks[1], gate: undefined }]), "invalid-block", { line: 9, task: "1.2" }],
    ["unknown task field", fileOf(rows, [tasks[0], { ...tasks[1], depends: [] }]), "invalid-block", { task: "1.2" }],
    ["null dependsOn", fileOf(rows, [tasks[0], entry("1.2", { dependsOn: null })]), "invalid-block", { task: "1.2" }],
    ["numeric dependency", fileOf(rows, [tasks[0], entry("1.2", { dependsOn: [1.1] })]), "invalid-block", { task: "1.2" }],
    ["malformed ticket", fileOf(rows, [tasks[0], entry("1.2", { ticket: "CAI 12" })]), "invalid-block", { task: "1.2" }],
    ["malformed block ID", fileOf(rows, [tasks[0], entry("1.2 ")]), "invalid-block", { task: "1.2 " }],
    ["duplicate row ID", fileOf([...rows, "- [x] 1.1 Again"], tasks), "duplicate-task", { line: 5, task: "1.1" }],
    ["duplicate block ID", fileOf(rows, [...tasks, entry("1.1")]), "duplicate-task", { task: "1.1" }],
    ["one ticket on two tasks", fileOf(rows, [entry("1.1", { ticket: "CAI-1" }), entry("1.2", { ticket: "CAI-1" })]), "duplicate-ticket", { task: "1.2" }],
    ["block task without a row", fileOf(rows, [...tasks, entry("1.3")]), "task-without-row", { task: "1.3" }],
    ["row without a block task", fileOf([...rows, "- [ ] 1.3 C"], tasks), "row-without-task", { line: 5, task: "1.3" }],
    ["repeated dependency", fileOf(rows, [tasks[0], entry("1.2", { dependsOn: ["1.1", "1.1"] })]), "repeated-dependency", { task: "1.2" }],
    ["self-edge", fileOf(rows, [tasks[0], entry("1.2", { dependsOn: ["1.2"] })]), "self-dependency", { task: "1.2" }],
    ["unknown dependency", fileOf(rows, [tasks[0], entry("1.2", { dependsOn: ["1.9"] })]), "unknown-dependency", { task: "1.2" }],
    ["task listed twice in next", fileOf(rows, tasks, keelSection(JSON.stringify({ version: 1, tasks, next: ["1.2", "1.2"] }))), "repeated-next", { task: "1.2" }],
    ["unknown task in next", fileOf(rows, tasks, keelSection(JSON.stringify({ version: 1, tasks, next: ["1.9"] }))), "unknown-next", { task: "1.9" }],
    ["cycle", fileOf(rows, [entry("1.1", { dependsOn: ["1.2"] }), tasks[1]]), "dependency-cycle", { task: "1.1" }],
  ];
  for (const [name, document, reason, where] of cases) {
    const result = readKeel(document, null);
    assert.equal(result.status, "rejected", `${name}: ${JSON.stringify(result)}`);
    assert.ok(!("tasks" in result), name);
    if (result.status !== "rejected") continue;
    assert.equal(result.reason, reason, `${name}: ${result.detail}`);
    if (where.line !== undefined) assert.equal(result.line, where.line, name);
    if (where.task !== undefined) assert.equal(result.task, where.task, name);
  }
});

await test("a valid diamond under ordinary prose reads every task and plans it", () => {
  const document = [
    "## 1. Work", "",
    "Step 1.1 lands first; see [1.2](#x) and task 1.3 (depends on: 1.1) for the rest.", "",
    "1. Numbered prose, not a task", "",
    "- [x] 1.1 Base (depends on: 9.9) (ticket: CAI-99)",
    "  - [ ] 4.4 an indented note, not a task",
    "- [ ] 1.2 Left (ticket: CAI-12)",
    "- [ ] 1.3 Right",
    "- [ ] 3.2c-ii Join", "",
    "> - [ ] 5.5 quoted, not a task", "",
    "```ts", "const example = \"- [ ] not counted by OpenSpec\";", "```", "",
    keelSection(blockOf([
      entry("1.1"), entry("1.2", { ticket: "CAI-12", dependsOn: ["1.1"], complexity: "judgment", gate: "none" }),
      entry("1.3", { noPr: "OPS", dependsOn: ["1.1"] }), entry("3.2c-ii", { dependsOn: ["1.2", "1.3"] }),
    ])),
  ].join("\n");
  const result = readKeel(document, [{ identifier: "CAI-12", category: "started" }]);
  assert.equal(result.status, "read", JSON.stringify(result));
  if (result.status !== "read") return;
  assert.deepEqual(result.tasks.map(({ task, line, checked, ticket, dependsOn, ticketStatus }) => ({ task, line, checked, ticket, dependsOn, ticketStatus })), [
    { task: "1.1", line: 7, checked: true, ticket: null, dependsOn: [], ticketStatus: "historical" },
    { task: "1.2", line: 9, checked: false, ticket: "CAI-12", dependsOn: ["1.1"], ticketStatus: "ticketed" },
    { task: "1.3", line: 10, checked: false, ticket: null, dependsOn: ["1.1"], ticketStatus: "no-pr" },
    { task: "3.2c-ii", line: 11, checked: false, ticket: null, dependsOn: ["1.2", "1.3"], ticketStatus: "missing" },
  ]);
  assert.deepEqual(result.plan.tasks.map((task) => task.wave), [1, 2, 2, 3]);
  assert.deepEqual(result.plan.ready, ["1.2", "1.3"]);
});

await test("every tasks.md on main reads its keel block with zero rejections", () => {
  const changes = new URL("../../../openspec/changes/", import.meta.url);
  const names = readdirSync(changes, { withFileTypes: true }).filter((item) => item.isDirectory() && item.name !== "archive").map((item) => item.name);
  assert.ok(names.length >= 16, names.join(", "));
  const results = names.map((name) => ({ name, result: readKeel(readFileSync(new URL(`${name}/tasks.md`, changes), "utf8"), null) }));
  assert.deepEqual(results.filter(({ result }) => result.status !== "read"), []);
});

await test("every real task has a title within the page limit and a listed section, on all keel files", () => {
  const changes = new URL("../../../openspec/changes/", import.meta.url);
  const names = readdirSync(changes, { withFileTypes: true }).filter((item) => item.isDirectory() && item.name !== "archive").map((item) => item.name);
  for (const name of names) {
    const result = readKeel(readFileSync(new URL(`${name}/tasks.md`, changes), "utf8"), null);
    assert.equal(result.status, "read", name);
    if (result.status !== "read") continue;
    const listed = new Set(result.sections.map(({ section }) => section));
    for (const task of result.tasks) {
      assert.ok(task.title.length >= 1 && task.title.length <= KEEL_TASK_TITLE_CUT && task.title.isWellFormed() && task.text.length <= KEEL_TASK_TEXT_MAX, `${name} ${task.task}`);
      assert.ok(listed.has(task.section), `${name} ${task.task}`);
    }
    for (const { title } of result.sections) assert.ok(title.length >= 1 && title.length <= 500, `${name} ${title}`);
  }
});

await test("sections come from numbered level-2 headings, a missing one reads as Section N, and unnumbered or nested headings are ignored", () => {
  const document = fileOf(
    ["## 1. First part", "", "- [ ] 1.1 A", "- [ ] 1.2a B", "", "## Notes", "", "- [ ] 2.1 C", "", "### 3. Nested", "", "- [ ] 3.1 D", "", "## 9. No tasks", "", "## 1. Again"],
    ["1.1", "1.2a", "2.1", "3.1"].map((task) => entry(task)),
  );
  const result = readKeel(document, null);
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  assert.deepEqual(result.sections, [{ section: 1, title: "First part" }, { section: 2, title: "Section 2" }, { section: 3, title: "Section 3" }]);
  assert.deepEqual(result.tasks.map(({ task, section }) => [task, section]), [["1.1", 1], ["1.2a", 1], ["2.1", 2], ["3.1", 3]]);
});

await test("a task keeps its raw row as text, and its title is that text cut to the title limit on a whole code point and ending in an ellipsis", () => {
  const cutTo = (limit: number) => `${"x".repeat(limit - 1)}…`;
  const edge = `${"x".repeat(KEEL_TASK_TITLE_CUT - 2)}😀tail`;
  const exact = "y".repeat(KEEL_TASK_TITLE_CUT);
  const long = "x".repeat(1500);
  const huge = "x".repeat(KEEL_TASK_TEXT_MAX + 50);
  const rowTexts = ["**Bold** `code`  ", long, edge, exact, huge];
  const ids = rowTexts.map((_, index) => `1.${index + 1}`);
  const result = readKeel(fileOf(rowTexts.map((text, index) => `- [ ] ${ids[index]} ${text}`), ids.map((id) => entry(id))), null);
  assert.equal(result.status, "read");
  const [bold, cut, wide, kept, over] = result.status === "read" ? result.tasks : [];
  assert.deepEqual([bold?.title, bold?.text], ["**Bold** `code`", "**Bold** `code`"]);
  assert.deepEqual([cut?.title, cut?.text], [cutTo(KEEL_TASK_TITLE_CUT), long]);
  assert.deepEqual([wide?.title, wide?.text], [`${"x".repeat(KEEL_TASK_TITLE_CUT - 2)}…`, edge]);
  assert.deepEqual([kept?.title, kept?.text], [exact, exact]);
  assert.deepEqual([over?.title, over?.text], [cutTo(KEEL_TASK_TITLE_CUT), cutTo(KEEL_TASK_TEXT_MAX)]);
});

await test("bare CR and CRLF documents read the same as LF", () => {
  const document = fileOf(rows, tasks, keelSection(JSON.stringify({ version: 1, tasks }, null, 2)));
  const expected = readKeel(document, null);
  assert.equal(expected.status, "read");
  for (const ending of ["\r", "\r\n"]) assert.deepEqual(readKeel(document.replaceAll("\n", ending), null), expected, JSON.stringify(ending));
});

await test("a 5,000-task chain that depends forward through the file reads and plans its full depth", () => {
  const ids = Array.from({ length: 5000 }, (_, index) => `1.${index + 1}`);
  const chain = ids.map((id, index) => entry(id, { dependsOn: index + 1 < ids.length ? [ids[index + 1]] : [] }));
  const result = readKeel(fileOf(ids.map((id) => `- [x] ${id} T`), chain), null);
  assert.equal(result.status, "read", JSON.stringify(result).slice(0, 300));
  if (result.status !== "read") return;
  assert.equal(result.plan.tasks[0]!.wave, 5000);
  assert.equal(result.plan.criticalPath.length, 5000);
  assert.ok(result.plan.tasks.every((task) => task.state === "finished"));
});

await test("a JSON syntax or schema error names the block line it is on", () => {
  const blockLines = (fifth: string): string => ['{"version": 1,', '"tasks": [', JSON.stringify(tasks[0]), ",", fifth, "]}"].join("\n");
  const cases = [
    ["syntax error", blockLines(`${JSON.stringify(tasks[1])} x`), "invalid-json"],
    ["schema error", blockLines(JSON.stringify({ ...tasks[1], gate: "maybe" })), "invalid-block"],
  ] as const;
  for (const [name, block, reason] of cases) {
    for (const ending of ["\n", "\r"]) {
      const result = readKeel(fileOf(rows, tasks, keelSection(block)).replaceAll("\n", ending), null);
      assert.deepEqual(result.status === "rejected" && { reason: result.reason, line: result.line }, { reason, line: 13 }, `${name} ${JSON.stringify(ending)}: ${JSON.stringify(result)}`);
    }
  }
});

const prettyBlock = JSON.stringify({ version: 1, tasks }, null, 2);
/** The rejection for `block`, and the document line whose trimmed text is `needle`. */
const rejectAt = (block: string, needle: string): Readonly<{ found: unknown; expected: number }> => {
  const document = fileOf(rows, tasks, keelSection(block));
  const result = readKeel(document, null);
  const expected = document.split("\n").findIndex((line) => line.trim() === needle) + 1;
  return { found: result.status === "rejected" ? { reason: result.reason, line: result.line } : result, expected };
};

await test("a syntax error JSON.parse reports without a position names the offending token's line", () => {
  const cases = [
    ["malformed value", prettyBlock.replace('"gate": null', '"gate": FALSE'), '"gate": FALSE'],
    ["trailing comma", prettyBlock.replace("\n  ]", ",\n  ]"), "]"],
  ] as const;
  for (const [name, block, needle] of cases) {
    const { found, expected } = rejectAt(block, needle);
    assert.deepEqual(found, { reason: "invalid-json", line: expected }, name);
  }
});

await test("an unknown task field names its own line, not its task's", () => {
  const block = prettyBlock.replace(/("dependsOn": \[\n\s+"1\.1"\n\s+\],)/u, '$1\n      "depends": [],');
  const { found, expected } = rejectAt(block, '"depends": [],');
  assert.deepEqual(found, { reason: "invalid-block", line: expected });
});

await test("CAI-6069: waitsFor is one trimmed line of up to 200 characters, null or a missing field is no wait, and anything else refuses the file", () => {
  const read = (waitsFor?: unknown) => readKeel(fileOf(rows, [tasks[0], entry("1.2", { waitsFor })]), null);
  assert.equal(KEEL_WAITS_FOR_MAX, 200);
  for (const [given, kept] of [["  three green nights  ", "three green nights"], [` ${"x".repeat(200)} `, "x".repeat(200)]] as const) {
    const result = read(given);
    assert.ok(result.status === "read", given);
    assert.deepEqual([result.tasks[1]!.waitsFor, result.plan.ready], [kept, ["1.1"]]);
  }
  for (const given of [null, undefined]) {
    const result = read(given);
    assert.ok(result.status === "read" && !("waitsFor" in result.tasks[1]!), String(given));
  }
  for (const given of ["x".repeat(201), "", "   ", "one\ntwo", "one\r", 3, ["one"], false]) {
    const result = read(given);
    assert.ok(result.status === "rejected", JSON.stringify(given));
    assert.deepEqual([result.reason, result.task], ["invalid-block", "1.2"], JSON.stringify(given));
  }
});

await test("trigger-gated waits point to Known issues while event waits remain valid", () => {
  for (const waitsFor of ["Trigger: adoption", "Its trigger: customer demand", "**Trigger:** adoption", "**Trigger**: adoption"]) {
    const result = readKeel(fileOf(rows, [tasks[0], entry("1.2", { waitsFor })]), null);
    assert.equal(result.status, "rejected", waitsFor);
    if (result.status === "rejected") {
      assert.equal(result.task, "1.2");
      assert.match(result.detail, /Known issues/u);
    }
  }
  assert.equal(readKeel(fileOf(rows, [tasks[0], entry("1.2", { waitsFor: "After deployment" })]), null).status, "read");
});

await test("an event wait can mention a workflow trigger", () => {
  for (const waitsFor of ["After deployment (workflow trigger: schedule)", "After its TRIGGER: adoption"]) {
    assert.equal(readKeel(fileOf(rows, [tasks[0], entry("1.2", { waitsFor })]), null).status, "read", waitsFor);
  }
});

await test("CAI-6964: next is read on every plan, empty when absent or null, and anything but a list of task numbers refuses the file", () => {
  const read = (next: unknown) => readKeel(fileOf(["- [x] 1.1 A", rows[1]!], tasks, keelSection(JSON.stringify({ version: 1, tasks, next }))), null);
  for (const [given, kept] of [[undefined, []], [null, []], [[], []], [["1.2", "1.1"], ["1.2", "1.1"]]] as const) {
    const result = read(given);
    assert.ok(result.status === "read", JSON.stringify(given));
    assert.deepEqual([result.next, result.plan.ready], [kept, ["1.2"]], JSON.stringify(given));
  }
  for (const given of ["1.2", 1, {}, [1.2], [null], ["one"]]) {
    const result = read(given);
    assert.ok(result.status === "rejected", JSON.stringify(given));
    assert.equal(result.reason, "invalid-block", JSON.stringify(given));
  }
});

await test("CAI-5426: stored tasks plan the same as a fresh read, and a later membership re-plans them without the file", () => {
  const members = [{ identifier: "CAI-1", category: "completed" }] as const;
  const read = readKeel(fileOf(rows, [entry("1.1", { ticket: "CAI-1" }), entry("1.2", { ticket: "CAI-2", dependsOn: ["1.1"] })]), members);
  assert.ok(read.status === "read");
  assert.deepEqual(planKeelTasks(read.tasks, members), read.plan);
  assert.notDeepEqual(planKeelTasks(read.tasks, null), read.plan);
});

/** CAI-5500's reclassification comment as Linear returned it on Dec 11, verbatim. */
const REAL_RECLASSIFIED = "```json reclassified\n{\"version\":1,\"from\":\"standard\",\"to\":\"judgment\",\"actor\":\"tracker-orch\",\"reason\":\"raise trigger 2: one fault family in R1 and R2 of #2700 (a connection is used before the pasted workspace is checked)\",\"at\":\"2026-12-07T18:22:00Z\"}\n```";

void test("CAI-5462: a reclassification comment is exactly one closed `json reclassified` fence with a strict record; anything else naming reclassified is unreadable and the rest are not records", () => {
  const record = (fields: Record<string, unknown> = {}) => JSON.stringify({ version: 1, from: "standard", to: "judgment", actor: "tracker-orch", reason: "raise trigger 2", at: "2026-12-07T18:22:00Z", ...fields });
  assert.deepEqual(readReclassifiedComment(`  ${REAL_RECLASSIFIED}\n\n`), { kind: "record", from: "standard", to: "judgment", actor: "tracker-orch",
    reason: "raise trigger 2: one fault family in R1 and R2 of #2700 (a connection is used before the pasted workspace is checked)" });
  const unreadable = {
    "prose before": `Raised.\n\n${fence(record(), "json reclassified")}`,
    "prose after": `${fence(record(), "json reclassified")}\nThanks.`,
    "another info": fence(record(), "json reclassified extra"),
    "another language": fence(record(), "jsonc reclassified"),
    "unclosed": `\`\`\`json reclassified\n${record()}`,
    "duplicate keys": fence(record().replace("{", '{"actor":"first",'), "json reclassified"),
    "not json": fence("{version: 1}", "json reclassified"),
    "unknown key": fence(record({ ticket: "CAI-1" }), "json reclassified"),
    "same class": fence(record({ to: "standard" }), "json reclassified"),
    "clerical": fence(record({ from: "clerical" }), "json reclassified"),
    "blank actor": fence(record({ actor: "  " }), "json reclassified"),
    "two-line reason": fence(record({ reason: "one\ntwo" }), "json reclassified"),
    "leading break in reason": fence(record({ reason: "\nraise trigger 2" }), "json reclassified"),
    "trailing break in actor": fence(record({ actor: "tracker-orch\r\n" }), "json reclassified"),
    "long reason": fence(record({ reason: "x".repeat(401) }), "json reclassified"),
    "bad at": fence(record({ at: "yesterday" }), "json reclassified"),
  };
  for (const [name, body] of Object.entries(unreadable)) assert.deepEqual(readReclassifiedComment(body), { kind: "unreadable" }, name);
  for (const body of ["reclassified: standard to judgment", fence(JSON.stringify({ kind: "reclassified" }), "json"), "Looks good."]) {
    assert.deepEqual(readReclassifiedComment(body), { kind: "none" }, body);
  }
});

await test("a section with an open task is refused when a date or a catch-all word is its whole name", () => {
  const named = (title: string, box = " "): string => fileOf([`## 1. ${title}`, "", `- [${box}] 1.1 A`], [entry("1.1")]);
  const refused = [
    "Open tickets added to the keel on Dec 19", "Kept from the sorting of Dec 22", "Install tests that wait", "Later", "Other work", "The rest",
    "Fixes of November 3", "Found 2026-12-19", "Other work (install)", "Later [after V1 (Web)]", "Tests that are waiting",
  ];
  for (const title of refused) assert.deepEqual(refusedSectionNames(named(title)), [{ line: 3, title }], title);
  const accepted = [
    "Other OpenAI-compatible endpoints", "Report other workloads", "Other test failures", "Later coverage",
    "What leaves the shared agent configuration", "Fleet model gateway (operator rulings 2026-10-04 and 2026-10-05, design decisions 17 and 18)",
  ];
  for (const title of accepted) assert.deepEqual(refusedSectionNames(named(title)), [], title);
  assert.deepEqual(refusedSectionNames(named("[Later](#later) `work`")), [{ line: 3, title: "Later work" }]);
  assert.deepEqual(refusedSectionNames(named("Kept from the sorting of Dec 22", "x")), []);
});
