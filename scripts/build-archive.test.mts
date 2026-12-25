import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { GITHUB_HOST, SETUP_CLOUDFLARE_API } from "../packages/contract/src/config.ts";
import { supportsRevocationStateVersion } from "../packages/contract/src/fleet-revocation.ts";
import { CONNECTOR_PROTOCOL_VERSION, CONNECTOR_PROTOCOL_VERSION_MIN } from "../packages/contract/src/fleet/uplink-wire.ts";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "../packages/contract/src/protocol.ts";
import { SCHEMA_VERSION } from "../packages/sidecar/src/tracked-work-store.ts";
import { bootstrapDownloads, bootstrapKeys, checksumLine, publicKeys } from "./archive-names.mts";
import { stageBootstrap } from "./archive-bootstrap.mts";
import { REQUIRED_FILES, checksumMatches, commitCount, deployPage, latestRedirects, localPairProblem, mainCommitsDownTo, missingFiles, newestPublicBuild, pageBuildMarker, pruneReleases, publicBuildKeys, publicBuilds, publicBuildsToDelete, publishPublic, publishStep, releasesToDelete, renderPage, stampBuildCapabilities, verifyLatestRedirects, verifyPublicBuild, verifyWebRevision } from "./build-archive.mts";
import { pageStep } from "./build-release-rules.mts";

void test("bootstrap stages the GitHub Releases URL when the downloads host is unset or empty", context => {
  const out = mkdtempSync(join(tmpdir(), "bootstrap-downloads-"));
  context.after(() => rmSync(out, { recursive: true, force: true }));
  const checkout = fileURLToPath(new URL("..", import.meta.url));
  for (const host of [{}, { CAIRN_DOWNLOADS_HOST: "" }]) {
    for (const [override, repository] of [[{}, "trig-point/cairn"], [{ GITHUB_REPOSITORY: "example/fork" }, "example/fork"]] as const) {
      const { url, source } = bootstrapDownloads({ ...host, ...override });
      const { stage } = stageBootstrap(checkout, "a".repeat(40), out, url);
      assert.equal(readFileSync(join(stage, "scripts/bootstrap-downloads-url.txt"), "utf8"), `https://${GITHUB_HOST}/${repository}/releases/download\n`);
      assert.equal(source, `GitHub Releases for ${repository}`);
    }
  }
});

void test("bootstrap stages the configured downloads host", context => {
  const out = mkdtempSync(join(tmpdir(), "bootstrap-downloads-"));
  context.after(() => rmSync(out, { recursive: true, force: true }));
  const { url, source } = bootstrapDownloads({ CAIRN_DOWNLOADS_HOST: "downloads" });
  const { stage } = stageBootstrap(fileURLToPath(new URL("..", import.meta.url)), "a".repeat(40), out, url);
  assert.equal(readFileSync(join(stage, "scripts/bootstrap-downloads-url.txt"), "utf8"), "https://downloads\n");
  assert.equal(source, "downloads");
});

void test("bootstrap refuses malformed GITHUB_REPOSITORY values", () => {
  for (const GITHUB_REPOSITORY of ["", "bare", "example/fork/extra", "example/..", "example/fork?query", "example/fork\n"]) {
    assert.throws(() => bootstrapDownloads({ GITHUB_REPOSITORY }), /GITHUB_REPOSITORY must be owner\/name/u);
  }
});

const ROOT = "cairn-0123456789abcdef0123456789abcdef01234567";
const listing = (files: readonly string[]) => [`${ROOT}/`, ...files.map(file => `${ROOT}/${file}`), `${ROOT}/node_modules/ws/package.json`];

void test("the archive check passes a full listing and names each required file it lacks", () => {
  assert.deepEqual(missingFiles(listing(REQUIRED_FILES), ROOT), []);
  for (const absent of [".nvmrc", "packages/cli/dist/bin.js", "packages/critic-harness/dist/credential-owner.mjs",
    "apps/web/dist/index.html", "apps/web/dist/source-sha.txt", "BUILD_CAPABILITIES.json"]) {
    assert.deepEqual(missingFiles(listing(REQUIRED_FILES.filter(file => file !== absent)), ROOT), [absent], absent);
  }
});

void test("the release manifest reports the built protocol ranges and tracked work store version", context => {
  const stage = mkdtempSync(join(tmpdir(), "cairn-build-capabilities-"));
  context.after(() => rmSync(stage, { recursive: true, force: true }));
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  mkdirSync(join(stage, "packages"));
  mkdirSync(join(stage, "node_modules", "@cairn"), { recursive: true });
  symlinkSync(join(checkout, "packages", "contract"), join(stage, "node_modules", "@cairn", "contract"), "junction");
  symlinkSync(join(checkout, "packages", "sidecar"), join(stage, "packages", "sidecar"), "junction");
  const commit = "b".repeat(40);
  stampBuildCapabilities(stage, commit, 42);
  const manifest: unknown = JSON.parse(readFileSync(join(stage, "BUILD_CAPABILITIES.json"), "utf8"));
  assert.deepEqual(manifest, {
    build: commit,
    relay: supportsRevocationStateVersion(2) ? ["registry-v2"] : [],
    sidecar: ["registry-v2"],
    browserProtocol: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    connectorProtocol: { min: CONNECTOR_PROTOCOL_VERSION_MIN, max: CONNECTOR_PROTOCOL_VERSION },
    trackedWorkStoreVersion: SCHEMA_VERSION,
    commitCount: 42,
  });
});

void test("packing counts a shallow clone's full history, and refuses when it cannot", () => {
  const commit = "c".repeat(40);
  const clone = ({ shallow = true, unshallows = true, onMain = true, count = "442\n" } = {}) => {
    let stillShallow = shallow;
    return (args: readonly string[]) => {
      if (args[0] === "rev-parse") return `${stillShallow}\n`;
      if (args[2] === `origin/main..${commit}`) return onMain ? "0\n" : "2\n";
      if (args[0] === "rev-list") return stillShallow ? "1\n" : count;
      assert.deepEqual(args, ["fetch", "--quiet", "--unshallow", "--filter=blob:none", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
      stillShallow = !unshallows;
      return "";
    };
  };
  assert.equal(commitCount(".", commit, clone()), 442);
  assert.equal(commitCount(".", commit, clone({ shallow: false })), 442);
  assert.equal(commitCount(".", commit, clone({ onMain: false })), undefined);
  assert.throws(() => commitCount(".", commit, clone({ unshallows: false })), /still shallow/u);
  assert.throws(() => commitCount(".", commit, clone({ count: "\n" })), /count is empty/u);
  assert.throws(() => commitCount(".", commit, () => { throw new Error("no origin"); }), /full history is unavailable/u);
});

void test("the archive web revision must match the root stamp", context => {
  const stage = mkdtempSync(join(tmpdir(), "cairn-archive-revision-"));
  context.after(() => rmSync(stage, { recursive: true, force: true }));
  const revision = "a".repeat(40) + "\n";
  const webDist = join(stage, "apps/web/dist");
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(stage, "SOURCE_SHA.txt"), revision);
  const webRevision = join(webDist, "source-sha.txt");
  writeFileSync(webRevision, revision);
  verifyWebRevision(stage);
  for (const wrongRevision of ["", "b".repeat(40) + "\n"]) {
    writeFileSync(webRevision, wrongRevision);
    assert.throws(() => verifyWebRevision(stage), /Web revision does not match SOURCE_SHA\.txt/u);
  }
});

void test("the checksum file holds the archive bytes' SHA-256 and rejects other bytes", () => {
  const bytes = new TextEncoder().encode("abc");
  const line = checksumLine(bytes, "cairn.tar.gz");
  assert.equal(line, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  cairn.tar.gz\n");
  assert.equal(checksumMatches(bytes, "cairn.tar.gz", line), true);
  assert.equal(checksumMatches(new TextEncoder().encode("abd"), "cairn.tar.gz", line), false);
});

void test("retention keeps every build younger than 24 hours beyond the newest 20", () => {
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const now = Date.parse("2026-12-01T00:00:00Z");
  const hour = 3_600_000;
  const aged = (age: number) => new Date(now - age).toISOString();
  const recent = (count: number) => Array.from({ length: count }, (_, index) => aged(index * 60_000));
  const rows = [
    { name: "25 builds in one day", dates: recent(25), deleted: [] },
    { name: "older than a day, outside the newest 20", dates: [...recent(20), aged(25 * hour)], deleted: [20] },
    { name: "older than a day, inside the newest 20", dates: [...recent(19), aged(25 * hour)], deleted: [] },
    { name: "just under 24 hours", dates: [...recent(20), aged(24 * hour - 1)], deleted: [] },
    { name: "exactly 24 hours is no longer younger", dates: [...recent(20), aged(24 * hour)], deleted: [20] },
    { name: "an unreadable date is kept and takes no place in the newest 20", dates: ["unreadable", ...Array.from({ length: 21 }, (_, index) => aged((48 + index) * hour))], deleted: [21] },
  ];
  for (const { name, dates, deleted } of rows) {
    const builds = dates.map((createdAt, index) => ({ commit: sha(index), createdAt }));
    const releases = builds.map(build => ({ tag: `build-${build.commit}`, createdAt: build.createdAt, author: "github-actions[bot]" }));
    assert.deepEqual(releasesToDelete(releases, 20, now), deleted.map(index => `build-${sha(index)}`), `releases: ${name}`);
    assert.deepEqual(publicBuildsToDelete(builds, [], 20, now), deleted.map(sha), `bucket: ${name}`);
  }
});

void test("retention deletes only this workflow's build releases beyond the newest 20", () => {
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const releases = Array.from({ length: 25 }, (_, index) => ({ tag: `build-${sha(index)}`, createdAt: `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00Z`, author: "github-actions[bot]" }));
  releases.push({ tag: "v1.0.0", createdAt: "2026-10-01T00:00:00Z", author: "github-actions[bot]" },
    { tag: `build-${sha(99)}`, createdAt: "2026-10-01T00:00:00Z", author: "example-person" }, { tag: "build-tools-1", createdAt: "2026-10-01T00:00:00Z", author: "github-actions[bot]" });
  assert.deepEqual(releasesToDelete(releases, 20, Date.parse("2026-12-01T00:00:00Z")), [4, 3, 2, 1, 0].map(index => `build-${sha(index)}`));
});

void test("pruning deletes releases past the newest 20 without reading any install run", context => {
  context.mock.method(process.stdout, "write", () => true);
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const releases = Array.from({ length: 22 }, (_, index) => ({ tag_name: `build-${sha(index)}`, published_at: `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00Z`, author: { login: "github-actions[bot]" } }));
  // A rerun publishes an old commit now; GitHub dates created_at by the commit.
  const rerun = { tag_name: `build-${sha(30)}`, created_at: "2026-10-01T00:00:00Z", published_at: "2026-11-30T23:55:00Z", author: { login: "github-actions[bot]" } };
  const asked: string[] = [];
  const command = (argumentsList: readonly string[]): string => {
    asked.push(argumentsList.join(" "));
    // An install run that used the oldest build would have pinned it before.
    return argumentsList.join(" ").includes("/actions/") ? JSON.stringify([{ workflow_runs: [{ head_sha: sha(0), display_title: "Install" }] }]) : JSON.stringify([[...releases, rerun]]);
  };
  assert.deepEqual(pruneReleases("owner/repo", 20, command, Date.parse("2026-12-01T00:00:00Z")), [`build-${sha(2)}`, `build-${sha(1)}`, `build-${sha(0)}`]);
  assert.deepEqual(asked, ["api --paginate --slurp repos/owner/repo/releases?per_page=100",
    ...[2, 1, 0].map(index => `release delete build-${sha(index)} --repo owner/repo --cleanup-tag --yes`)]);
});

void test("pruning keeps the builds of the 30 newest published releases", context => {
  context.mock.method(process.stdout, "write", () => true);
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const builds = Array.from({ length: 33 }, (_, index) => ({ tag_name: `build-${sha(index)}`, published_at: "2026-11-01T00:00:00Z", author: { login: "github-actions[bot]" } }));
  const release = (index: number, commit = sha(index), flags = {}) => ({ tag_name: `v1.0.${index}`, target_commitish: commit, draft: false, prerelease: false, published_at: null, author: null, ...flags });
  // Releases 1 to 30 are the newest 30; 0 is older, and a draft and a pre-release pin nothing.
  const releases = [...Array.from({ length: 31 }, (_, index) => release(index)), release(40, sha(31), { draft: true }), release(41, sha(32), { prerelease: true })];
  const prune = (extra: ReturnType<typeof release>[]) => {
    const deleted: string[] = [];
    const command = (argumentsList: readonly string[]): string => {
      if (argumentsList[0] === "api") return JSON.stringify([[...builds, ...releases, ...extra]]);
      deleted.push(argumentsList[2]!);
      return "";
    };
    return { run: () => pruneReleases("owner/repo", 0, command, Date.parse("2026-12-01T00:00:00Z")), deleted };
  };
  assert.deepEqual(prune([]).run().toSorted(), [0, 31, 32].map(index => `build-${sha(index)}`));
  const unreadable = prune([release(50, "main")]);
  assert.throws(unreadable.run, /Nothing pruned: release v1\.0\.50 names no full commit id \(main\)/u);
  assert.deepEqual(unreadable.deleted, []);
});

void test("pruning accepts an already removed release and still fails on every other delete error", context => {
  const tags = ["a", "b"].map(letter => `build-${letter.repeat(40)}`);
  const releases = tags.map(tag_name => ({ tag_name, published_at: "2026-11-13T00:00:00Z", author: { login: "github-actions[bot]" } }));
  const output = context.mock.method(process.stdout, "write", () => true);
  const now = Date.parse("2026-12-01T00:00:00Z");
  for (const stderr of ["release not found\n", "HTTP 403: Forbidden\n", "release not found: permission denied\n", "warning\nrelease not found\n", undefined]) {
    const failure = Object.assign(new Error("gh failed"), { stderr });
    const deleted: string[] = [];
    const command = (argumentsList: readonly string[], errorOutput?: "inherit" | "pipe"): string => {
      if (argumentsList[0] === "api") return JSON.stringify([releases]);
      assert.deepEqual(argumentsList, ["release", "delete", tags[deleted.length], "--repo", "owner/repo", "--cleanup-tag", "--yes"]);
      assert.equal(errorOutput, "pipe");
      deleted.push(argumentsList[2]!);
      if (argumentsList[2] === tags[0]) throw failure;
      return "";
    };
    output.mock.resetCalls();
    if (stderr === "release not found\n") {
      assert.deepEqual(pruneReleases("owner/repo", 0, command, now), tags);
      assert.deepEqual(deleted, tags);
      assert.equal(output.mock.calls.map(call => call.arguments[0]).join(""), `already removed ${tags[0]}\ndeleted ${tags[1]}\nkept 0 build releases, deleted 2\n`);
    } else {
      assert.throws(() => pruneReleases("owner/repo", 0, command, now), error => error === failure);
      assert.deepEqual(deleted, [tags[0]]);
      assert.equal(output.mock.callCount(), 0);
    }
  }
});

void test("public retention counts only this publisher's build files, dated by the archive", () => {
  const sha = (index: number) => index.toString(16).padStart(40, "a");
  const objects = Array.from({ length: 22 }, (_, index) => [publicKeys(sha(index)).archive, publicKeys(sha(index)).checksum]
    .map((key, file) => ({ key, modified: `2026-11-${String(index + 1).padStart(2, "0")}T00:0${file}:00Z` }))).flat();
  objects.push({ key: `build-${sha(30)}/other.tar.gz`, modified: "2026-10-01T00:00:00Z" }, { key: "latest.json", modified: "2026-10-01T00:00:00Z" },
    { key: `build-${sha(31)}/cairn-${sha(32)}.tar.gz`, modified: "2026-10-01T00:00:00Z" });
  const builds = publicBuilds(objects);
  assert.equal(builds.length, 22);
  assert.equal(builds.find(build => build.commit === sha(0))?.createdAt, "2026-11-01T00:00:00Z");
  const now = Date.parse("2026-12-01T00:00:00Z");
  assert.deepEqual(publicBuildsToDelete(builds, [sha(0)], 20, now), [sha(1)]);
  assert.deepEqual(publicBuildsToDelete(builds, [sha(0), sha(1)], 20, now), []);
  const bootstrap = bootstrapKeys(sha(0));
  assert.deepEqual(publicBuildKeys(sha(0)), [publicKeys(sha(0)).checksum, bootstrap.checksum, publicKeys(sha(0)).archive, bootstrap.archive]);
  assert.deepEqual(publicBuilds([{ key: bootstrap.checksum, modified: "partial" }]), [{ commit: sha(0), createdAt: "partial" }]);
  assert.equal(publicBuilds([...objects, { key: bootstrap.archive, modified: "newer bundle" }]).find(build => build.commit === sha(0))?.createdAt, "2026-11-01T00:00:00Z");
});

void test("the main history walk reads pages until it reaches the run's build or history ends", () => {
  const pages = [Array.from({ length: 100 }, (_, index) => `first-${index}`), ["second-0", "build", "second-2"], ["third-0"]];
  const readPage = (page: number) => pages[page - 1]!;
  assert.deepEqual([mainCommitsDownTo("build", readPage).slice(-3), mainCommitsDownTo("missing", readPage).length], [["second-0", "build", "second-2"], 103]);
});

void test("the page deploys the newest public main build from its own build up, and a failed check stops it", async () => {
  const order = ["tip", "newer", "build", "older"];
  const published = (commits: readonly string[]) => (commit: string) => Promise.resolve(commits.includes(commit));
  assert.equal(await newestPublicBuild(order, "build", published(["newer", "older"])), "newer");
  const directory = mkdtempSync(join(tmpdir(), "cairn-selected-guide-"));
  try {
    const [newer, older] = ["a".repeat(40), "b".repeat(40)] as const;
    const { stageDownloadPage } = await import("../site/page-deploy/render-guide.mts");
    const readContent = (args: readonly string[]) => {
      const endpoint = args.at(-1)!;
      const revision = new URL(`https://127.0.0.1/${endpoint}`).searchParams.get("ref");
      if (endpoint.includes("/site/downloads/index.html?")) return `<meta name="cairn-build" content="{{commit}}"><h1>${revision === newer ? "Newer template" : "Older template"}</h1>`;
      if (endpoint.includes("/install?")) return JSON.stringify([{ type: "file", path: "docs/wiki/install/start?ref=checkout#tail.md" }]);
      return endpoint.includes("onboarding.md") ? `# ${revision === "a".repeat(40) ? "Selected bundle guide" : "Checkout guide"}` : `# ${revision === "a".repeat(40) ? "Selected install" : "Checkout install"}`;
    };
    for (const runBuild of [newer, older]) {
      const selected = await newestPublicBuild([newer, older], runBuild, published([newer]));
      stageDownloadPage(directory, selected, "owner/repo", "downloads", readContent, renderPage, latestRedirects);
      assert.equal(readFileSync(join(directory, "index.html"), "utf8"), `<meta name="cairn-build" content="${newer}"><h1>Newer template</h1>`);
    }
    assert.match(readFileSync(join(directory, "guide/install/start?ref=checkout#tail.html"), "utf8"), /Selected install/u);
    assert.match(readFileSync(join(directory, "guide/onboarding.html"), "utf8"), /Selected bundle guide/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
  assert.equal(await newestPublicBuild(order, "build", published(["older"])), "build");
  await assert.rejects(newestPublicBuild(order, "build", () => Promise.reject(new Error("HTTP 503"))), /HTTP 503/u);
});

void test("a local pair that is empty or mismatched is never published", () => {
  const bytes = new TextEncoder().encode("abc");
  assert.equal(localPairProblem(bytes, "cairn.tar.gz", checksumLine(bytes, "cairn.tar.gz")), undefined);
  const empty = new Uint8Array();
  assert.match(localPairProblem(empty, "cairn.tar.gz", checksumLine(empty, "cairn.tar.gz")) ?? "", /is empty/u);
  assert.match(localPairProblem(bytes, "cairn.tar.gz", checksumLine(empty, "cairn.tar.gz")) ?? "", /Local checksum mismatch/u);
});

void test("the publish decision maps each public state, never overwriting an archive or calling an incomplete pair done", () => {
  for (const [archive, checksum, matches, expected] of [
    [false, false, false, "upload both"], [true, false, true, "upload checksum"], [true, false, false, "archive differs"],
    [false, true, false, "incomplete"], [true, true, false, "verify"],
  ] as const) assert.equal(publishStep(archive, checksum, matches), expected, `${archive} ${checksum} ${matches}`);
});

void test("public uploads serve both archives and their checksums as attachments with exact filenames", async context => {
  const commit = "a".repeat(40);
  const names = [`cairn-${commit}.tar.gz`, `cairn-bootstrap-${commit}.tar.gz`];
  const directory = mkdtempSync(join(tmpdir(), "cairn-upload-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of names) {
    writeFileSync(join(directory, name), "archive bytes");
    writeFileSync(join(directory, `${name}.sha256`), checksumLine(Buffer.from("archive bytes"), name));
  }
  const stored = new Map<string, Buffer>();
  const headers: unknown[] = [];
  const server = createServer((request, response) => {
    if (request.method === "HEAD") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const name = request.url!.split("?")[0]!.split("/").at(-1)!;
      stored.set(name, Buffer.concat(chunks));
      headers.push([name, request.headers["content-type"], request.headers["content-disposition"]]);
      response.writeHead(200).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  context.mock.property(process, "env", { ...process.env, CAIRN_R2_ENDPOINT: `http://127.0.0.1:${address.port}`, CAIRN_R2_ACCESS_KEY_ID: "fixture", CAIRN_R2_SECRET_ACCESS_KEY: "fixture" });
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = url => {
    assert.ok(typeof url === "string");
    return Promise.resolve(new Response(stored.get(new URL(url).pathname.split("/").at(-1)!)!.toString()));
  };
  assert.equal(await publishPublic(commit, directory, "downloads.example", "fixture"), "published");
  assert.deepEqual(headers, names.flatMap(name => [
    [name, "application/gzip", `attachment; filename="${name}"`],
    [`${name}.sha256`, "text/plain; charset=utf-8", `attachment; filename="${name}.sha256"`],
  ]));
});

void test("the page moves only to a newer main build", () => {
  for (const [onMain, againstPage, expected] of [
    ["behind", undefined, "deploy"], ["identical", "ahead", "deploy"], ["ahead", "ahead", "not on main"], ["diverged", undefined, "not on main"],
    ["identical", "identical", "already current"], ["behind", "behind", "not newer than the page"], ["behind", "diverged", "not newer than the page"],
  ] as const) assert.equal(pageStep(onMain, againstPage), expected, `${onMain} ${againstPage}`);
});

void test("the page links the build's public files and carries the marker its readback looks for", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const page = renderPage(readFileSync(new URL("../site/downloads/index.html", import.meta.url), "utf8"), commit, "2026-11-12", "downloads");
  const bundle = `https://downloads/build-${commit}/cairn-bootstrap-${commit}.tar.gz`;
  const links: string[] = [];
  function visit(node: DefaultTreeAdapterTypes.Node): void {
    if ("tagName" in node && node.tagName === "a") links.push(node.attrs.find(attribute => attribute.name === "href")?.value ?? "");
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(parse(page));
  assert.deepEqual(links, [bundle, `${bundle}.sha256`, "/guide/onboarding.html", "/guide/install-with-an-agent.html"]);
  assert.equal(pageBuildMarker(page), commit);
  assert.equal(pageBuildMarker("<html><title>Download Cairn</title></html>"), undefined);
  assert.throws(() => renderPage("{{missing}}", commit, "2026-11-12", "downloads"), /unknown field: \{\{missing\}\}/u);
  assert.equal(latestRedirects(commit, "downloads"), `/latest/cairn-bootstrap.tar.gz ${bundle} 302\n/latest/cairn-bootstrap.tar.gz.sha256 ${bundle}.sha256 302\n`);
});

void test("page publication requires matching runtime and bootstrap readbacks", async () => {
  const commit = "a".repeat(40);
  const bytes = Buffer.from("downloaded bytes");
  let broken = "";
  const read = (_host: string, key: string): Promise<Buffer> => {
    const name = key.split("/").at(-1)!;
    const body = name.endsWith(".sha256") ? checksumLine(bytes, name.slice(0, -7)) : bytes;
    return Promise.resolve(Buffer.from(name === broken ? "altered" : body));
  };
  await verifyPublicBuild("downloads", commit, "test", read);
  for (const name of [`cairn-${commit}.tar.gz`, `cairn-bootstrap-${commit}.tar.gz`, `cairn-bootstrap-${commit}.tar.gz.sha256`]) {
    broken = name;
    await assert.rejects(verifyPublicBuild("downloads", commit, "test", read), /Public readback failed/u);
  }
});

const PAGE_HOST = "page";

function latestRequestKind(url: string, attempt: number): "archive" | "checksum" {
  if (url === `https://${PAGE_HOST}/latest/cairn-bootstrap.tar.gz?verify=test-${attempt}`) return "archive";
  if (url === `https://${PAGE_HOST}/latest/cairn-bootstrap.tar.gz.sha256?verify=test-${attempt}`) return "checksum";
  assert.fail(`Unexpected redirect readback URL: ${url}`);
}

void test("latest readback waits for both redirects to reach the deployed build", async () => {
  const commit = "a".repeat(40);
  const current = bootstrapKeys(commit);
  const stale = bootstrapKeys("b".repeat(40));
  let waits = 0;
  const requests: string[] = [];
  await verifyLatestRedirects("downloads", PAGE_HOST, commit, "test", (input, options) => {
    const kind = latestRequestKind(input, waits + 1);
    requests.push(kind);
    assert.equal(options.redirect, "manual");
    const keys = waits < (kind === "checksum" ? 2 : 1) ? stale : current;
    return Promise.resolve(Response.redirect(`https://downloads/${keys[kind]}?verify=test-${waits + 1}`, 302));
  }, () => { waits += 1; return Promise.resolve(); });
  assert.deepEqual(requests, ["archive", "checksum", "archive", "checksum", "archive", "checksum"]);
});

void test("a rerun rejects stale redirects even when Pages already records the build", async context => {
  const commit = "a".repeat(40);
  const keys = bootstrapKeys(commit);
  const staleChecksum = bootstrapKeys("b".repeat(40)).checksum;
  let waits = 0;
  const command = (args: readonly string[]): string => {
    if (args[1] === "repos/owner/repo/commits?sha=main&per_page=100&page=1") return commit;
    assert.ok(args[1] === `repos/owner/repo/compare/main...${commit}` || args[1] === `repos/owner/repo/compare/${commit}...${commit}`);
    return "identical";
  };
  context.mock.property(process, "env", { ...process.env, CAIRN_CLOUDFLARE_ACCOUNT_ID: "test", CAIRN_PAGES_DEPLOY_TOKEN: "test" });
  const read = (url: string): Promise<Response> => {
    if (url === `${SETUP_CLOUDFLARE_API}/accounts/test/pages/projects/${PAGE_HOST}`) {
      return Promise.resolve(Response.json({ result: { canonical_deployment: { deployment_trigger: { metadata: { commit_hash: commit } } } } }));
    }
    if (url === `https://${PAGE_HOST}/?verify=test-1`) return Promise.resolve(new Response(`<meta name="cairn-build" content="${commit}">`));
    const key = latestRequestKind(url, waits + 1) === "checksum" ? staleChecksum : keys.archive;
    return Promise.resolve(Response.redirect(`https://downloads/${key}`, 302));
  };
  await assert.rejects(
    deployPage(commit, "owner/repo", "downloads", PAGE_HOST, "test", {
      command, read, wait: () => { waits += 1; return Promise.resolve(); },
    }),
    { message: `Latest bootstrap redirect failed readback after 10 tries: /latest/cairn-bootstrap.tar.gz.sha256 expected https://downloads/${keys.checksum}, observed https://downloads/${staleChecksum}` },
  );
  assert.equal(waits, 9);
});

void test("release notes redeploy the same build, verify the routes and filter public notes", async context => {
  const commit = "a".repeat(40), tag = "v0.26.0";
  const previous = "b".repeat(40);
  const historicalTag = "v0.25.9", pendingTag = "v0.26.1";
  const privatePull = `https://${GITHUB_HOST}/trig-point/cairn/pull/101`;
  const privateCompare = `https://${GITHUB_HOST}/trig-point/cairn/compare/${historicalTag}...${tag}`;
  const publicLink = `https://${GITHUB_HOST}/nodejs/node`;
  const bytes = Buffer.from("archive");
  const reads: string[] = [];
  const uploads: string[] = [];
  let current = commit;
  let releaseReads = 0;
  let waits = 0;
  let failReads = false;
  let omitLatestOnRead = false;
  const command = (args: readonly string[]): string => {
    const endpoint = args.find(value => value.startsWith("repos/"))!;
    if (endpoint.includes("/commits?")) return commit;
    if (endpoint.endsWith(`/compare/${previous}...${commit}`)) return "ahead";
    if (endpoint.includes("/compare/")) return "identical";
    if (endpoint.endsWith("/releases/latest")) return tag;
    if (endpoint.includes("/releases?")) return JSON.stringify([[
      { tag_name: tag, body: `## Changes\nFix setup\n\n[Private PR](${privatePull})\n\n- Compare: ${privateCompare}\n\n[Public](${publicLink})\n\n<script>bad()</script>\n[unsafe](javascript:bad())` },
      { tag_name: historicalTag, body: "Historical release" },
      { tag_name: pendingTag, body: "Pending release" },
    ].map(release => ({ ...release, target_commitish: commit, draft: false, prerelease: false }))]);
    if (endpoint.includes("/site/downloads/")) return '<meta name="cairn-build" content="{{commit}}">';
    if (endpoint.includes("/docs/wiki/install?")) return JSON.stringify([{ type: "file", path: "docs/wiki/install/start.md" }]);
    return "# Guide";
  };
  const read = (value: string): Promise<Response> => {
    const url = new URL(value);
    reads.push(url.pathname);
    if (value.startsWith(SETUP_CLOUDFLARE_API)) return Promise.resolve(Response.json({ result: { canonical_deployment: { deployment_trigger: { metadata: { commit_hash: current } } } } }));
    if (url.hostname === "downloads") {
      const name = url.pathname.split("/").at(-1)!;
      return Promise.resolve(new Response(name.endsWith(".sha256") ? checksumLine(bytes, name.slice(0, -7)) : bytes));
    }
    if (url.pathname === "/releases/") {
      releaseReads += 1;
      if (failReads && releaseReads === 1) return Promise.reject(new Error("transient fetch failure"));
      if (failReads && releaseReads === 3) return Promise.resolve(new Response(new ReadableStream({
        start(controller) { controller.error(new Error("transient body failure")); },
      })));
      if (omitLatestOnRead) return Promise.resolve(new Response(`<article id="${historicalTag}">Historical release</article>`));
      return Promise.resolve(new Response(uploads.at(-1) ?? "No release yet"));
    }
    if (url.pathname.startsWith("/latest/")) {
      const keys = bootstrapKeys(commit);
      return Promise.resolve(Response.redirect("https://downloads/" + (url.pathname.endsWith(".sha256") ? keys.checksum : keys.archive), 302));
    }
    return Promise.resolve(new Response('<meta name="cairn-build" content="' + commit + '">'));
  };
  context.mock.property(process, "env", { ...process.env, CAIRN_CLOUDFLARE_ACCOUNT_ID: "test", CAIRN_PAGES_DEPLOY_TOKEN: "test" });
  const upload = (directory: string) => {
    for (const path of ["index.html", "guide/onboarding.html", "_redirects"]) assert.ok(readFileSync(join(directory, path), "utf8").length);
    uploads.push(readFileSync(join(directory, "releases/index.html"), "utf8"));
  };
  const fixtures = { command, read, upload, wait: () => { waits += 1; return Promise.resolve(); } };
  const deploy = (releaseTag?: string) => deployPage(commit, "owner/repo", "downloads", PAGE_HOST, "test",
    releaseTag === undefined ? fixtures : { ...fixtures, releaseTag });
  const routes = ["/releases/", "/", "/latest/cairn-bootstrap.tar.gz", "/latest/cairn-bootstrap.tar.gz.sha256"];

  await context.test("excludes private PR and bare compare URLs from notes", async () => {
    assert.deepEqual(await deploy(tag), { step: "deploy", shown: [commit] });
    const notes = uploads[0]!;
    assert.match(notes, /id="v0\.26\.0".*Fix setup/su);
    assert.doesNotMatch(notes, /<script>|href="javascript:/u);
    assert.ok(!notes.includes(privatePull));
    assert.ok(!notes.includes(privateCompare));
    assert.match(notes, /Private PR/u);
    assert.ok(notes.includes(`href="${publicLink}"`));
    for (const path of routes) assert.ok(reads.includes(path), path);
    reads.length = 0;
    assert.deepEqual(await deploy(tag), { step: "already current", shown: [commit, commit] });
    assert.equal(uploads.length, 1);
    for (const path of routes) assert.ok(reads.includes(path), path);
    assert.equal(waits, 0);
  });

  await context.test("stages Latest and history while excluding newer releases on both routes", async () => {
    current = previous;
    for (const releaseTag of [undefined, tag]) {
      uploads.length = 0;
      assert.equal((await deploy(releaseTag)).step, "deploy");
      const notes = uploads[0]!;
      assert.ok(notes.includes(`id="${tag}"`));
      assert.ok(notes.includes(`id="${historicalTag}"`));
      assert.ok(notes.includes("Historical release"));
      assert.ok(!notes.includes(`id="${pendingTag}"`));
    }
    uploads.length = 0;
    await assert.rejects(deploy(pendingTag), /v0\.26\.1 is newer than GitHub Latest/u);
    assert.equal(uploads.length, 0);
  });

  await context.test("retries a failed fetch before upload and a failed body read after upload", async () => {
    current = commit;
    uploads.length = 0;
    releaseReads = 0;
    waits = 0;
    failReads = true;
    assert.deepEqual(await deploy(tag), { step: "deploy", shown: [commit] });
    assert.equal(uploads.length, 1);
    assert.equal(waits, 2);
    assert.equal(releaseReads, 4);
  });

  await context.test("a historical dispatch refreshes missing Latest and waits for both articles", async () => {
    failReads = false;
    omitLatestOnRead = true;
    uploads.length = 0;
    releaseReads = 0;
    waits = 0;
    await assert.rejects(deploy(historicalTag), /v0\.26\.0.*after 10 tries/u);
    assert.equal(uploads.length, 1);
    assert.equal(waits, 9);
    omitLatestOnRead = false;
    assert.equal((await deploy(historicalTag)).step, "already current");
    assert.equal(uploads.length, 1);
  });
});
