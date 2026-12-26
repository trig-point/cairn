#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keepInstallBuild } from "../ci/keep-install-build.mts";
import { RELEASE_ASSET_HOSTS } from "../packages/journeys/support/install-download.mts";
import { RELEASE_DOWNLOADS } from "./archive-names.mts";

const build = "e".repeat(40), environment = { CAIRN_INSTALL_BUILD: build, CAIRN_INSTALL_DOWNLOADS: RELEASE_DOWNLOADS };
const names = [`cairn-${build}.tar.gz`, `cairn-bootstrap-${build}.tar.gz`];
const line = (bytes: Buffer, name: string) => `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`;
const published = () => Object.fromEntries(names.flatMap(name => {
  const bytes = Buffer.from(`bytes of ${name}`);
  return [[name, bytes], [`${name}.sha256`, Buffer.from(line(bytes, name))]];
}));

/** Serves each file behind one redirect to the release asset host, as GitHub Releases does. */
function releases(files: Record<string, Buffer>, place = "builds"): typeof fetch {
  return url => {
    const address = url as string, prefix = `${RELEASE_DOWNLOADS}/${place}/`;
    if (address.startsWith(prefix)) return Promise.resolve(new Response(null, { status: 302, headers: { location: `https://${RELEASE_ASSET_HOSTS[0]}/${address.slice(prefix.length)}` } }));
    const body = files[new URL(address).pathname.slice(1)];
    return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body));
  };
}

void test("the tested build's two archives and checksums are kept flat after each checksum matches", async context => {
  const root = await mkdtemp(join(tmpdir(), "keep-install-build-")), directory = join(root, "kept");
  context.after(() => rm(root, { recursive: true, force: true }));
  const files = published();
  for (const place of ["builds", `build-${build}`]) {
    assert.deepEqual(await keepInstallBuild(environment, directory, releases(files, place)), Object.keys(files), place);
    assert.deepEqual((await readdir(directory)).sort(), Object.keys(files).sort());
    for (const [name, bytes] of Object.entries(files)) assert.deepEqual(await readFile(join(directory, name)), bytes);
    await rm(directory, { recursive: true });
  }
});

void test("a checksum mismatch, a misnamed checksum or a missing file fails and leaves no output directory", async context => {
  const root = await mkdtemp(join(tmpdir(), "keep-install-build-")), directory = join(root, "kept");
  context.after(() => rm(root, { recursive: true, force: true }));
  const bootstrap = names[1]!;
  for (const [change, refused] of [
    [(files: Record<string, Buffer>) => { files[bootstrap] = Buffer.from("tampered"); }, /checksum failed for cairn-bootstrap-e{40}\.tar\.gz/u],
    [(files: Record<string, Buffer>) => { files[`${bootstrap}.sha256`] = Buffer.from(line(files[bootstrap]!, names[0]!)); }, /malformed or names another file/u],
    [(files: Record<string, Buffer>) => { delete files[bootstrap]; }, /download failed: .*cairn-bootstrap-e{40}\.tar\.gz \(HTTP 404\)/u],
  ] as const) {
    const files = published();
    change(files);
    await assert.rejects(keepInstallBuild(environment, directory, releases(files)), refused);
    assert.deepEqual(await readdir(root), []);
  }
});
