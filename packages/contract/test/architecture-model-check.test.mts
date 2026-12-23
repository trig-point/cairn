import assert from "node:assert/strict";
import test from "node:test";

import type { GroupedArchitectureModel } from "../src/architecture/model.ts";
import {
  CONNECTION_KINDS,
  MAX_BOXES,
  MAX_CONNECTIONS,
  MAX_POINTERS,
  PARENT_KIND_BY_BOX_KIND,
  architecturePointerPaths,
  checkArchitectureModel,
  judgeArchitectureModel,
  describeCheckedModel,
} from "../src/architecture/model-check.ts";
import { MAP_FILE_LIMITS, REPOSITORY_MAP_FILE } from "../src/architecture/map-files.ts";

const SERVER_PATH = "packages/sidecar/src/server.ts";
const WEB_PATH = "apps/web/src/main.tsx";

const FILES: ReadonlyMap<string, string> = new Map([
  [SERVER_PATH, "export async function handleUpgrade(request) {\n  return new WebSocketServer({ noServer: true });\n}\n"],
  [WEB_PATH, "const root = createRoot(document.getElementById(\"root\"));\nroot.render(<App />);\n"],
]);

function readFrom(files: ReadonlyMap<string, string>): (path: string) => string | undefined {
  return (path) => files.get(path);
}

const serverPointer = { path: SERVER_PATH, symbol: "async function handleUpgrade(" };
const webPointer = { path: WEB_PATH, symbol: "createRoot(" };

function box(id: string, kind: string, parent: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const details = `The ${id} in more words. It is a test box.`;
  return { id, kind, name: id, technology: "TypeScript", description: `The ${id}.`, details, parent, pointers: [serverPointer], ...extra };
}

function connection(id: string, from: string, to: string, kind: string): Record<string, unknown> {
  return { id, from, to, kind, label: `${from} to ${to}`, pointers: [serverPointer] };
}

type LooseGroup = { name: string; boxes: string[] };
type LooseModel = { boxes: Record<string, unknown>[]; connections: Record<string, unknown>[]; levels?: { level: unknown; groups: LooseGroup[] }[] };

/** One group per level listing every box id on it once, so a case about another rule never trips a group rule. */
function groupEachLevel(model: LooseModel): void {
  const levelIds = [...new Set(model.boxes.map((entry) => entry.parent))];
  model.levels = levelIds.map((level) => ({
    level,
    groups: [{ name: `All of ${typeof level === "string" ? level : "the system"}`, boxes: [...new Set(model.boxes.filter((entry) => entry.parent === level).map((entry) => String(entry.id)))] }],
  }));
}

const BASE: LooseModel = {
  boxes: [
    box("operator", "person", null, { pointers: [webPointer] }),
    box("cairn", "system", null),
    box("github", "outside-service", null),
    box("web-app", "program", "cairn", { libraries: ["@cairn/contract"], pointers: [webPointer, serverPointer] }),
    box("sidecar", "program", "cairn"),
    box("state-db", "store", "cairn"),
    box("web-server", "part", "sidecar"),
    box("agent-registry", "part", "sidecar"),
  ],
  connections: [
    connection("operator-uses-web-app", "operator", "web-app", "http"),
    connection("web-app-to-web-server", "web-app", "web-server", "websocket"),
    connection("web-server-to-registry", "web-server", "agent-registry", "call"),
  ],
};
groupEachLevel(BASE);

/** A copy of BASE after the edit, regrouped unless the edit is about groups. */
function variant(edit: (model: LooseModel) => void, regroup = true): LooseModel {
  const copy = structuredClone(BASE);
  edit(copy);
  if (regroup) groupEachLevel(copy);
  return copy;
}

function groupsOf(model: LooseModel, level: string | null): LooseGroup[] {
  const found = model.levels?.find((entry) => entry.level === level);
  if (found === undefined) throw new Error(`no level ${String(level)} in the test model`);
  return found.groups;
}

/**
 * A programs level where the group "Hub" holds only web-app, which reaches the operator, the sidecar and
 * one store per count: 3 + storeCount boxes drawn. Every store but the last sits in "Stores"; the last sits in "Last".
 */
function hubModel(storeCount: number): LooseModel {
  return variant((model) => {
    const storeIds = Array.from({ length: storeCount }, (_unused, position) => `store-${position + 1}`);
    for (const id of storeIds) {
      model.boxes.push(box(id, "store", "cairn"));
      model.connections.push(connection(`web-app-to-${id}`, "web-app", id, "file"));
    }
    groupEachLevel(model);
    groupsOf(model, "cairn").splice(0, 1,
      { name: "Hub", boxes: ["web-app"] },
      { name: "Stores", boxes: ["sidecar", "state-db", ...storeIds.slice(0, -1)] },
      { name: "Last", boxes: storeIds.slice(-1) },
    );
  }, false);
}

function boxIn(model: LooseModel, id: string): Record<string, unknown> {
  const found = model.boxes.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no box ${id} in the test model`);
  return found;
}

function connectionIn(model: LooseModel, id: string): Record<string, unknown> {
  const found = model.connections.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no connection ${id} in the test model`);
  return found;
}

type RuleCase = {
  readonly rule: string;
  readonly accepted: unknown;
  readonly rejected: unknown;
  readonly problem: string;
};

const RULE_CASES: readonly RuleCase[] = [
  {
    rule: "the model has boxes and connections lists",
    accepted: BASE,
    rejected: { boxes: BASE.boxes },
    problem: "the model is not an object with boxes and connections lists",
  },
  {
    rule: "ids are unique",
    accepted: variant((model) => model.boxes.push(box("cache-db", "store", "cairn"))),
    rejected: variant((model) => model.boxes.push(box("sidecar", "store", "cairn"))),
    problem: 'box id "sidecar" is repeated',
  },
  {
    rule: "ids are kebab-case",
    accepted: variant((model) => (boxIn(model, "state-db").id = "state-db-2")),
    rejected: variant((model) => (boxIn(model, "state-db").id = "State_DB")),
    problem: 'box id "State_DB" is not kebab-case',
  },
  {
    rule: "ids have no underscores",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "state-db").id = "state_db")),
    problem: 'box id "state_db" is not kebab-case',
  },
  {
    rule: "a box has a name",
    accepted: BASE,
    rejected: variant((model) => delete boxIn(model, "github").name),
    problem: 'box "github": has no name',
  },
  {
    rule: "a box name is not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").name = "  ")),
    problem: 'box "github": has no name',
  },
  {
    rule: "a box has a technology",
    accepted: BASE,
    rejected: variant((model) => delete boxIn(model, "github").technology),
    problem: 'box "github": has no technology',
  },
  {
    rule: "a box technology is not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").technology = "\t")),
    problem: 'box "github": has no technology',
  },
  {
    rule: "a program's libraries are a list",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "web-app").libraries = "@cairn/contract")),
    problem: 'box "web-app": libraries is not a list',
  },
  {
    rule: "a program's library names are not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "web-app").libraries = ["@cairn/contract", " "])),
    problem: 'box "web-app": a library name is blank',
  },
  {
    rule: "a box kind is in the closed set",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "state-db").kind = "container")),
    problem: 'box "state-db": kind "container" is not one of person, system, outside-service, program, store, part',
  },
  {
    rule: "a connection kind is in the closed set",
    accepted: variant((model) => (connectionIn(model, "web-server-to-registry").kind = "file")),
    rejected: variant((model) => (connectionIn(model, "web-server-to-registry").kind = "grpc")),
    problem: 'connection "web-server-to-registry": kind "grpc" is not one of http, websocket, socket, process, file, call',
  },
  {
    rule: "a parent exists",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "state-db").parent = "no-such-system")),
    problem: 'box "state-db": parent "no-such-system" does not exist',
  },
  {
    rule: "a part sits in a program",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "agent-registry").parent = "cairn")),
    problem: 'box "agent-registry": a part needs a parent of kind program, not "system"',
  },
  {
    rule: "a program has a parent",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "web-app").parent = null)),
    problem: 'box "web-app": a program needs a parent of kind system',
  },
  {
    rule: "a person has no parent",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "operator").parent = "cairn")),
    problem: 'box "operator": a person has no parent, but sits in "cairn"',
  },
  ...(["operator", "cairn", "github"] as const).map((id) => ({
    rule: `the root box ${id} has a parent of exactly null`,
    accepted: BASE,
    rejected: variant((model) => delete boxIn(model, id).parent),
    problem: `box "${id}": a ${String(boxIn(BASE, id).kind)} needs its parent set to null`,
  })),
  ...([
    ["a parent segment", "packages/../secrets", 'has a ".." segment'],
    ["a current-folder segment", "./packages/a.ts", 'has a "." segment'],
    ["a leading slash", "/etc/a.ts", 'starts with "/"'],
    ["a trailing slash", "packages/sidecar/", 'ends with "/"'],
    ["a backslash", "packages\\a.ts", "has a backslash"],
    ["an empty segment", "packages//a.ts", "has an empty segment"],
    ["a control character", "packages/a\u0000.ts", "has a control character"],
  ] as const).map(([label, path, reason]) => ({
    rule: `a box pointer path refuses ${label}`,
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ path, symbol: "createRoot(" }])),
    problem: `box "github": pointer path ${JSON.stringify(path)} ${reason}`,
  })),
  {
    rule: "a connection pointer path is a plain repository path",
    accepted: BASE,
    rejected: variant((model) => (connectionIn(model, "web-server-to-registry").pointers = [{ path: "../a.ts", symbol: "start(" }])),
    problem: 'connection "web-server-to-registry": pointer path "../a.ts" has a ".." segment',
  },
  {
    rule: "both connection ends exist",
    accepted: BASE,
    rejected: variant((model) => (connectionIn(model, "operator-uses-web-app").to = "nowhere")),
    problem: 'connection "operator-uses-web-app": end "nowhere" does not exist',
  },
  {
    rule: "a connection's from end exists",
    accepted: BASE,
    rejected: variant((model) => (connectionIn(model, "operator-uses-web-app").from = "nobody")),
    problem: 'connection "operator-uses-web-app": end "nobody" does not exist',
  },
  {
    rule: "a connection end has no parts",
    accepted: BASE,
    rejected: variant((model) => (connectionIn(model, "web-app-to-web-server").to = "sidecar")),
    problem: 'connection "web-app-to-web-server": end "sidecar" has parts, so the connection belongs on one of them',
  },
  {
    rule: "a connection label is at most 60 characters",
    accepted: variant((model) => (connectionIn(model, "operator-uses-web-app").label = "l".repeat(60))),
    rejected: variant((model) => (connectionIn(model, "operator-uses-web-app").label = "l".repeat(61))),
    problem: 'connection "operator-uses-web-app": label is 61 characters, over 60',
  },
  {
    rule: "a description is at most 120 characters",
    accepted: variant((model) => (boxIn(model, "github").description = "d".repeat(120))),
    rejected: variant((model) => (boxIn(model, "github").description = "d".repeat(121))),
    problem: 'box "github": description is 121 characters, over 120',
  },
  {
    rule: "only a program lists libraries",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "state-db").libraries = ["better-sqlite3"])),
    problem: 'box "state-db": only a program lists libraries',
  },
  {
    rule: "a box has a pointer",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [])),
    problem: 'box "github": has no code pointer',
  },
  {
    rule: "a connection has a pointer",
    accepted: BASE,
    rejected: variant((model) => (connectionIn(model, "web-server-to-registry").pointers = [])),
    problem: 'connection "web-server-to-registry": has no code pointer',
  },
  {
    rule: "a symbol is not empty",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ path: SERVER_PATH, symbol: "" }])),
    problem: `box "github": the pointer to ${SERVER_PATH} has an empty symbol`,
  },
  {
    rule: "a symbol is not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ path: SERVER_PATH, symbol: " \t " }])),
    problem: `box "github": the pointer to ${SERVER_PATH} has an empty symbol`,
  },
  {
    rule: "a pointer has a path",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ symbol: "createRoot(" }])),
    problem: 'box "github": a pointer has no path',
  },
  {
    rule: "a pointer path is not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ path: " ", symbol: "createRoot(" }])),
    problem: 'box "github": a pointer has no path',
  },
  {
    rule: "a pointed-at file exists",
    accepted: BASE,
    rejected: variant(
      (model) => (connectionIn(model, "web-server-to-registry").pointers = [{ path: "packages/sidecar/src/no-such-file.ts", symbol: "start(" }]),
    ),
    problem: 'connection "web-server-to-registry": packages/sidecar/src/no-such-file.ts does not exist',
  },
  {
    rule: "a symbol appears in its file",
    accepted: variant((model) => (boxIn(model, "github").pointers = [{ path: SERVER_PATH, symbol: "new WebSocketServer(" }])),
    rejected: variant((model) => (boxIn(model, "github").pointers = [{ path: SERVER_PATH, symbol: "function handleDowngrade(" }])),
    problem: `box "github": ${SERVER_PATH} does not contain "function handleDowngrade("`,
  },
  {
    rule: "a box has details",
    accepted: BASE,
    rejected: variant((model) => delete boxIn(model, "github").details),
    problem: 'box "github": has no details',
  },
  {
    rule: "a box's details are not blank",
    accepted: BASE,
    rejected: variant((model) => (boxIn(model, "github").details = " \n ")),
    problem: 'box "github": has no details',
  },
  {
    rule: "details are at most 600 characters",
    accepted: variant((model) => (boxIn(model, "github").details = "d".repeat(600))),
    rejected: variant((model) => (boxIn(model, "github").details = "d".repeat(601))),
    problem: 'box "github": details is 601 characters, over 600',
  },
  {
    rule: "a box is in a group on its level",
    accepted: BASE,
    rejected: variant((model) => groupsOf(model, null)[0]?.boxes.splice(2, 1), false),
    problem: 'box "github": is in no group on its level',
  },
  {
    rule: "a box is in only one group on its level",
    accepted: variant((model) => {
      groupsOf(model, null)[0]?.boxes.splice(2, 1);
      groupsOf(model, null).push({ name: "Services", boxes: ["github"] });
    }, false),
    rejected: variant((model) => groupsOf(model, null).push({ name: "Services", boxes: ["github"] }), false),
    problem: 'box "github": is in more than one group on its level: "All of the system", "Services"',
  },
  {
    rule: "a group names only boxes that exist",
    accepted: BASE,
    rejected: variant((model) => groupsOf(model, null)[0]?.boxes.push("no-such-box"), false),
    problem: 'group "All of the system" on the system level: "no-such-box" is not one of the level\'s own boxes',
  },
  {
    rule: "a group names only its own level's boxes",
    accepted: BASE,
    rejected: variant((model) => groupsOf(model, null)[0]?.boxes.push("web-server"), false),
    problem: 'group "All of the system" on the system level: "web-server" is not one of the level\'s own boxes',
  },
  {
    rule: "a group has a name",
    accepted: BASE,
    rejected: variant((model) => {
      const group = groupsOf(model, "sidecar")[0];
      if (group !== undefined) group.name = " ";
    }, false),
    problem: 'a group on level "sidecar" has no name',
  },
  {
    rule: "a group lists at least one box",
    accepted: BASE,
    rejected: variant((model) => groupsOf(model, null).push({ name: "Empty", boxes: [] }), false),
    problem: 'group "Empty" on the system level: lists no boxes',
  },
  {
    rule: "a group lists each box once",
    accepted: BASE,
    rejected: variant((model) => groupsOf(model, null)[0]?.boxes.push("github"), false),
    problem: 'group "All of the system" on the system level: lists "github" more than once',
  },
  {
    rule: "a group draws at most 12 boxes, its stand-ins included",
    accepted: hubModel(9),
    rejected: hubModel(10),
    problem: 'group "Hub" on level "cairn": draws 13 boxes (1 own, 12 stand-ins), over 12',
  },
];

for (const ruleCase of RULE_CASES) {
  void test(`the check accepts and rejects one model for the rule: ${ruleCase.rule}`, () => {
    assert.deepEqual(checkArchitectureModel(ruleCase.accepted, readFrom(FILES)), []);
    assert.deepEqual(checkArchitectureModel(ruleCase.rejected, readFrom(FILES)), [ruleCase.problem]);
  });
}

void test("a missing file or text is an outdated link, and every other pointer problem is a fault", () => {
  const gone = { path: "gone.ts", symbol: "createRoot(" };
  const moved = { path: WEB_PATH, symbol: "renamed(" };
  const outdated = variant((edited) => {
    boxIn(edited, "github").pointers = [gone, moved];
  });
  assert.deepEqual(judgeArchitectureModel(outdated, readFrom(FILES)), { faults: [], outdated: [gone, moved] });
  assert.equal(checkArchitectureModel(outdated, readFrom(FILES)).length, 2);
  for (const pointers of [[], [{ path: "../gone.ts", symbol: "a" }], [{ path: WEB_PATH, symbol: " " }]]) {
    const judged = judgeArchitectureModel(variant((edited) => { boxIn(edited, "github").pointers = pointers; }), readFrom(FILES));
    assert.deepEqual([judged.faults.length, judged.outdated], [1, []], JSON.stringify(pointers));
  }
  const misshaped = variant((edited) => {
    boxIn(edited, "github").pointers = [gone];
    boxIn(edited, "github").extra = true;
  });
  assert.equal(judgeArchitectureModel(misshaped, readFrom(FILES)).faults.length, 1);
});

void test("the check asks its reader only for safe paths, all of which can be listed first", () => {
  const model = variant((edited) => {
    boxIn(edited, "github").pointers = [{ path: "../outside.ts", symbol: "createRoot(" }, webPointer];
  });
  const listed = architecturePointerPaths(model);
  assert.deepEqual(listed.toSorted(), [WEB_PATH, SERVER_PATH].toSorted());
  const asked: string[] = [];
  checkArchitectureModel(model, (path) => {
    asked.push(path);
    return FILES.get(path);
  });
  assert.deepEqual(asked.toSorted(), listed.toSorted());
  assert.deepEqual(architecturePointerPaths({ boxes: "none" }), []);
});

void test("a model whose parents loop gets its problems listed instead of an endless parent walk", () => {
  const model = variant((edited) => {
    boxIn(edited, "web-app").parent = "sidecar";
    boxIn(edited, "sidecar").parent = "web-app";
  });
  assert.deepEqual(checkArchitectureModel(model, readFrom(FILES)), [
    'box "web-app": a program needs a parent of kind system, not "program"',
    'box "sidecar": a program needs a parent of kind system, not "program"',
    'connection "operator-uses-web-app": end "web-app" has parts, so the connection belongs on one of them',
    'connection "web-app-to-web-server": end "web-app" has parts, so the connection belongs on one of them',
  ]);
});

void test("a file with CRLF line endings gives the same result as its LF copy", () => {
  const crlfFiles = new Map([...FILES].map(([path, text]) => [path, text.replace(/\n/g, "\r\n")]));
  const spanningSymbol = { path: SERVER_PATH, symbol: "(request) {\n  return new WebSocketServer(" };
  const model = variant((edited) => {
    boxIn(edited, "github").pointers = [spanningSymbol];
    boxIn(edited, "cairn").pointers = [{ path: SERVER_PATH, symbol: "function handleDowngrade(" }];
  });
  const lfResult = checkArchitectureModel(model, readFrom(FILES));
  assert.deepEqual(lfResult, [`box "cairn": ${SERVER_PATH} does not contain "function handleDowngrade("`]);
  assert.deepEqual(checkArchitectureModel(model, readFrom(crlfFiles)), lfResult);
});

void test("a symbol written with CRLF line endings matches the same text in an LF file", () => {
  const model = variant((edited) => {
    boxIn(edited, "github").pointers = [{ path: SERVER_PATH, symbol: "(request) {\r\n  return new WebSocketServer(" }];
  });
  assert.deepEqual(checkArchitectureModel(model, readFrom(FILES)), []);
});

void test("the passing line counts boxes, connections and pointers", () => {
  const model = BASE as unknown as GroupedArchitectureModel;
  assert.deepEqual(checkArchitectureModel(model, readFrom(FILES)), []);
  assert.equal(describeCheckedModel(model), "Checked 8 boxes, 3 connections and 12 pointers: no problems.");
});

void test("the parent-kind table covers every box kind with its one parent kind, and nothing else", () => {
  const expectedParentKinds: Record<string, string | null> = {
    person: null,
    system: null,
    "outside-service": null,
    program: "system",
    store: "system",
    part: "program",
  };
  assert.deepEqual({ ...PARENT_KIND_BY_BOX_KIND }, expectedParentKinds);
  assert.deepEqual([...CONNECTION_KINDS].sort(), ["call", "file", "http", "process", "socket", "websocket"]);
});

/** The check's answer for text as a host would read it from another repository. */
function checkJson(model: unknown): string[] {
  return checkArchitectureModel(JSON.parse(JSON.stringify(model)), readFrom(FILES));
}

void test("parents that loop or run long through numeric ids are reported without an endless walk", () => {
  const numbered = (id: number, parent: number) => ({ ...box("x", "program", null), id, parent });
  for (const boxes of [[numbered(1, 2), numbered(2, 1)], [numbered(1, 1)]]) {
    const problems = checkJson({ boxes, connections: [], levels: [{ level: 1, groups: [{ name: "All", boxes: [2] }] }] });
    assert.ok(problems.includes(`box 1: parent ${String(boxes[0]?.parent)} does not exist`), problems.join("\n"));
  }
});

void test("a value with no usable toString is described instead of converted", () => {
  const hostile = { toString: 1, valueOf: 1 };
  const model = variant((edited) => {
    Object.assign(boxIn(edited, "github"), { id: hostile, kind: [hostile] });
    Object.assign(connectionIn(edited, "web-server-to-registry"), { from: hostile, kind: hostile });
  }, false);
  model.levels = [{ level: hostile, groups: [{ name: "All", boxes: [hostile as unknown as string] }] }];
  const problems = checkJson(model);
  for (const expected of [
    "box id (an object) is not kebab-case",
    "box (an object): kind (a list) is not one of person, system, outside-service, program, store, part",
    'connection "web-server-to-registry": end (an object) does not exist',
    'group "All" on level (an object): (an object) is not one of the level\'s own boxes',
  ]) assert.ok(problems.includes(expected), `${expected} missing from ${problems.join("\n")}`);
  for (const value of [null, 1, "boxes", [], {}, { boxes: [null, [[]]], connections: [hostile], levels: [hostile, null] }]) {
    assert.notDeepEqual(checkJson(value), [], JSON.stringify(value));
  }
});

void test("a very long id is reported, and quoted only in part", () => {
  const id = "a-".repeat(5_000_000);
  const problems = checkArchitectureModel(variant((model) => (boxIn(model, "github").id = id)), readFrom(FILES));
  assert.deepEqual(problems, [`box id "${id.slice(0, 200)}..." is not kebab-case`]);
});

void test("the check refuses what the strict map shape refuses, naming the box or connection", () => {
  assert.deepEqual(checkJson({ boxes: [], connections: [] }), ["the model: levels: Invalid input: expected array, received undefined"]);
  assert.deepEqual(checkJson({ ...BASE, extra: 1 }), ['the model: Unrecognized key: "extra"']);
  assert.deepEqual(checkJson(variant((model) => (boxIn(model, "github").colour = "red"))), ['box "github": Unrecognized key: "colour"']);
  assert.deepEqual(checkJson(variant((model) => (connectionIn(model, "web-server-to-registry").pointers = [{ ...serverPointer, line: 3 }]))), [
    'connection "web-server-to-registry": pointers.0: Unrecognized key: "line"',
  ]);
});

void test("a level listed in two entries is reported", () => {
  const model = variant((edited) => edited.levels?.push({ level: "sidecar", groups: [] }), false);
  assert.deepEqual(checkJson(model), ['level "sidecar" has more than one entry']);
});

/** A passing map of unconnected services, with the given counts, in groups small enough to draw. */
function wideModel(boxCount: number, connectionCount: number, pointerCount: number): LooseModel {
  const ids = Array.from({ length: boxCount }, (_unused, position) => `service-${position}`);
  const boxes = ids.map((id) => box(id, "outside-service", null));
  // Every connection joins the first two boxes, so none adds a stand-in to a group.
  const connections = Array.from({ length: connectionCount }, (_unused, position) => ({
    ...connection(`link-${position}`, "service-0", "service-1", "http"),
  }));
  const spare = pointerCount - boxCount - connectionCount;
  if (boxes[0] !== undefined) boxes[0].pointers = Array.from({ length: spare + 1 }, () => serverPointer);
  const groups = Array.from({ length: Math.ceil(boxCount / 12) }, (_unused, position) => ({
    name: `Group ${position}`,
    boxes: ids.slice(position * 12, position * 12 + 12),
  }));
  return { boxes, connections, levels: [{ level: null, groups }] };
}

void test("a map at the limits passes, and one box, connection or pointer more is refused unread", () => {
  assert.deepEqual(checkJson(wideModel(MAX_BOXES, MAX_CONNECTIONS, MAX_POINTERS)), []);
  for (const [model, problems] of [
    [wideModel(MAX_BOXES + 1, 0, MAX_BOXES + 1), ["the model has 201 boxes, over 200", "the model has 201 boxes listed in groups, over 200"]],
    [wideModel(2, MAX_CONNECTIONS + 1, MAX_CONNECTIONS + 3), ["the model has 401 connections, over 400"]],
    [wideModel(2, 0, MAX_POINTERS + 1), ["the model has 1001 pointers, over 1000"]],
  ] as const) {
    const asked: string[] = [];
    assert.deepEqual(checkArchitectureModel(model, (path) => void asked.push(path)), problems);
    assert.deepEqual(architecturePointerPaths(model), []);
    assert.deepEqual(asked, []);
  }
});

void test("the other lists in a map are limited too", () => {
  const many = <Item,>(count: number, item: Item) => Array.from({ length: count }, () => item);
  const group = { name: "All", boxes: [] };
  for (const [change, problem] of [
    [{ levels: many(MAX_BOXES + 2, null) }, "the model has 202 level entries, over 201"],
    [{ levels: [{ level: null, groups: many(MAX_BOXES + 1, group) }] }, "the model has 201 groups, over 200"],
    [{ levels: [{ level: null, groups: [{ name: "All", boxes: many(MAX_BOXES + 1, "cairn") }] }] }, "the model has 201 boxes listed in groups, over 200"],
    [{ boxes: [{ libraries: many(MAX_BOXES + 1, "zod") }] }, "the model has 201 library names, over 200"],
  ] as const) assert.deepEqual(checkJson({ boxes: [], connections: [], ...change }), [problem]);
});

void test("the listed pointer paths include the connections' own", () => {
  const model = variant((edited) => (connectionIn(edited, "web-server-to-registry").pointers = [{ path: "only/link.ts", symbol: "start(" }]));
  assert.ok(architecturePointerPaths(model).includes("only/link.ts"));
});

void test("the map's path and read limits are the ones written here", () => {
  assert.equal(REPOSITORY_MAP_FILE, ".cairn/architecture.json");
  assert.deepEqual(MAP_FILE_LIMITS, { mapBytes: 262_144, pointerFiles: 200, fileBytes: 512_000, totalBytes: 8_388_608 });
});
