import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { REPOSITORY_LIST_PATH, repositoryListResponseSchema } from "@cairn/contract";
import type { RepositoryRecordRead } from "../src/architecture-repositories.ts";
import { RepositoryMaps } from "../src/architecture-maps.ts";
import { ArchitectureStore } from "../src/architecture-store.ts";
import { closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

const headers = { authorization: `Bearer ${VALID_TOKEN}` };

async function serving(context: TestContext, readRepositories: RepositoryRecordRead): Promise<string> {
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { readRepositories });
  context.after(() => closeTestSidecar(handle));
  return `http://${handle.address.host}:${handle.address.port}${REPOSITORY_LIST_PATH}`;
}

async function recordAt(context: TestContext, text?: string): Promise<ArchitectureStore> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-repository-list-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "architecture.json");
  if (text !== undefined) await writeFile(path, text);
  return new ArchitectureStore(path, () => {});
}

void test("the repository list answers only an operator's GET, Cairn first and then by name", async context => {
  const record = await recordAt(context);
  for (const repository of ["zed/last", "Alpha/First", "trig-point/cairn"]) record.record(repository, "2026-12-01T00:00:00+00:00");
  const url = await serving(context, () => new RepositoryMaps({ store: record, diagnostics: () => {} }).list());
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers })).status, 405);
  const ok = await fetch(`${url}?fresh`, { headers });
  assert.deepEqual([ok.status, ok.headers.get("cache-control")], [200, "no-store"]);
  const { repositories, refreshing } = repositoryListResponseSchema.parse(await ok.json());
  assert.equal(refreshing, false);
  assert.deepEqual(repositories.map(row => row.repository), ["trig-point/cairn", "alpha/first", "zed/last"]);
  assert.deepEqual(repositories.slice(0, 2), [
    { repository: "trig-point/cairn", onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: null, lastSeenAt: "2026-12-01T00:00:00.000Z" },
    { repository: "alpha/first", onboarding: { state: "unread" }, map: { state: "unread" }, lastReadAt: null, lastSeenAt: "2026-12-01T00:00:00.000Z" },
  ]);
});

void test("the repository list puts Cairn's next address first", async context => {
  const record = await recordAt(context);
  for (const repository of ["alpha/first", "tidewaiter/harborwall"]) record.record(repository, "2026-12-01T00:00:00+00:00");
  const url = await serving(context, () => new RepositoryMaps({ store: record, diagnostics: () => {} }).list());
  const { repositories } = repositoryListResponseSchema.parse(await (await fetch(url, { headers })).json());
  assert.deepEqual(repositories.map(row => row.repository), ["tidewaiter/harborwall", "alpha/first"]);
});

void test("a corrupt or absent repository record answers with its named error", async context => {
  const corrupt = await recordAt(context, "{");
  for (const [read, error] of [
    [() => new RepositoryMaps({ store: corrupt, diagnostics: () => {} }).list(), "Repository record unreadable"],
    [() => Promise.resolve({ kind: "unavailable" as const }), "Repository record unavailable"],
  ] as const) {
    const answer = await fetch(await serving(context, read), { headers });
    assert.deepEqual([answer.status, await answer.json()], [503, { error }]);
  }
});
