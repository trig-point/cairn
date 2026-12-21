import assert from "node:assert/strict";
import test from "node:test";

import type { ArchitectureModel } from "../src/features/architecture/model.ts";
import {
  CONNECTION_KINDS,
  PARENT_KIND_BY_BOX_KIND,
  checkArchitectureModel,
  describeCheckedModel,
} from "../src/features/architecture/model-check.ts";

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
  return { id, kind, name: id, technology: "TypeScript", description: `The ${id}.`, parent, pointers: [serverPointer], ...extra };
}

function connection(id: string, from: string, to: string, kind: string): Record<string, unknown> {
  return { id, from, to, kind, label: `${from} to ${to}`, pointers: [serverPointer] };
}

type LooseModel = { boxes: Record<string, unknown>[]; connections: Record<string, unknown>[] };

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

function variant(edit: (model: LooseModel) => void): LooseModel {
  const copy = structuredClone(BASE);
  edit(copy);
  return copy;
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
];

for (const ruleCase of RULE_CASES) {
  void test(`the check accepts and rejects one model for the rule: ${ruleCase.rule}`, () => {
    assert.deepEqual(checkArchitectureModel(ruleCase.accepted, readFrom(FILES)), []);
    assert.deepEqual(checkArchitectureModel(ruleCase.rejected, readFrom(FILES)), [ruleCase.problem]);
  });
}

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
  const model = BASE as unknown as ArchitectureModel;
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
