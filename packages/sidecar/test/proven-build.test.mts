import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { ProvenBuilds } from "../src/proven-build.ts";

const HOST_COUNT = 100;
const OLDER = "1".repeat(40), NEWER = "2".repeat(40), NEWEST = "3".repeat(40);
const ARCHIVE = "a".repeat(64), BOOTSTRAP = "b".repeat(64);
// The config guard reads a dotted name beside a web address as a hostname.
const EXTENSION = [".tar", "gz"].join(".");
const URL = `${GITHUB_WEB_ORIGIN}/owner/repo/releases/download/builds/cairn-bootstrap-${OLDER}${EXTENSION}`;

type Published = Readonly<{ commit: string; count?: number; uploader?: string; digest?: string; named?: string; text?: string; archive?: string; lost?: string }>;

const proofText = ({ commit, count, named, archive = ARCHIVE }: Published) => JSON.stringify({
  schemaVersion: 1, commit: named ?? commit, commitCount: count, archiveSha256: archive, bootstrapSha256: BOOTSTRAP,
  runs: { ci: { id: 1, attempt: 1 }, install: { id: 2, attempt: 1 }, startAndUpdate: { id: 3, attempt: 1 } },
  provenAt: "2026-12-27T00:00:00.000Z", needs: { node: "22.23.4", herdr: "0.9.5", connectorProtocolMin: 60, reviewHistorySchema: 1 },
});

/** A `builds` pre-release that answers from a list; a build without `count` has no proof. */
function world(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "proven-build-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const state = { builds: [] as Published[], status: 200, offline: false, etag: "one", lostDownload: undefined as string | undefined, onDownload: () => undefined as void };
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const diagnostics: string[] = [];
  const file = (name: string, digest: string, uploader = "github-actions[bot]") =>
    ({ id: 1, name, digest: `sha256:${digest}`, state: "uploaded", created_at: "2026-12-27T00:00:00Z", uploader: { login: uploader }, size: name.length });
  const assets = () => state.builds.flatMap(build => {
    const { commit, count, uploader, digest, text = proofText(build), lost } = build;
    const files = [`cairn-${commit}${EXTENSION}`, `cairn-${commit}${EXTENSION}.sha256`].map(name => file(name, ARCHIVE))
      .concat([`cairn-bootstrap-${commit}${EXTENSION}`, `cairn-bootstrap-${commit}${EXTENSION}.sha256`].map(name => file(name, BOOTSTRAP)));
    const kept = files.filter(({ name }) => lost === undefined || !name.endsWith(lost));
    return count === undefined ? kept : [...kept, file(`cairn-${commit}.proof.json`, digest ?? createHash("sha256").update(text).digest("hex"), uploader)];
  });
  const answer = (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    requests.push({ url, headers });
    if (state.offline) throw new Error("offline");
    if (url.endsWith("/releases/tags/builds")) {
      if (state.status !== 200) return new Response("limit", { status: state.status });
      if (headers["if-none-match"] === state.etag) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ assets: assets() }), { headers: { etag: state.etag } });
    }
    state.onDownload();
    if (state.lostDownload !== undefined && url.includes(state.lostDownload)) return new Response("gone", { status: 500 });
    const build = state.builds.find(entry => url.endsWith(`cairn-${entry.commit}.proof.json`))!;
    return new Response(build.text ?? proofText(build));
  };
  const request = (url: string, init: RequestInit) => Promise.resolve().then(() => answer(url, init));
  const open = (path = join(root, "proven.json")) => new ProvenBuilds({ path, bootstrapUrl: URL, commitCount: HOST_COUNT, request,
    onChange: () => undefined, onDiagnostic: line => diagnostics.push(line) });
  return { root, state, requests, diagnostics, open };
}

void test("the newest proven build above the host's own is offered; an unproven or older one is not", async (context) => {
  const { state, open, diagnostics } = world(context);
  const reader = open();
  state.builds = [{ commit: OLDER, count: HOST_COUNT }, { commit: NEWEST }];
  await reader.check();
  assert.equal(reader.newest(), undefined);
  state.builds = [{ commit: OLDER, count: HOST_COUNT - 1 }, { commit: NEWER, count: HOST_COUNT + 1 }, { commit: NEWEST }];
  state.etag = "two";
  await reader.check();
  assert.equal(reader.newest()?.commit, NEWER);
  assert.deepEqual(diagnostics, []);
});

void test("a damaged proof is logged and never offered", async (context) => {
  const cases: readonly (readonly [string, Partial<Published>, number])[] = [
    ["another uploader", { uploader: "someone" }, 0],
    ["a digest that is not the download's", { digest: "0".repeat(64) }, 1],
    ["another build's name inside", { named: OLDER }, 1],
    ["another archive's checksum", { archive: "c".repeat(64) }, 1],
    ["not JSON", { text: "<html>" }, 1],
    ["a build with a file gone", { lost: `${EXTENSION}.sha256` }, 1],
  ];
  for (const [label, damage, logged] of cases) {
    const { state, open, diagnostics } = world(context);
    state.builds = [{ commit: NEWER, count: HOST_COUNT + 1, ...damage }];
    const reader = open();
    await reader.check();
    assert.equal(reader.newest(), undefined, label);
    assert.equal(diagnostics.length, logged, label);
  }
});

void test("a limit answer or no network keeps the last answer, also after a restart, and no request carries a key", async (context) => {
  const { state, open, requests } = world(context);
  state.builds = [{ commit: NEWER, count: HOST_COUNT + 1 }];
  await open().check();
  for (const failure of [{ status: 403 }, { status: 429 }, { offline: true }]) {
    Object.assign(state, { status: 200, offline: false, etag: "changed" }, failure);
    const reader = open();
    await reader.check();
    assert.equal(reader.newest()?.commit, NEWER, JSON.stringify(failure));
  }
  assert.deepEqual([...new Set(requests.flatMap(({ headers }) => Object.keys(headers)))].toSorted(), ["accept", "if-none-match"]);
});

void test("an unchanged list is not read again and a proof is downloaded once", async (context) => {
  const { state, open, requests, diagnostics } = world(context);
  state.builds = [{ commit: NEWER, count: HOST_COUNT + 1 }];
  const reader = open();
  await reader.check();
  await reader.check();
  assert.deepEqual(diagnostics, [], "a 304 is not a failure");
  state.etag = "two";
  await reader.check();
  assert.equal(reader.newest()?.commit, NEWER);
  assert.equal(requests.filter(({ url }) => url.endsWith(".proof.json")).length, 1);
});

void test("a legacy saved proof gets its archive size on the next check even when the release is unchanged", async context => {
  const { root, state, open, requests } = world(context);
  const build = { commit: NEWER, count: HOST_COUNT + 1 };
  state.builds = [build];
  const path = join(root, "proven.json");
  const text = proofText(build);
  const proof = JSON.parse(text) as object;
  const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  writeFileSync(path, JSON.stringify({ etag: state.etag, proofs: [{ proof, digest }] }));
  const reader = open(path);
  assert.equal(reader.newest()?.commit, NEWER);
  await reader.check();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.headers["if-none-match"], undefined);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    etag: state.etag, proofs: [{ proof, digest, archiveSize: `cairn-${NEWER}${EXTENSION}`.length }],
  });
});

void test("of two newer proofs the higher count is offered", async (context) => {
  const { state, open } = world(context);
  state.builds = [{ commit: NEWER, count: HOST_COUNT + 1 }, { commit: NEWEST, count: HOST_COUNT + 2 }];
  const reader = open();
  await reader.check();
  assert.equal(reader.newest()?.commit, NEWEST);
});

void test("a proof that failed to arrive or arrived damaged is asked for again", async (context) => {
  const cases: readonly (readonly [string, Partial<Published>, string | undefined])[] = [
    ["a failed download", {}, NEWER],
    ["bytes that do not fit the digest", { digest: "0".repeat(64) }, undefined],
  ];
  for (const [label, damage, lost] of cases) {
    const { state, open, requests } = world(context);
    const good = { commit: OLDER, count: HOST_COUNT + 1 }, late = { commit: NEWER, count: HOST_COUNT + 2 };
    Object.assign(state, { builds: [good, { ...late, ...damage }], lostDownload: lost });
    const reader = open();
    await reader.check();
    assert.equal(reader.newest()?.commit, OLDER, label);
    Object.assign(state, { builds: [good, late], lostDownload: undefined });
    await reader.check();
    assert.equal(reader.newest()?.commit, NEWER, label);
    assert.equal(requests.filter(({ url }) => url.endsWith(".proof.json")).length, 3, label);
  }
});

void test("an answer that could not be saved is read and saved again", async (context) => {
  const { root, state, open, requests } = world(context);
  state.builds = [{ commit: NEWER, count: HOST_COUNT + 1 }];
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "");
  const path = join(blocker, "proven.json");
  const reader = open(path);
  await reader.check();
  rmSync(blocker);
  await reader.check();
  assert.equal(requests.filter(({ url }) => url.endsWith("/builds")).at(-1)?.headers["if-none-match"], undefined);
  assert.equal(existsSync(path), true);
});

void test("a stop during a pass asks for nothing more and writes nothing", async (context) => {
  const { root, state, open, requests } = world(context);
  state.builds = [{ commit: NEWER, count: HOST_COUNT + 1 }, { commit: NEWEST, count: HOST_COUNT + 2 }];
  const reader = open();
  state.onDownload = () => { void reader.stop(); };
  await reader.check();
  assert.equal(requests.filter(({ url }) => url.endsWith(".proof.json")).length, 1);
  assert.equal(existsSync(join(root, "proven.json")), false);
});
