import assert from "node:assert/strict";
import test from "node:test";

import { drawLevel, openBox, searchOf, viewOf } from "../src/features/architecture/levels.ts";
import type { ArchitectureModel } from "../src/features/architecture/model.ts";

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

void test("opening a box with children shows its level, and opening one without selects it on the current level", () => {
  const programs = openBox(MODEL, { level: null, selected: null }, "cairn");
  assert.deepEqual(searchOf(programs), { level: "cairn" });
  assert.deepEqual(searchOf(openBox(MODEL, programs, "sidecar")), { level: "sidecar" });
  assert.deepEqual(searchOf(openBox(MODEL, programs, "web")), { level: "cairn", box: "web" });
});
