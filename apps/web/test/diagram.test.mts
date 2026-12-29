import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ElkBundled, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import type { DiagramView, diagramKeyHandler, KeyTarget, LayoutState } from "../src/shared/diagram/DiagramView.tsx";
import type { fromElkResult, toElkGraph } from "../src/shared/diagram/elk-graph.ts";
import type { createLayoutClient, StartEngine } from "../src/shared/diagram/layout-client.ts";
import type { columnsPreset, DiagramPreset, layeredPreset } from "../src/shared/diagram/model.ts";
import { columnsHold } from "./support/diagram-columns.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type Loaded = [
  { DiagramView: typeof DiagramView; diagramKeyHandler: typeof diagramKeyHandler },
  { toElkGraph: typeof toElkGraph; fromElkResult: typeof fromElkResult },
  { createLayoutClient: typeof createLayoutClient },
  { columnsPreset: typeof columnsPreset; layeredPreset: typeof layeredPreset },
];
let canvas: Loaded[0];
let graph: Loaded[1];
let client: Loaded[2];
let model: Loaded[3];
before(async () => {
  [canvas, graph, client, model] = await loadWebSsrModules([
    "/src/shared/diagram/DiagramView.tsx", "/src/shared/diagram/elk-graph.ts",
    "/src/shared/diagram/layout-client.ts", "/src/shared/diagram/model.ts",
  ]) as Loaded;
});

const node = (id: string, column: number | undefined) => ({ id, label: `Task ${id}`, ariaLabel: `Task ${id}`, ...(column === undefined ? {} : { column }) });
const nodes = [node("a", 0), node("b", 1), node("c", 1)];
const edges = [{ id: "a-b", source: "a", target: "b", critical: true }, { id: "a-c", source: "a", target: "c" }];

type Request = { graph: ElkNode; resolve: (result: ElkNode) => void; reject: (error: unknown) => void };
function fakeEngines() {
  const started: { requests: Request[]; crash: (reason: string) => void; terminated: boolean }[] = [];
  const start: StartEngine = (onCrash) => {
    const engine = { requests: [] as Request[], crash: onCrash, terminated: false };
    started.push(engine);
    return {
      layout: (request) => new Promise((resolve, reject) => { engine.requests.push({ graph: request, resolve, reject }); }),
      terminateWorker: () => { engine.terminated = true; },
    };
  };
  return { started, layouts: client.createLayoutClient(start) };
}
const placed = (request: Request): ElkNode => ({ ...request.graph, children: (request.graph.children ?? []).map((child, index) => ({ ...child, x: index * 300, y: 0 })) });

void test("the columns preset asks ELK for a partition per column", () => {
  const request = graph.toElkGraph(nodes, edges, model.columnsPreset);
  assert.ok(request.ok);
  assert.deepEqual(
    [request.graph.layoutOptions?.["elk.algorithm"], request.graph.layoutOptions?.["elk.direction"], request.graph.layoutOptions?.["elk.partitioning.activate"], request.graph.layoutOptions?.["elk.separateConnectedComponents"]],
    ["layered", "RIGHT", "true", "false"],
  );
  assert.deepEqual(request.graph.children?.map((child) => child.layoutOptions?.["elk.partitioning.partition"]), ["0", "1", "1"]);
  assert.deepEqual(request.graph.edges?.map((edge) => [edge.sources, edge.targets]), [[["a"], ["b"]], [["a"], ["c"]]]);
});

void test("CAI-7813: a node with its own height reaches ELK with it, and one without takes the preset's", () => {
  const request = graph.toElkGraph([{ ...node("a", 0), height: 150 }, node("b", 1)], [], model.columnsPreset);
  assert.deepEqual(request.ok ? request.graph.children?.map((child) => child.height) : request.reason, [150, 64]);
});

void test("every declared edge reaches ELK, same-column ones included, with partitioning on and off", () => {
  const unpartitioned = { ...model.columnsPreset, needsColumns: false, elkOptions: { ...model.columnsPreset.elkOptions, "elk.partitioning.activate": "false" } };
  for (const preset of [model.columnsPreset, unpartitioned]) {
    const request = graph.toElkGraph(nodes, [...edges, { id: "b-c", source: "b", target: "c" }], preset);
    assert.ok(request.ok);
    assert.deepEqual(request.graph.edges?.map((edge) => edge.id), ["a-b", "a-c", "b-c"]);
  }
});

void test("a node without a column fails layout, names the node and starts no worker", async () => {
  const { started, layouts } = fakeEngines();
  assert.deepEqual(await layouts.layout([node("a", 0), node("loose", undefined)], [], model.columnsPreset), { status: "failed", reason: "Node loose has no column" });
  assert.equal(started.length, 0);
});

void test("real ELK keeps disconnected nodes in their columns, and does not with partitioning off", async () => {
  const sample = [node("a", 0), node("d", 0), node("b", 1), node("f", 1), node("c", 2), node("e", 2)];
  const chain = [{ id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" }];
  async function holdsUnder(preset: DiagramPreset): Promise<boolean> {
    const request = graph.toElkGraph(sample, chain, preset);
    assert.ok(request.ok);
    return columnsHold(sample, graph.fromElkResult(await new ElkBundled.default().layout(request.graph), request.graph));
  }
  assert.equal(await holdsUnder(model.columnsPreset), true);
  assert.equal(await holdsUnder({ ...model.columnsPreset, elkOptions: { ...model.columnsPreset.elkOptions, "elk.partitioning.activate": "false" } }), false);
});

void test("an older layout that succeeds late settles as superseded", async () => {
  const { started, layouts } = fakeEngines();
  const older = layouts.layout(nodes, edges, model.columnsPreset);
  const newer = layouts.layout(nodes, edges, model.columnsPreset);
  const [first, second] = started[0]?.requests ?? [];
  assert.ok(first !== undefined && second !== undefined);
  second.resolve(placed(second));
  assert.deepEqual(await newer, { status: "ready", positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 600, y: 0 }]]), routes: new Map() });
  first.resolve(placed(first));
  assert.deepEqual(await older, { status: "superseded" });
});

void test("an older layout that fails late settles as superseded and keeps the worker", async () => {
  const { started, layouts } = fakeEngines();
  const older = layouts.layout(nodes, edges, model.columnsPreset);
  const newer = layouts.layout(nodes, edges, model.columnsPreset);
  const [first, second] = started[0]?.requests ?? [];
  assert.ok(first !== undefined && second !== undefined);
  first.reject({ message: "older graph rejected" });
  assert.deepEqual(await older, { status: "superseded" });
  assert.equal(started[0]?.terminated, false);
  second.resolve(placed(second));
  assert.equal((await newer).status, "ready");
});

void test("a worker crash fails the layout, and the retry starts a fresh worker", async () => {
  const { started, layouts } = fakeEngines();
  const crashed = layouts.layout(nodes, edges, model.columnsPreset);
  started[0]?.crash("Layout worker failed");
  assert.deepEqual(await crashed, { status: "failed", reason: "Layout worker failed" });
  assert.equal(started[0]?.terminated, true);
  const retry = layouts.layout(nodes, edges, model.columnsPreset);
  assert.equal(started.length, 2);
  const request = started[1]?.requests[0];
  assert.ok(request !== undefined);
  request.resolve(placed(request));
  assert.equal((await retry).status, "ready");
});

void test("dispose settles a pending layout as superseded and ends its worker", async () => {
  const { started, layouts } = fakeEngines();
  const pending = layouts.layout(nodes, edges, model.columnsPreset);
  layouts.dispose();
  assert.deepEqual(await pending, { status: "superseded" });
  assert.equal(started[0]?.terminated, true);
  void layouts.layout(nodes, edges, model.columnsPreset);
  assert.equal(started.length, 2);
});

// The props stand for a newer graph still waiting for ELK; a placed view draws the graph in its state.
const view = (state: LayoutState) => renderToStaticMarkup(createElement(canvas.DiagramView, {
  nodes: [node("x", 0)], edges: [], preset: { ...model.columnsPreset, nodeWidth: 440 }, label: "Keel map", onOpen: () => undefined, state, onRetry: () => undefined,
}));

void test("pending and failed states show short status lines with the reason in a title", () => {
  assert.match(view({ status: "pending" }), />Laying out</);
  const failed = view({ status: "failed", reason: "Node loose has no column" });
  assert.match(failed, /<span title="Node loose has no column">Layout failed<\/span>/);
  assert.match(failed, />Try again<\/button>/);
});

void test("a placed diagram keeps the attribution, links the notices, and draws its own labelled nodes and unfocusable edges", () => {
  const chipped = [{ ...nodes[0]!, chips: [{ text: "Stalled", tone: "warning" as const, title: "Waits on 1.1" }] }, ...nodes.slice(1)];
  const markup = view({ status: "ready", nodes: chipped, edges, preset: model.columnsPreset, positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 300, y: 100 }]]) });
  assert.match(markup, /class="react-flow__panel react-flow__attribution[^"]*"[^>]*><a href="https:\/\/reactflow\.dev\/attribution"/);
  assert.match(markup, /<a href="\/third-party-notices\.html"[^>]*>Notices<\/a>/);
  const labelled = [...markup.matchAll(/<div[^>]*class="react-flow__node [^"]*"[^>]*>/g)].map(([element]) => element);
  assert.deepEqual(labelled.map((element) => /aria-label="([^"]*)"/.exec(element)?.[1]), ["Task a", "Task b", "Task c"]);
  assert.ok(labelled.every((element) => element.includes('tabindex="0"') && /data-id="[abc]"/.test(element) && element.includes('data-touch-exempt="diagram-node"') && element.includes("width:220px")));
  const drawn = [...markup.matchAll(/<g[^>]*class="react-flow__edge [^"]*"[^>]*>/g)].map(([element]) => element);
  assert.equal(drawn.length, 2);
  assert.ok(drawn.every((element) => !element.includes("tabindex")));
  assert.equal(drawn.filter((element) => element.includes("diagram-edge-critical")).length, 1);
  assert.match(markup, /<span class="diagram-chip" data-tone="warning" title="Waits on 1\.1">Stalled<\/span>/u);
});

void test("a card with a description draws it under the title, and a card without one draws none", () => {
  const described = [{ ...nodes[0]!, description: "Takes the work in." }, ...nodes.slice(1)];
  const markup = view({ status: "ready", nodes: described, edges, preset: model.columnsPreset, positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 300, y: 100 }]]) });
  assert.match(markup, /<div class="diagram-card-title">Task a<\/div><p class="diagram-card-description">Takes the work in\.<\/p>/u);
  assert.equal(markup.match(/diagram-card-description/gu)?.length, 1);
});

void test("a card with an action draws its button on the title row only when the diagram handles actions", () => {
  const acting = [{ ...nodes[0]!, action: { text: "Parts", label: "View Task a parts" } }, ...nodes.slice(1)];
  const state: LayoutState = { status: "ready", nodes: acting, edges, preset: model.columnsPreset, positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 300, y: 100 }]]) };
  const handled = renderToStaticMarkup(createElement(canvas.DiagramView, { nodes: acting, edges, preset: model.columnsPreset, label: "Keel map", onOpen: () => {}, onAction: () => {}, state, onRetry: () => {} }));
  assert.match(handled, /<div class="diagram-card-head"><div class="diagram-card-title">Task a<\/div><button type="button"[^>]*aria-label="View Task a parts"[^>]*>Parts<\/button><\/div>/u);
  assert.equal(handled.match(/data-card-action/gu)?.length, 1);
  assert.doesNotMatch(view(state), /data-card-action/u);
});

void test("Enter on a card's action button is left to the button instead of opening the card", () => {
  const opened: string[] = [];
  let prevented = 0;
  const onKey = canvas.diagramKeyHandler((id) => { opened.push(id); }, () => {});
  const button = { closest: () => ({ getAttribute: (name: string) => (name === "data-id" ? "b" : "") }) };
  onKey({ key: "Enter", target: button, preventDefault: () => { prevented += 1; } });
  assert.deepEqual([opened, prevented], [[], 0]);
});

void test("Enter on a focused node opens it and Escape returns focus to the canvas", () => {
  const opened: string[] = [];
  let focusedCanvas = 0;
  let prevented = 0;
  const onKey = canvas.diagramKeyHandler((id) => { opened.push(id); }, () => { focusedCanvas += 1; });
  const focusedNode = { closest: (selector: string) => (selector === ".react-flow__node" ? { getAttribute: (name: string) => (name === "data-id" ? "b" : null) } : null) };
  const press = (key: string, target: KeyTarget) => { onKey({ key, target, preventDefault: () => { prevented += 1; } }); };
  press("Enter", focusedNode);
  press("Enter", { closest: () => null });
  press(" ", focusedNode);
  assert.deepEqual([opened, focusedCanvas], [["b"], 0]);
  press("Escape", focusedNode);
  assert.deepEqual([opened, focusedCanvas, prevented], [["b"], 1, 2]);
});

const bent = { startPoint: { x: 220, y: 20 }, bendPoints: [{ x: 250, y: 20 }, { x: 250, y: 90 }], endPoint: { x: 300, y: 90 } };

void test("a layout carries each edge's route, and an edge whose route is missing or unreadable is left out of a ready layout", async () => {
  const { started, layouts } = fakeEngines();
  const pending = layouts.layout(nodes, [...edges, { id: "b-c", source: "b", target: "c" }, { id: "c-a", source: "c", target: "a" }], model.columnsPreset);
  const request = started[0]?.requests[0];
  assert.ok(request !== undefined);
  const unreadable = { startPoint: { x: Number.NaN, y: 0 }, endPoint: { x: 300, y: 0 } };
  const sections = [[{ id: "s1", ...bent }], [{ id: "s2", ...unreadable }], undefined, [{ id: "s4", ...bent }, { id: "s5", ...bent }]];
  request.resolve({ ...placed(request), edges: (request.graph.edges ?? []).map((edge, index) => ({ ...edge, ...(sections[index] === undefined ? {} : { sections: sections[index] }) })) });
  const outcome = await pending;
  assert.ok(outcome.status === "ready");
  assert.deepEqual([...outcome.routes], [["a-b", [bent.startPoint, ...bent.bendPoints, bent.endPoint]]]);
});

void test("a preset with a second pass lays out again from the first positions, and a dropped request starts none", async () => {
  const { started, layouts } = fakeEngines();
  const twice: DiagramPreset = { ...model.layeredPreset, elkOptions: { "elk.algorithm": "stress" }, secondPass: { "elk.algorithm": "sporeOverlap" } };
  const pending = layouts.layout(nodes, edges, twice);
  const requests = started[0]!.requests;
  requests[0]!.resolve(placed(requests[0]!));
  // The first result is handled in microtasks, so the second request is there by the next turn.
  await setImmediate();
  const second = requests[1]!.graph;
  assert.deepEqual([second.layoutOptions, second.children?.map((child) => [child.x, child.y]), second.edges?.length],
    [{ "elk.algorithm": "sporeOverlap" }, [[0, 0], [300, 0], [600, 0]], edges.length]);
  requests[1]!.resolve({ ...second, children: (second.children ?? []).map((child) => ({ ...child, y: 500 })) });
  const outcome = await pending;
  assert.ok(outcome.status === "ready");
  assert.deepEqual(outcome.positions.get("b"), { x: 300, y: 500 });
  const dropped = layouts.layout(nodes, edges, twice);
  layouts.dispose();
  requests[2]!.resolve(placed(requests[2]!));
  assert.deepEqual(await dropped, { status: "superseded" });
  await setImmediate();
  assert.deepEqual([requests.length, started.length], [3, 1]);
});

void test("an edge with a route is drawn along it, and one without is drawn as a marked direct curve", () => {
  const markup = view({ status: "ready", nodes, edges, preset: model.columnsPreset, positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 300, y: 100 }]]), routes: new Map([["a-b", [bent.startPoint, ...bent.bendPoints, bent.endPoint]]]) });
  const drawn = [...markup.matchAll(/<g[^>]*class="react-flow__edge (?<classes>[^"]*)"[^>]*>(?:<path[^>]*?\sd="(?<path>[^"]*)")/gu)].map((match) => match.groups);
  assert.deepEqual(drawn.map((edge) => edge?.classes?.includes("diagram-edge-direct")).sort(), [false, true]);
  const routed = drawn.find((edge) => !edge?.classes?.includes("diagram-edge-direct"));
  assert.equal(routed?.path, "M220,20 L250,20 L250,90 L300,90");
  assert.match(drawn.find((edge) => edge !== routed)?.path ?? "", /C/u);
});

void test("the notice page carries each bundled license, its source and its notices", async () => {
  const notice = await readFile(new URL("../public/third-party-notices.html", import.meta.url), "utf8");
  const read = async (path: string) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8")) as { version: string; dependencies: Record<string, string>; repository: { url: string } };
  const [web, elk] = [await read("../package.json"), await read("../node_modules/elkjs/package.json")];
  assert.equal(elk.version, web.dependencies.elkjs);
  assert.ok(notice.includes("<p>The web app's diagrams include the software below.</p>"), "the static page names no product");
  const shipped = await readFile(new URL("../node_modules/elkjs/lib/elk-api.js", import.meta.url), "utf8");
  const headers = [...shipped.matchAll(/\/\*{20,}\n(?<body>[\s\S]*?)\*{20,}\//gu)].map((match) => (match.groups?.body ?? "").split("\n").map((line) => line.replace(/^ \*[ ]?/u, "").trimEnd()));
  assert.ok(headers.length > 0, "elk-api.js carries no license header");
  for (const [copyright = "", ...terms] of headers) {
    assert.ok(notice.includes(copyright) && notice.includes(terms.join("\n").trim()), `notice is missing the shipped header: ${copyright}`);
  }
  for (const field of [
    `elkjs ${elk.version}`,
    "used unchanged under the Eclipse Public License 2.0 (EPL-2.0)",
    `href="${elk.repository.url.replace(/\.git$/u, "")}/tree/${elk.version}"`,
    `@xyflow/react ${web.dependencies["@xyflow/react"] ?? "missing"} and @xyflow/system 1.0.1: Copyright (c) 2019-2025 webkid GmbH`,
    "zustand 5.0.15: Copyright (c) 2019 Paul Henschel",
    "Permission is hereby granted, free of charge",
    "d3-zoom 3.0.0: Copyright 2010-2021 Mike Bostock",
    "Copyright 2001 Robert Penner",
  ]) assert.ok(notice.includes(field), `notice is missing: ${field}`);
});

void test("CAI-6174: a node with a title carries it on its cut label, and a node without one gets no title attribute", () => {
  const titled = [{ ...nodes[0]!, title: "Task a in full" }, ...nodes.slice(1)];
  const markup = view({ status: "ready", nodes: titled, edges, preset: model.columnsPreset, positions: new Map([["a", { x: 0, y: 0 }], ["b", { x: 300, y: 0 }], ["c", { x: 300, y: 100 }]]) });
  assert.match(markup, /<div class="diagram-card-title" title="Task a in full">Task a<\/div>/u);
  assert.match(markup, /<div class="diagram-card-title">Task b<\/div>/u);
});
