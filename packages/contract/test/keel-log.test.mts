import assert from "node:assert/strict";
import test from "node:test";
import { checkKeelLog, keelLogRefusal } from "../src/keel-log.ts";

type Row = Readonly<{ id: string; done?: boolean; deps?: readonly string[]; ticket?: string }>;

const keel = (...rows: readonly Row[]): string =>
  `# Tasks\n\n${rows.map(row => `- [${row.done ? "x" : " "}] ${row.id} Title`).join("\n")}\n\n## Keel\n\n\`\`\`json keel\n${JSON.stringify({
    version: 1,
    tasks: rows.map(row => ({ task: row.id, ticket: row.ticket ?? null, noPr: null, dependsOn: row.deps ?? [], complexity: null, gate: null })),
  })}\n\`\`\`\n`;
const line = (tasks: string, what: string, reason = "operator"): string => `- 2026-12-23 | ${tasks} | ${what} | ${reason} | The owner asked.`;
const withNext = (next: readonly string[], ...rows: readonly Row[]): string => keel(...rows).replace('"version":1,', `"version":1,"next":${JSON.stringify(next)},`);
const orderMissing = (before: string, after: string, log: string | null = null) => {
  const result = checkKeelLog({ before, after, oldLog: null, newLog: log });
  assert.notEqual(result.status, "refused");
  return result.status === "missing" ? result.missing.map(({ task, what }) => `${task} ${what}`) : [];
};
const missing = (before: readonly Row[], after: readonly Row[], log: string | null = null, oldLog: string | null = null) => {
  const result = checkKeelLog({ before: keel(...before), after: keel(...after), oldLog, newLog: log });
  assert.notEqual(result.status, "refused");
  return result.status === "missing" ? result.missing.map(({ task, what }) => `${task} ${what}`) : [];
};

const first: Row = { id: "1.1" };
const second: Row = { id: "1.2" };

void test("each kind of change asks for its line and passes once the line is there", () => {
  const cases: readonly (readonly [string, readonly Row[], readonly Row[], string, string])[] = [
    ["an added task", [first], [first, second], "1.2", "added"],
    ["a removed task", [first, second], [first], "1.2", "removed"],
    ["an added dependency", [first, second], [first, { ...second, deps: ["1.1"] }], "1.2", "dependency"],
    ["a removed dependency", [first, { ...second, deps: ["1.1"] }], [first, second], "1.2", "dependency"],
    ["a tick before its dependency", [first, { ...second, deps: ["1.1"] }], [first, { ...second, deps: ["1.1"], done: true }], "1.2", "out-of-order"],
    ["an open dependency written into a finished task", [first, { ...second, done: true }], [first, { ...second, done: true, deps: ["1.1"] }], "1.2", "out-of-order"],
  ];
  for (const [name, before, after, task, what] of cases) {
    assert.deepEqual(missing(before, after), [`${task} ${what}`], name);
    assert.deepEqual(missing(before, after, line(task, what)), [], name);
  }
});

void test("a renumbered task asks for one line, matched by ticket key before id", () => {
  const before = [{ id: "1.1", ticket: "EX-1" }, { id: "1.2", deps: ["1.1"] }];
  const after = [{ id: "1.3", ticket: "EX-1" }, { id: "1.2", deps: ["1.3"] }];
  assert.deepEqual(missing(before, after), ["1.3 renumbered"]);
  assert.deepEqual(missing(before, after, line("1.3", "renumbered")), []);
  assert.deepEqual(missing(before, [{ id: "1.1" }, ...after]), ["1.1 added", "1.3 renumbered"]);
});

void test("ticks in order, ticket keys, titles, moved rows and an old out-of-order tick need no line", () => {
  const linked = { ...second, deps: ["1.1"] };
  assert.deepEqual(missing([first, linked], [{ ...first, done: true }, { ...linked, done: true }]), []);
  assert.deepEqual(missing([first, linked], [{ ...linked, ticket: "EX-2" }, first]), []);
  const early = [first, { ...linked, done: true }];
  assert.deepEqual(missing(early, early), []);
  assert.equal(checkKeelLog({ before: keel(first), after: keel(first).replace("Title", "Words"), oldLog: null, newLog: null }).status, "passed");
});

void test("one line naming two tasks covers both, and a line the base had covers none", () => {
  const added = [first, second, { id: "1.3" }];
  assert.deepEqual(missing([first], added, line("1.2, 1.3", "added")), []);
  assert.deepEqual(missing([first], added, line("1.2, 1.3", "added"), line("1.2, 1.3", "added")), ["1.2 added", "1.3 added"]);
});

void test("CAI-6964: a changed order of the next list asks for an order line naming the first task that differs", () => {
  const rows = [first, second, { id: "1.3" }];
  const cases: readonly (readonly [string, readonly string[], readonly string[], string])[] = [
    ["a swap", ["1.1", "1.2"], ["1.2", "1.1"], "1.2"],
    ["a list added to a plan that had none", [], ["1.3", "1.1"], "1.3"],
    ["a shorter list", ["1.1", "1.2", "1.3"], ["1.1"], "1.2"],
    ["an emptied list", ["1.3"], [], "1.3"],
  ];
  for (const [name, before, after, task] of cases) {
    assert.deepEqual(orderMissing(withNext(before, ...rows), withNext(after, ...rows)), [`${task} order`], name);
    assert.deepEqual(orderMissing(withNext(before, ...rows), withNext(after, ...rows), line(task, "order")), [], name);
  }
});

void test("CAI-6964: ticking, removing or renumbering a listed task asks for no order line", () => {
  const one = { id: "1.1", ticket: "EX-1" };
  const before = withNext(["1.1", "1.2"], one, second);
  assert.deepEqual(orderMissing(before, withNext(["1.1", "1.2"], { ...one, done: true }, second)), []);
  assert.deepEqual(orderMissing(before, withNext(["1.2"], { ...one, done: true }, second)), []);
  assert.deepEqual(orderMissing(before, withNext(["1.2"], second)), ["1.1 removed"]);
  assert.deepEqual(orderMissing(before, withNext(["1.3", "1.2"], { ...one, id: "1.3" }, second)), ["1.3 renumbered"]);
});

void test("CAI-6964: urgent and shared-files are accepted reasons", () => {
  for (const reason of ["urgent", "shared-files"]) {
    assert.deepEqual(orderMissing(withNext([], first), withNext(["1.1"], first), line("1.1", "order", reason)), [], reason);
  }
});

void test("a keel the base lacks passes, and a removed block removes every task", () => {
  for (const before of [null, "# Tasks\n\n- [ ] 1.1 A\n"]) {
    assert.equal(checkKeelLog({ before, after: keel(first), oldLog: null, newLog: null }).status, "passed");
  }
  assert.deepEqual(checkKeelLog({ before: keel(first), after: "# Tasks\n", oldLog: null, newLog: null }),
    { status: "missing", missing: [{ task: "1.1", what: "removed" }] });
  const broken = checkKeelLog({ before: keel(first), after: keel({ ...first, deps: ["9.9"] }), oldLog: null, newLog: null });
  assert.equal(broken.status, "refused");
  assert.equal(checkKeelLog({ before: null, after: keel({ ...first, deps: ["9.9"] }), oldLog: null, newLog: null }).status, "refused");
});

void test("a list line that does not parse is refused with its line number", () => {
  const bad = [
    "- 2026-12-23 | 1.1 | added | because | Words.",
    "- 2026-02-30 | 1.1 | added | bug | Words.",
    "- 2026-12-23 | 1.1,1.2 | added | bug | Words.",
    "- 2026-12-23 | 1.1 | moved | bug | Words.",
    "- 2026-12-23 | 1.1 | added | bug | a | b",
    `- 2026-12-23 | 1.1 | added | bug | ${"a".repeat(201)}`,
    "- a note",
    "* 2026-12-23 | 1.1 | added | bug | Words.",
  ];
  for (const entry of bad) {
    const result = checkKeelLog({ before: null, after: keel(first), oldLog: null, newLog: `# Log\n\n${entry}\n` });
    assert.deepEqual(result, { status: "refused", detail: 'keel-log.md line 3 is not "- YYYY-MM-DD | tasks | what | reason | words"' }, entry);
  }
  const good = `# Log\r\n\r\nProse.\r\n${line("1.1", "stalled")}\r\n`;
  assert.equal(checkKeelLog({ before: null, after: keel(first), oldLog: null, newLog: good }).status, "passed");
});

void test("a refusal prints each line to paste and the reasons once", () => {
  assert.deepEqual(keelLogRefusal({ status: "missing", missing: [{ task: "1.2", what: "added" }, { task: "1.3", what: "removed" }] }, "2026-12-23"), [
    "keel-log.md needs these lines:",
    "- 2026-12-23 | 1.2 | added | <reason> | <words>",
    "- 2026-12-23 | 1.3 | removed | <reason> | <words>",
    "added: a task new to the plan",
    "removed: a task taken out of the plan",
    "Reasons:", "split: one task became several", "operator: the owner asked for it", "bug: a bug called for it", "review: a review found it",
    "missed: planning overlooked it", "moved: it came from another project's plan", "urgent: it cannot wait for its turn",
    "shared-files: it touches the same files as running work", "other: anything else",
  ]);
  const every = (["out-of-order", "dependency", "renumbered"] as const).map(what => ({ task: "1.1", what }));
  assert.deepEqual(keelLogRefusal({ status: "missing", missing: every }, "2026-12-23").slice(4, 7),
    ["renumbered: a task with a new number", "dependency: what a task depends on changed", "out-of-order: a ticked task depends on one not ticked"]);
});

void test("a pasted line with a placeholder left in is refused", () => {
  for (const entry of ["- 2026-12-23 | 1.1 | added | bug | <words>", "- 2026-12-23 | 1.1 | added | bug | See <reason>."]) {
    const result = checkKeelLog({ before: null, after: keel(first), oldLog: null, newLog: entry });
    assert.equal(result.status, "refused", entry);
  }
});
