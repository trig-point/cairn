#!/usr/bin/env node
// Keeps the exact archives an Install run tested, verified against their checksums, so the run can upload them.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fetchPublishedFile, publishedBuild, publishedDigest } from "../packages/journeys/support/install-download.mts";
import { bootstrapKeys, buildPlace, publicKeys } from "../scripts/archive-names.mts";
import { isMainModule } from "../scripts/main-module.mts";

async function download(url: string, request: typeof fetch): Promise<Buffer> {
  const response = await fetchPublishedFile(url, request);
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Install build download failed: ${url} (HTTP ${response.status})`); }
  return Buffer.from(await response.arrayBuffer());
}

/** Writes the build's runtime and bootstrap archives and their `.sha256` files flat into `directory`, which must not exist yet. */
export async function keepInstallBuild(environment: NodeJS.ProcessEnv, directory: string, request: typeof fetch = fetch): Promise<string[]> {
  const selected = publishedBuild(environment);
  const place = buildPlace(selected.downloads, selected.build);
  await mkdir(directory);
  try {
    const kept: string[] = [];
    for (const keys of [publicKeys(selected.build, place), bootstrapKeys(selected.build, place)]) {
      const name = basename(keys.archive), checksumUrl = `${selected.downloads}/${keys.checksum}`;
      const checksum = await download(checksumUrl, request);
      const expected = publishedDigest(checksum.toString("utf8"), name, checksumUrl);
      const archive = await download(`${selected.downloads}/${keys.archive}`, request);
      const actual = createHash("sha256").update(archive).digest("hex");
      if (actual !== expected) throw new Error(`Install build checksum failed for ${name}: expected ${expected}, got ${actual}`);
      await writeFile(join(directory, name), archive, { flag: "wx" });
      await writeFile(join(directory, basename(keys.checksum)), checksum, { flag: "wx" });
      kept.push(name, basename(keys.checksum));
    }
    return kept;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) throw new Error("Usage: keep-install-build.mts <output directory>");
  for (const name of await keepInstallBuild(process.env, directory)) console.log(`Kept ${name}`);
}
