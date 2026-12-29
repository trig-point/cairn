import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LANE_TEMPLATES_PATH, laneTemplatesResponseSchema, parseLaneTemplatesText, toSavedLaneTemplates } from "@cairn/contract";
import { ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

void test("lane templates HTTP route enforces operator auth, refuses other methods, handles missing file as empty, serves valid templates, and rejects malformed files", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-templates-http-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const templatesPath = join(dir, "lane-templates.json");
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { laneTemplatesPath: templatesPath });
  context.after(() => closeTestSidecar(handle));

  const url = `http://${handle.address.host}:${handle.address.port}${LANE_TEMPLATES_PATH}`;
  const headers = { authorization: `Bearer ${VALID_TOKEN}` };

  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { method: "PUT", headers })).status, 405);

  const missing = await fetch(url, { headers });
  assert.equal(missing.status, 200);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal(missing.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(laneTemplatesResponseSchema.parse(await missing.json()), { templates: [] });

  await writeFile(templatesPath, JSON.stringify({
    "box-a": { machine: "machine-a", kind: "claude", folder: "projects", model: "opus", effort: "medium" },
    "dev-agy": { machine: "machine-b", kind: "agy", folder: "C:\\work", effort: "high" },
  }), "utf8");
  const populated = await fetch(url, { headers });
  assert.equal(populated.status, 200);
  assert.deepEqual(laneTemplatesResponseSchema.parse(await populated.json()), {
    templates: [
      { id: "box-a", machine: "machine-a", kind: "claude", folder: "projects", model: "opus", effort: "medium" },
      { id: "dev-agy", machine: "machine-b", kind: "gemini", folder: "C:\\work", effort: "high" },
    ],
  });

  await writeFile(templatesPath, "{broken", "utf8");
  const malformed = await fetch(url, { headers });
  assert.equal(malformed.status, 503);
  assert.equal((await malformed.text()).includes(templatesPath), false);

  await writeFile(templatesPath, JSON.stringify({ bad: { machine: "machine-a", bypass: false } }), "utf8");
  assert.equal((await fetch(url, { headers })).status, 503);

  await writeFile(templatesPath, "{}", "utf8");
  const empty = await fetch(url, { headers });
  assert.equal(empty.status, 200);
  assert.deepEqual(laneTemplatesResponseSchema.parse(await empty.json()), { templates: [] });
});

void test("a saved orchestrator choice is read back, a template without it is a lane, and another value is an error", () => {
  const read = (entry: object) => toSavedLaneTemplates(parseLaneTemplatesText(JSON.stringify({ boss: entry }), "templates.json"))[0];
  assert.equal(read({ kind: "claude", orchestrator: true })?.orchestrator, true);
  assert.equal(read({ kind: "claude" })?.orchestrator, undefined);
  assert.throws(() => read({ orchestrator: false }), /field "orchestrator" must be true when present/u);
});

void test("saving a lane template adds it beside the others, refuses a foreign origin or invalid template, and never overwrites a malformed file", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-templates-save-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const templatesPath = join(dir, "lane-templates.json");
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { laneTemplatesPath: templatesPath });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${LANE_TEMPLATES_PATH}`;
  const save = (body: unknown, origin = ALLOWED_ORIGIN) => fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}`, origin, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  await writeFile(templatesPath, JSON.stringify({ "box-b-dev": { machine: "box-b", kind: "codex", folder: "D:\\work" } }), "utf8");
  assert.equal((await save({ id: "m5-dev", kind: "claude", folder: "/dev" }, UNTRUSTED_ORIGIN)).status, 403);
  assert.equal((await save({ id: "m5-dev", kind: "claude", folder: "/dev", bypass: false })).status, 400);
  assert.equal((await save({ id: "two words", kind: "claude", folder: "/dev" })).status, 400);

  const saved = await save({ id: "m5-dev", machine: "box-a", kind: "claude", folder: "/work/dev", effort: "medium" });
  assert.equal(saved.status, 200);
  const expected = [
    { id: "box-b-dev", machine: "box-b", kind: "codex", folder: "D:\\work" },
    { id: "m5-dev", machine: "box-a", kind: "claude", folder: "/work/dev", effort: "medium" },
  ];
  assert.deepEqual(laneTemplatesResponseSchema.parse(await saved.json()).templates, expected);
  const listed = await fetch(url, { headers: { authorization: `Bearer ${VALID_TOKEN}` } });
  assert.deepEqual(laneTemplatesResponseSchema.parse(await listed.json()).templates, expected);

  const risky = await save({ id: "risky", kind: "codex", folder: "/dev", bypass: true });
  assert.equal(risky.status, 200);
  assert.deepEqual(laneTemplatesResponseSchema.parse(await risky.json()).templates.at(-1), { id: "risky", kind: "codex", folder: "/dev", bypass: true });
  assert.deepEqual((JSON.parse(await readFile(templatesPath, "utf8")) as Record<string, unknown>)["risky"], { kind: "codex", folder: "/dev", bypass: true });

  await writeFile(templatesPath, "{broken", "utf8");
  assert.equal((await save({ id: "m5-dev", kind: "claude", folder: "/dev" })).status, 503);
  assert.equal(await readFile(templatesPath, "utf8"), "{broken");
});

void test("renaming and deleting a saved lane template changes what the next read returns, and refuses a name in use", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-templates-edit-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const templatesPath = join(dir, "lane-templates.json");
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { laneTemplatesPath: templatesPath });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${LANE_TEMPLATES_PATH}`;
  const send = (method: string, body: unknown, origin = ALLOWED_ORIGIN) => fetch(url, {
    method, headers: { authorization: `Bearer ${VALID_TOKEN}`, origin, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const listed = async () => laneTemplatesResponseSchema.parse(
    await (await fetch(url, { headers: { authorization: `Bearer ${VALID_TOKEN}` } })).json(),
  ).templates.map((template) => template.id);
  // A file as it is stored today, read and rewritten without losing a field.
  const stored = {
    misc: { machine: "box-a", kind: "claude", folder: "/work/dev", model: "opus", effort: "medium", bypass: true },
    other: { kind: "codex", folder: "/dev" },
  };
  await writeFile(templatesPath, JSON.stringify(stored), "utf8");

  assert.equal((await send("PATCH", { id: "misc", to: "chores" }, UNTRUSTED_ORIGIN)).status, 403);
  assert.equal((await send("DELETE", { id: "misc" }, UNTRUSTED_ORIGIN)).status, 403);
  assert.equal((await send("PATCH", { id: "misc", to: "other" })).status, 409);
  assert.equal((await send("PATCH", { id: "misc", to: "two words" })).status, 400);
  assert.equal((await send("PATCH", { id: "gone", to: "chores" })).status, 404);
  assert.deepEqual(await listed(), ["misc", "other"]);

  assert.equal((await send("PATCH", { id: "misc", to: "chores" })).status, 200);
  assert.deepEqual(await listed(), ["chores", "other"]);
  assert.deepEqual(JSON.parse(await readFile(templatesPath, "utf8")), { chores: stored.misc, other: stored.other });

  assert.equal((await send("DELETE", { id: "chores" })).status, 200);
  assert.deepEqual(await listed(), ["other"]);
  // A tab still showing the deleted setup deletes it again, or renames it.
  assert.equal((await send("DELETE", { id: "chores" })).status, 200);
  assert.equal((await send("PATCH", { id: "chores", to: "misc" })).status, 404);
  assert.deepEqual(await listed(), ["other"]);
});
