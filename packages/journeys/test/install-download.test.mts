#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { RELEASE_DOWNLOADS } from "../../../scripts/archive-names.mts";
import { captureCommandOutput, fetchPublished, publishedCli } from "../support/install-download.mts";

const build = "a".repeat(40), selected = { build, downloads: "https://localhost/downloads" }, bundle = Buffer.from("published bundle bytes");
const sum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const served = (files: Record<string, Buffer | string>): typeof fetch => url => {
  const body = files[(url as string).slice(selected.downloads.length + 1)];
  return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body));
};
const unpacked: Buffer[] = [];
const unpackRoot = (root: string) => async (archive: string, into: string) => { unpacked.push(await readFile(archive)); await mkdir(join(into, root)); };

void test("a published archive unpacks only when its checksum names it and matches its bytes", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-download-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = `cairn-bootstrap-${build}.tar.gz`, key = `build-${build}/${name}`;
  const bootstrap = (checksum: string, bytes = bundle) => fetchPublished("bootstrap", selected, directory, served({ [key]: bytes, [`${key}.sha256`]: checksum }), unpackRoot(`cairn-bootstrap-${build}`));
  unpacked.length = 0;
  assert.equal(await bootstrap(`${sum(bundle)}  ${name}\n`), join(directory, `bootstrap-${build}`, `cairn-bootstrap-${build}`));
  await assert.rejects(bootstrap(`${sum(bundle)}  ${name}\n`, Buffer.from("tampered")), new RegExp(`checksum failed for ${name}: expected ${sum(bundle)}, got ${sum(Buffer.from("tampered"))}`, "u"));
  assert.deepEqual(unpacked, [bundle]);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(bootstrap(`${sum(bundle)}  cairn-${build}.tar.gz\n`), /malformed or names another file/u);
  await assert.rejects(fetchPublished("bootstrap", selected, directory, served({})), /download failed: .*HTTP 404/u);
});

void test("previous-release cleanup takes the published CLI only when it reports the selected build", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-download-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const key = `build-${build}/cairn-${build}.tar.gz`, files = served({ [key]: bundle, [`${key}.sha256`]: `${sum(bundle)}  cairn-${build}.tar.gz\n` });
  const bin = join(directory, `runtime-${build}`, `cairn-${build}`, "packages", "cli", "dist", "bin.js"), checked: string[] = [];
  const cli = (reported: string, code = 0) => publishedCli(selected, directory, (program, args) => {
    assert.deepEqual([program, ...args], [process.execPath, "--disable-warning=ExperimentalWarning", bin, "--version"]);
    checked.push(bin);
    const stdout = new PassThrough(), stderr = new PassThrough(), captured = captureCommandOutput(stdout, stderr);
    const warning = "ExperimentalWarning: SQLite is an experimental feature\n";
    stderr.end(warning);
    stdout.end(reported);
    const result = captured();
    assert.equal(result.output, warning + reported);
    return Promise.resolve({ code, ...result });
  }, files, unpackRoot(`cairn-${build}`));
  assert.equal(await cli(`cairn ${build}\n`), bin);
  assert.deepEqual(checked, [bin]);
  await assert.rejects(cli(`cairn ${"b".repeat(40)}`), /expected "cairn a{40}"/u);
  await assert.rejects(cli(`cairn ${build}\n`, 1), /Published CLI --version exited 1/u);
});

void test("a release download follows one redirect to a GitHub asset host and nothing else", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-download-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = `cairn-bootstrap-${build}.tar.gz`, key = `builds/${name}`, release = { build, downloads: RELEASE_DOWNLOADS };
  const files = new Map<string, Buffer | string>([[key, bundle], [`${key}.sha256`, `${sum(bundle)}  ${name}\n`]]);
  const moved = (location: string) => new Response(null, { status: 302, headers: { location } });
  const redirecting = (target: (file: string) => string, second?: () => Response): typeof fetch => (url, init) => {
    assert.equal(init?.redirect, "manual");
    const address = url as string;
    if (address.startsWith(`${RELEASE_DOWNLOADS}/`) || address.startsWith(`${selected.downloads}/`)) return Promise.resolve(moved(target(address.split("/").slice(-2).join("/"))));
    if (second) return Promise.resolve(second());
    const body = files.get(new URL(address).pathname.slice(1));
    return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body));
  };
  const assetHosts = ["release-assets.githubusercontent.com", "objects.githubusercontent.com"];
  const toAssets = (host: string) => redirecting(file => `https://${host}/${file}`);
  unpacked.length = 0;
  for (const host of assetHosts) {
    assert.equal(await fetchPublished("bootstrap", release, directory, toAssets(host), unpackRoot(`cairn-bootstrap-${build}`)), join(directory, `bootstrap-${build}`, `cairn-bootstrap-${build}`));
  }
  assert.deepEqual(unpacked, [bundle, bundle]);
  await assert.rejects(fetchPublished("bootstrap", release, directory, toAssets("assets.localhost")), new RegExp(`redirect refused: ${RELEASE_DOWNLOADS}/${key}.sha256 \\(HTTP 302\\)`, "u"));
  await assert.rejects(fetchPublished("bootstrap", release, directory, redirecting(file => `http://${assetHosts[0]}/${file}`)), /redirect refused/u);
  await assert.rejects(fetchPublished("bootstrap", selected, directory, toAssets(assetHosts[0]!)), new RegExp(`redirect refused: ${selected.downloads}/build-${build}/${name}.sha256`, "u"));
  await assert.rejects(fetchPublished("bootstrap", release, directory, redirecting(file => `https://${assetHosts[0]}/${file}`, () => moved(`https://${assetHosts[0]}/again`))),
    /redirected twice: .*\.sha256 \(HTTP 302\)/u);
});

void test("a build with three of its four files in the shared pre-release is read from its own release", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-download-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = `cairn-${build}.tar.gz`, bootstrap = `cairn-bootstrap-${build}.tar.gz`, asked: string[] = [];
  const shared = [runtime, `${runtime}.sha256`, bootstrap].map(name => `builds/${name}`);
  const request: typeof fetch = url => {
    const file = (url as string).slice(RELEASE_DOWNLOADS.length + 1), name = file.split("/")[1]!;
    asked.push(file);
    if (file.startsWith("builds/") && !shared.includes(file)) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(new Response(name.endsWith(".sha256") ? `${sum(bundle)}  ${name.slice(0, -7)}\n` : bundle));
  };
  for (const [kind, name] of [["runtime", runtime], ["bootstrap", bootstrap]] as const) {
    asked.length = 0;
    await fetchPublished(kind, { build, downloads: RELEASE_DOWNLOADS }, directory, request, unpackRoot(name.replace(".tar.gz", "")));
    assert.deepEqual(asked, [`builds/${bootstrap}.sha256`, `build-${build}/${name}.sha256`, `build-${build}/${name}`]);
  }
});
