import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { execFileAsync } from "./support/command-launch.mts";

const appRoot = resolve(import.meta.dirname, "..");
const productionTokenSentinel = ["cairn", "sentinel", "fixround1"].join("-").toUpperCase();

void test("production assets exclude the developer token sentinel", async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), "cairn-web-production-token-"));

  try {
    const buildResult = await execFileAsync(
      "pnpm",
      ["exec", "vite", "build", "--outDir", outputDirectory],
      {
        cwd: appRoot,
        env: { ...process.env, VITE_CAIRN_TOKEN: productionTokenSentinel },
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const buildOutput = `${buildResult.stdout}${buildResult.stderr}`;
    assert.match(buildOutput, /built in/u);

    const outputFiles = await listFiles(outputDirectory);
    const sentinelFiles: string[] = [];
    for (const outputFile of outputFiles) {
      const outputContent = await readFile(outputFile, "utf8");
      if (outputContent.includes(productionTokenSentinel)) {
        sentinelFiles.push(outputFile);
      }
    }

    assert.deepEqual(sentinelFiles, []);
    console.log(`production token gate passed: files=${outputFiles.length} sentinel=absent`);
  } finally {
    await rm(outputDirectory, { force: true, recursive: true });
  }
});

async function listFiles(directoryPath: string): Promise<string[]> {
  const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
  const filePaths: string[] = [];
  for (const directoryEntry of directoryEntries) {
    const entryPath = join(directoryPath, directoryEntry.name);
    if (directoryEntry.isDirectory()) {
      filePaths.push(...await listFiles(entryPath));
    } else if (directoryEntry.isFile()) {
      filePaths.push(entryPath);
    }
  }
  return filePaths;
}
