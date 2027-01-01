import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { checkArchitectureModel, drawLevel, type ArchitectureModel, type GroupedArchitectureModel } from "@cairn/contract/architecture";
import { crumbSearch, layoutLevel, openParts, searchOf, sectionGaps, selectBox, trail, viewOf } from "../src/features/architecture/levels.ts";
import { MAP_REWRITE_COMMAND, mapFormProblem, writtenMap } from "./support/architecture-map-form.mts";

const pointers = [{ path: "packages/sidecar/src/server.ts", symbol: "export async function handleUpgrade(" }];
const box = (id: string, kind: ArchitectureModel["boxes"][number]["kind"], parent: string | null) => ({ id, kind, name: id, technology: "TypeScript", description: id, parent, pointers });
const link = (id: string, from: string, to: string) => ({ id, from, to, kind: "http" as const, label: id, pointers });

const MODEL: ArchitectureModel = {
  boxes: [
    box("operator", "person", null), box("cairn", "system", null), box("github", "outside-service", null),
    box("web", "program", "cairn"), box("sidecar", "program", "cairn"), box("connector", "program", "cairn"),
    box("sidecar-server", "part", "sidecar"), box("sidecar-feed", "part", "sidecar"),
  ],
  connections: [
    link("operator-web", "operator", "web"),
    link("web-server", "web", "sidecar-server"),
    link("feed-web", "sidecar-feed", "web"),
    link("server-feed", "sidecar-server", "sidecar-feed"),
    link("connector-feed", "connector", "sidecar-feed"),
    link("feed-github", "sidecar-feed", "github"),
  ],
};

const levelOf = (id: string | null) => (id === null ? null : MODEL.boxes.find((entry) => entry.id === id) ?? assert.fail(`no ${id}`));
const drawn = (id: string | null) => {
  const level = drawLevel(MODEL, levelOf(id));
  return { boxes: level.boxes.map((entry) => entry.id), pairs: level.lines.map((line) => `${line.source}>${line.target}`) };
};

void test("a part's connection is drawn at its program on the programs level, and the parts level shows the outside boxes it reaches", () => {
  assert.deepEqual(drawn("cairn").pairs, ["operator>web", "web>sidecar", "connector>sidecar", "sidecar>github"]);
  assert.deepEqual(drawn("sidecar"), {
    boxes: ["github", "web", "connector", "sidecar-server", "sidecar-feed"],
    pairs: ["web>sidecar-server", "sidecar-feed>web", "sidecar-server>sidecar-feed", "connector>sidecar-feed", "sidecar-feed>github"],
  });
});

void test("a connection whose ends land on one box is not drawn", () => {
  assert.ok(!drawn("cairn").pairs.some((pair) => pair === "sidecar>sidecar"));
  assert.deepEqual(drawn(null), { boxes: ["operator", "cairn", "github"], pairs: ["operator>cairn", "cairn>github"] });
});

void test("connections on the same pair of boxes, either way round, are drawn as one line", () => {
  const lines = drawLevel(MODEL, levelOf("cairn")).lines;
  assert.deepEqual(lines.filter((line) => [line.source, line.target].sort().join(" ") === "sidecar web").map((line) => line.id), ["web-server"]);
});

void test("a connection between two outside boxes is not drawn on the sidecar level", () => {
  const withOutsideLine = { ...MODEL, connections: [...MODEL.connections, link("web-connector", "web", "connector")] };
  const pairs = drawLevel(withOutsideLine, levelOf("sidecar")).lines.map((line) => `${line.source}>${line.target}`);
  assert.deepEqual(pairs, drawn("sidecar").pairs);
});

void test("the open level's own box never stands in for a connection end", () => {
  const toOpenBox = { ...MODEL, connections: [link("feed-sidecar", "sidecar-feed", "sidecar")] };
  const level = drawLevel(toOpenBox, levelOf("sidecar"));
  assert.deepEqual({ boxes: level.boxes.map((entry) => entry.id), lines: level.lines }, { boxes: ["sidecar-server", "sidecar-feed"], lines: [] });
});

void test("an unknown level or a box not drawn on the level falls back to the system level with nothing selected", () => {
  const system = { level: null, selected: null };
  assert.deepEqual(viewOf(MODEL, { level: "gone" }), system);
  assert.deepEqual(viewOf(MODEL, { level: "web" }), system);
  assert.deepEqual(viewOf(MODEL, { level: "sidecar", box: "gone" }), system);
  assert.deepEqual(viewOf(MODEL, { level: "cairn", box: "sidecar-feed" }), system);
  const parts = viewOf(MODEL, { level: "sidecar", box: "sidecar-feed" });
  assert.deepEqual([parts.level?.id, parts.selected?.id], ["sidecar", "sidecar-feed"]);
});

void test("choosing a box with parts selects it on the current level, and only opening its parts changes level", () => {
  const programs = openParts(MODEL, { level: null, selected: null }, "cairn");
  assert.deepEqual(searchOf(programs), { level: "cairn" });
  const chosen = selectBox(MODEL, programs, "sidecar");
  assert.deepEqual(searchOf(chosen), { level: "cairn", box: "sidecar" });
  assert.deepEqual(searchOf(openParts(MODEL, chosen, "sidecar")), { level: "sidecar" });
  assert.deepEqual(searchOf(openParts(MODEL, programs, "web")), { level: "cairn" });
});

void test("each coarser crumb returns to its level with the box on the path to the current level selected", () => {
  const crumbs = trail(MODEL, levelOf("sidecar"));
  assert.deepEqual([crumbSearch(crumbs, -1), crumbSearch(crumbs, 0)], [{ box: "cairn" }, { level: "cairn", box: "sidecar" }]);
});

const programs = Array.from({ length: 14 }, (_unused, index) => `p${String(index + 1)}`);
const GROUPED: GroupedArchitectureModel = {
  boxes: [
    box("cairn", "system", null), box("gh", "outside-service", null), ...programs.map((id) => box(id, "program", "cairn")),
  ].map((entry) => ({ ...entry, details: entry.id })),
  connections: [link("c1", "p1", "p8"), link("c2", "p7", "gh"), link("c3", "p9", "gh"), link("c4", "p2", "p3"), link("c5", "p8", "gh")],
  levels: [{ level: "cairn", groups: [{ name: "First", boxes: programs.slice(0, 7) }, { name: "Second", boxes: programs.slice(7) }] }],
};
const cairn = GROUPED.boxes.find((entry) => entry.id === "cairn") ?? assert.fail("no cairn");
const sectionsOf = (model: GroupedArchitectureModel) => {
  const layout = layoutLevel(model, cairn);
  assert.equal(layout.kind, "sections");
  return layout.kind === "sections" ? layout.sections.map((section) => ({
    name: section.name,
    own: section.own.map((entry) => entry.id),
    standIns: section.standIns.map((entry) => entry.id),
    pairs: section.lines.map((line) => `${line.source}>${line.target}`),
  })) : [];
};

void test("a level that draws more than 12 boxes becomes one section per group, each with its own boxes, the outside boxes its lines reach as stand-ins, and only the lines that touch its own boxes", () => {
  assert.deepEqual(sectionsOf(GROUPED), [
    { name: "First", own: programs.slice(0, 7), standIns: ["gh", "p8"], pairs: ["p1>p8", "p7>gh", "p2>p3"] },
    { name: "Second", own: programs.slice(7), standIns: ["gh", "p1"], pairs: ["p1>p8", "p9>gh", "p8>gh"] },
  ]);
});

void test("a level that draws 12 boxes or fewer stays one screen, and so does a bigger level with no groups listed", () => {
  const twelve = { ...GROUPED, boxes: GROUPED.boxes.filter((entry) => !["p12", "p13", "p14"].includes(entry.id)) };
  assert.equal(drawLevel(twelve, cairn).boxes.length, 12);
  assert.equal(layoutLevel(twelve, cairn).kind, "screen");
  assert.equal(layoutLevel({ ...GROUPED, levels: [] }, cairn).kind, "screen");
  assert.equal(layoutLevel(GROUPED, null).kind, "screen");
});

const cards = (tops: readonly number[]) => tops.map((top) => ({ top, bottom: top + 10 }));

void test("each section is spaced just far enough from the ones above that no stretch as tall as the view touches more than 12 cards", () => {
  const twelve = { height: 120, spans: cards([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]) };
  assert.deepEqual(sectionGaps([twelve, { height: 10, spans: cards([0]) }], 200), [0, 90]);
  assert.deepEqual(sectionGaps([{ height: 60, spans: cards([0, 10, 20, 30, 40, 50]) }, { height: 60, spans: cards([0, 10, 20, 30, 40, 50]) }], 200), [0, 0]);
  const [, second, third] = sectionGaps([twelve, twelve, { height: 10, spans: cards([0]) }], 200);
  assert.deepEqual([second, third], [90, 90]);
});

void test("the repository's architecture map passes the check: every text fits its limit and every code pointer resolves", () => {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
  };
  const model: unknown = JSON.parse(read("apps/web/src/features/architecture/cairn-architecture.json")!);
  assert.deepEqual(checkArchitectureModel(model, read), []);
  assert.equal(mapFormProblem(read("apps/web/src/features/architecture/cairn-architecture.json")!), undefined);
  const architecture = model as GroupedArchitectureModel;
  assert.deepEqual([
    architecture.boxes.find((entry) => entry.id === "operator")?.details?.includes("Harborwall's setup offers this computer first"),
    architecture.connections.find((entry) => entry.id === "operator-runs-cli")?.label,
  ], [true, "Chooses where to use Harborwall and runs cairn commands"]);
});

void test("Cairn's map in any other form is refused, with the command that rewrites it", () => {
  const model = { boxes: [{ id: "one", pointers: [] }] };
  for (const other of [JSON.stringify(model), JSON.stringify(model, null, 4), JSON.stringify(model, null, 2)]) {
    assert.ok(mapFormProblem(other)?.endsWith(`rewrite it with: ${MAP_REWRITE_COMMAND}`), other);
  }
  assert.equal(mapFormProblem(writtenMap(model)), undefined);
});

void test("Cairn's map with Windows line ends is in the accepted form", () => {
  assert.equal(mapFormProblem(writtenMap({ boxes: [] }).replaceAll("\n", "\r\n")), undefined);
});
