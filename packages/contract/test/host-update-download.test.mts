import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BUILD_PROOF_VERSION, buildProofName } from "../src/build-proof.ts";
import { archiveName, bootstrapName, BOOTSTRAP_URL_FILE_NAME, BUILD_CAPABILITIES_FILE, BUILD_UPLOADER, BUILDS_TAG,
  GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN, SOURCE_REVISION_INPUT_FILE_NAME } from "../src/config-values.ts";
import { downloadProvenBuild } from "../src/host-update-download.ts";

const INSTALLED = "1".repeat(40), TARGET = "2".repeat(40), COUNT = 20;
const REPOSITORY = "installed-owner/installed-repo";
const DOWNLOADS = `${GITHUB_WEB_ORIGIN}/${REPOSITORY}/releases/download/${BUILDS_TAG}`;
const RELEASE = `${GITHUB_API_ORIGIN}/repos/${REPOSITORY}/releases/tags/${BUILDS_TAG}`;
const PROOF = buildProofName(TARGET), ARCHIVE = archiveName(TARGET), BOOTSTRAP = bootstrapName(TARGET);
const ARCHIVE_BYTES = "archive bytes", HERDR = "0.9.5";
const sha256 = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
const digest = (body: string | Buffer) => `sha256:${sha256(body)}`;

function fixture(context: TestContext) {
  const installedReleaseRoot = mkdtempSync(join(tmpdir(), "host-update-download-"));
  context.after(() => rmSync(installedReleaseRoot, { recursive: true, force: true }));
  const privateDirectory = join(installedReleaseRoot, "private");
  mkdirSync(privateDirectory);
  const managedHerdrPath = join(installedReleaseRoot, "herdr");
  const stampPath = join(installedReleaseRoot, BOOTSTRAP_URL_FILE_NAME);
  writeFileSync(stampPath, `${DOWNLOADS}/${bootstrapName(INSTALLED)}\n`);
  writeFileSync(join(installedReleaseRoot, SOURCE_REVISION_INPUT_FILE_NAME), `${INSTALLED}\n`);
  writeFileSync(join(installedReleaseRoot, BUILD_CAPABILITIES_FILE), JSON.stringify({ build: INSTALLED, commitCount: COUNT }));

  const proof = { schemaVersion: BUILD_PROOF_VERSION, commit: TARGET, commitCount: COUNT + 1,
    archiveSha256: sha256(ARCHIVE_BYTES), bootstrapSha256: sha256("bootstrap"),
    runs: { ci: { id: 1, attempt: 1 }, install: { id: 2, attempt: 1 }, startAndUpdate: { id: 3, attempt: 1 } },
    provenAt: "2026-12-31T00:00:00.000Z", needs: { node: process.versions.node, herdr: HERDR, connectorProtocolMin: 60, reviewHistorySchema: 1 } };
  const file = (id: number, name: string, bytes: string) =>
    ({ id, name, state: "uploaded", digest: digest(bytes), uploader: { login: BUILD_UPLOADER }, size: Buffer.byteLength(bytes) });
  const proofFile = file(1, PROOF, ""), archiveFile = file(2, ARCHIVE, ARCHIVE_BYTES);
  const files = [proofFile, archiveFile, file(3, BOOTSTRAP, "bootstrap"), file(4, `${ARCHIVE}.sha256`, "archive checksum"),
    file(5, `${BOOTSTRAP}.sha256`, "bootstrap checksum")];
  const calls: string[] = [], probes: string[] = [];
  let proofBody = new Uint8Array();
  const state = { listing: () => Response.json({ assets: files }), proofResponse: () => new Response(proofBody),
    archiveResponse: () => new Response(ARCHIVE_BYTES), herdrOutput: `herdr ${HERDR}\n`, proofBytes: () => Buffer.from(JSON.stringify(proof)),
    expectedDigest: (body: Buffer) => digest(body), listedDigest: (body: Buffer) => digest(body) };
  const timers = new Map<() => void, number>();
  const deadlines: number[] = [];
  const run = () => {
    const bytes = state.proofBytes();
    proofBody = Uint8Array.from(bytes);
    proofFile.digest = state.listedDigest(bytes);
    return downloadProvenBuild({ commit: TARGET, proofDigest: state.expectedDigest(bytes) }, { installedReleaseRoot, managedHerdrPath, privateDirectory }, {
      readHerdr: program => { probes.push(program); return Promise.resolve(state.herdrOutput); },
      schedule: (step, delayMs) => { deadlines.push(delayMs); timers.set(step, delayMs); return () => { timers.delete(step); }; },
      request: url => {
        calls.push(url);
        if (url === RELEASE) return Promise.resolve(state.listing());
        if (url === `${DOWNLOADS}/${PROOF}`) return Promise.resolve(state.proofResponse());
        if (url === `${DOWNLOADS}/${ARCHIVE}`) return Promise.resolve(state.archiveResponse());
        return Promise.reject(new Error(`Unexpected URL ${url}`));
      },
    });
  };
  return { run, state, proof, files, proofFile, archiveFile, calls, probes, stampPath, managedHerdrPath, privateDirectory, timers, deadlines };
}

void test("the runner uses the installed release and saves the verified archive in its private directory", async context => {
  const world = fixture(context);
  const result = await world.run();
  assert.deepEqual(result.proof, world.proof);
  assert.deepEqual(world.calls, [RELEASE, `${DOWNLOADS}/${PROOF}`, `${DOWNLOADS}/${ARCHIVE}`]);
  assert.deepEqual(world.probes, [world.managedHerdrPath]);
  assert.equal(result.archivePath, join(world.privateDirectory, ARCHIVE));
  assert.equal(readFileSync(result.archivePath, "utf8"), ARCHIVE_BYTES);
  assert.equal(world.timers.size, 0);
});

void test("the proof digest is calculated from downloaded bytes before decoding", async context => {
  const world = fixture(context);
  world.state.proofBytes = () => Buffer.from(`${JSON.stringify(world.proof, null, 2)}\n`);
  assert.deepEqual((await world.run()).proof, world.proof);
});

const refusals: ReadonlyArray<readonly [string, (world: ReturnType<typeof fixture>) => void, RegExp | ((error: unknown) => boolean)]> = [
  ["an invalid installed release is refused", world => { writeFileSync(world.stampPath, ""); }, /Installed release could not be verified/u],
  ["an invalid release list is refused", world => { world.state.listing = () => Response.json({}); }, /no file list/u],
  ["a missing proof is refused", world => { world.files.shift(); }, /Build proof is missing/u],
  ["a proof from another uploader is refused", world => { world.proofFile.uploader.login = "other"; }, /Build proof is missing/u],
  ["an archive from another uploader is refused", world => { world.archiveFile.uploader.login = "other"; }, /Build files are missing/u],
  ["a missing proof download is refused", world => { world.state.proofResponse = () => new Response(null, { status: 404 }); }, /HTTP 404/u],
  ["proof bytes changed from the selected digest are refused", world => { world.state.expectedDigest = () => digest("earlier proof"); }, /proof digest changed/u],
  ["proof bytes changed from the listed digest are refused", world => { world.state.listedDigest = () => digest("listed proof"); }, /not a valid proof/u],
  ["malformed proof bytes are refused even when both digests match", world => { world.state.proofBytes = () => Buffer.from("{"); },
    error => error instanceof Error && error.cause instanceof SyntaxError],
  ["a proof for another commit is refused", world => { world.proof.commit = INSTALLED; }, /does not match the build's files/u],
  ["a proof whose archive digest differs from the listing is refused", world => { world.archiveFile.digest = digest("another archive"); }, /does not match the build's files/u],
  ["a build with the installed commit count is refused", world => { world.proof.commitCount = COUNT; }, /must be newer/u],
  ["a build below the installed commit count is refused", world => { world.proof.commitCount = COUNT - 1; }, /must be newer/u],
  ["a build requiring another Node is refused before its archive", world => { world.proof.needs.node = "0.0.0"; }, /Build needs Node 0\.0\.0/u],
  ["a build requiring another Herdr is refused before its archive", world => { world.proof.needs.herdr = "0.0.0"; }, /Build needs Herdr 0\.0\.0/u],
  ["an unreadable managed Herdr version is refused", world => { world.state.herdrOutput = ""; }, /Managed Herdr version could not be read/u],
  ["an invalid listed archive size is refused", world => { world.archiveFile.size = 0; }, /no valid listed size/u],
];

for (const [name, change, refusal] of refusals) {
  void test(name, async context => {
    const world = fixture(context);
    change(world);
    await assert.rejects(world.run(), refusal);
    assert.equal(world.calls.includes(`${DOWNLOADS}/${ARCHIVE}`), false);
    assert.deepEqual(readdirSync(world.privateDirectory), []);
  });
}

void test("an oversized archive stops before the peer ends the stream and removes the partial file", async context => {
  const world = fixture(context);
  let canceled = false;
  world.state.archiveResponse = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(ARCHIVE_BYTES)); controller.enqueue(Buffer.from("!")); },
    cancel() { canceled = true; },
  }));
  await assert.rejects(world.run(), /larger than its listed size/u);
  assert.equal(canceled, true);
  assert.deepEqual(readdirSync(world.privateDirectory), []);
});

void test("an unavailable archive leaves the private directory empty", async context => {
  const world = fixture(context);
  world.state.archiveResponse = () => new Response("gone", { status: 404 });
  await assert.rejects(world.run(), /HTTP 404/u);
  assert.deepEqual(readdirSync(world.privateDirectory), []);
});

void test("a retry reuses a verified archive and replaces a wrong size or digest", async context => {
  const world = fixture(context);
  const { archivePath } = await world.run();
  const archiveRequests = () => world.calls.filter(url => url === `${DOWNLOADS}/${ARCHIVE}`).length;
  await world.run();
  assert.equal(archiveRequests(), 1);
  for (const changed of [ARCHIVE_BYTES.slice(1), `!${ARCHIVE_BYTES.slice(1)}`]) {
    const before = archiveRequests();
    writeFileSync(archivePath, changed);
    await world.run();
    assert.equal(archiveRequests(), before + 1);
    assert.equal(readFileSync(archivePath, "utf8"), ARCHIVE_BYTES);
  }
});

void test("a retry removes a dead process's partial archive and preserves live and unrelated files", async context => {
  const world = fixture(context);
  const suffix = "df3bb80d-aa21-4e76-9434-2674186f1e67";
  const abandoned = `.cairn-host-update-2147483647-${suffix}.part`;
  const live = `.cairn-host-update-${process.pid}-${suffix}.part`;
  const unrelated = `unrelated-${suffix}.part`;
  for (const name of [abandoned, live, unrelated]) writeFileSync(join(world.privateDirectory, name), "partial");
  const { archivePath } = await world.run();
  assert.equal(readFileSync(archivePath, "utf8"), ARCHIVE_BYTES);
  assert.deepEqual(readdirSync(world.privateDirectory).sort(), [ARCHIVE, live, unrelated].sort());
});

void test("a failed final rename removes its own staged archive and the next retry succeeds", async context => {
  const world = fixture(context);
  const archivePath = join(world.privateDirectory, ARCHIVE);
  mkdirSync(archivePath);
  await assert.rejects(world.run());
  assert.deepEqual(readdirSync(world.privateDirectory), [ARCHIVE]);
  rmSync(archivePath, { recursive: true });
  await world.run();
  assert.equal(readFileSync(archivePath, "utf8"), ARCHIVE_BYTES);
});

for (const [name, body, refusal] of [
  ["a short archive is refused and removed", ARCHIVE_BYTES.slice(1), /smaller than its listed size/u],
  ["a changed archive of the listed size is refused and removed", "!" + ARCHIVE_BYTES.slice(1), /Archive digest does not match/u],
] as const) {
  void test(name, async context => {
    const world = fixture(context);
    world.state.archiveResponse = () => new Response(body);
    await assert.rejects(world.run(), refusal);
    assert.deepEqual(readdirSync(world.privateDirectory), []);
  });
}

void test("the stepped archive deadline cancels a stalled stream and removes its partial file", async context => {
  const world = fixture(context);
  const opened = Promise.withResolvers<void>();
  let canceled = false;
  world.state.archiveResponse = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(ARCHIVE_BYTES.slice(1))); },
    pull() { opened.resolve(); },
    cancel() { canceled = true; },
  }));
  const running = world.run();
  const refused = assert.rejects(running, /Archive download timed out/u);
  await opened.promise;
  const staged = readdirSync(world.privateDirectory);
  assert.equal(staged.length, 1);
  assert.match(staged[0]!, /^\.cairn-host-update-.*\.part$/u);
  assert.deepEqual(world.deadlines, [5 * 60_000, 15 * 60_000]);
  assert.equal(world.timers.size, 1);
  for (const [step, delay] of world.timers) {
    assert.equal(delay, 15 * 60_000);
    step();
  }
  await refused;
  assert.equal(canceled, true);
  assert.deepEqual(readdirSync(world.privateDirectory), []);
  assert.equal(world.timers.size, 0);
});
