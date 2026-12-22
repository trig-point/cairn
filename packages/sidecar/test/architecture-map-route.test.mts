import assert from "node:assert/strict";
import test from "node:test";
import { REPOSITORY_LAYOUT_PATH, REPOSITORY_MAP_PATH, repositoryMapResponseSchema } from "@cairn/contract";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import type { RepositoryLayoutSave, RepositoryMapRead } from "../src/architecture-map-route.ts";
import { closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

const headers = { authorization: `Bearer ${VALID_TOKEN}` };

void test("the map route answers only an operator's GET for one recorded repository", async context => {
  const asked: string[] = [];
  const answer = (repository: string): Awaited<ReturnType<RepositoryMapRead>> => {
    asked.push(repository);
    if (repository === "owner/unknown") return { kind: "unknown" };
    if (repository === "owner/unread") return { kind: "unreadable" };
    return { kind: "map", response: { model: null, commit: null, refreshing: true, layout: "force" } };
  };
  const readRepositoryMap: RepositoryMapRead = repository => Promise.resolve(answer(repository));
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { readRepositoryMap });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${REPOSITORY_MAP_PATH}`;
  assert.equal((await fetch(`${url}?repo=owner/name`)).status, 403);
  assert.equal((await fetch(`${url}?repo=owner/name`, { method: "POST", headers })).status, 405);
  for (const query of ["", "?repo=name", "?repo=a/b&repo=c/d", "?repo=a/b&other=1", `?repo=${GITHUB_WEB_ORIGIN}/a/b`, "?repo=a/b.git"]) {
    assert.equal((await fetch(`${url}${query}`, { headers })).status, 400, query);
  }
  assert.deepEqual(asked, []);
  for (const [repository, status, error] of [["owner/unknown", 404, "Unknown repository"], ["owner/unread", 503, "Repository record unreadable"]] as const) {
    const answer = await fetch(`${url}?repo=${repository}`, { headers });
    assert.deepEqual([answer.status, await answer.json()], [status, { error }]);
  }
  const ok = await fetch(`${url}?repo=Owner/Name`, { headers });
  assert.deepEqual([ok.status, ok.headers.get("cache-control")], [200, "no-store"]);
  assert.deepEqual(repositoryMapResponseSchema.parse(await ok.json()), { model: null, commit: null, refreshing: true, layout: "force" });
  assert.equal(asked.at(-1), "owner/name");
});

void test("the layout route saves only an operator's same-origin POST of one repository and layout", async context => {
  const saved: string[] = [];
  const saveRepositoryLayout: RepositoryLayoutSave = (repository, layout) => {
    saved.push(`${repository} ${layout}`);
    return Promise.resolve(repository === "owner/unknown" ? "unknown" : repository === "owner/full" ? "unwritten" : "saved");
  };
  const config = sidecarConfig({ authToken: VALID_TOKEN });
  const handle = await startHandshakeTestSidecar(config, { saveRepositoryLayout });
  context.after(() => closeTestSidecar(handle));
  const origin = config.allowedOrigins[0]!;
  const send = async (body: unknown, sent: Record<string, string> = { ...headers, origin }, method = "POST") => (await fetch(
    `http://${handle.address.host}:${handle.address.port}${REPOSITORY_LAYOUT_PATH}`,
    { method, headers: { "content-type": "application/json", ...sent }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) },
  )).status;
  const setting = { repository: "owner/name", layout: "force" };
  assert.equal(await send(setting, { origin }), 403);
  assert.equal(await send(setting, headers), 403);
  assert.equal(await send(setting, { ...headers, origin: "null" }), 403);
  assert.equal(await send(setting, { ...headers, origin: origin.replace("//", "//foreign.") }), 403);
  assert.equal(await send(undefined, { ...headers, origin }, "GET"), 405);
  for (const body of [{ ...setting, layout: "radial" }, { ...setting, repository: "Owner/Name" }, { ...setting, other: 1 }, { layout: "force" }]) {
    assert.equal(await send(body), 400, JSON.stringify(body));
  }
  assert.deepEqual(saved, []);
  assert.deepEqual([await send(setting), await send({ ...setting, repository: "owner/unknown" }), await send({ ...setting, repository: "owner/full" })], [200, 404, 503]);
  assert.deepEqual(saved, ["owner/name force", "owner/unknown force", "owner/full force"]);
});
