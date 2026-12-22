import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { assertPackageStylesBuilt, assertWebStaticBuild } from "./assert-web-static-build.mts";

function withTemporaryBuildOutput(callback: (buildOutputPath: string) => void): void {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "cairn-static-build-"));
  try {
    callback(temporaryRoot);
  } finally {
    rmSync(temporaryRoot, { force: true, recursive: true });
  }
}

void test("accepts non-empty static assets", () => {
  withTemporaryBuildOutput((buildOutputPath) => {
    writeFileSync(join(buildOutputPath, "index.html"), "<!doctype html>");
    assert.doesNotThrow(() => assertWebStaticBuild(buildOutputPath));
  });
});

void test("rejects a synthetic server entry", () => {
  withTemporaryBuildOutput((buildOutputPath) => {
    const serverEntryPath = join(buildOutputPath, "server");
    mkdirSync(serverEntryPath);
    writeFileSync(join(serverEntryPath, "index.mjs"), "export function start() {};");
    assert.throws(
      () => assertWebStaticBuild(buildOutputPath),
      /server entry path found: server\/index\.mjs/u,
    );
  });
});

void test("CAI-5410: rejects tracked work sample data in a production chunk", () => {
  withTemporaryBuildOutput((buildOutputPath) => {
    mkdirSync(join(buildOutputPath, "assets"));
    writeFileSync(join(buildOutputPath, "assets/index-sample.js"), 'const workspace = "cairn-tracked-work-sample";');
    assert.throws(() => assertWebStaticBuild(buildOutputPath), /tracked work sample data found: assets\/index-sample\.js/u);
  });
});

void test("requires the Chat View package's classes in the built styles", () => {
  withTemporaryBuildOutput((buildOutputPath) => {
    const styles = join(buildOutputPath, "index.css");
    writeFileSync(styles, ".border-border{border-color:var(--color-border)}");
    assert.throws(() => assertPackageStylesBuilt(buildOutputPath), /@source line/u);
    writeFileSync(styles, ".\\!border-transparent{border-color:#0000!important}");
    assert.doesNotThrow(() => assertPackageStylesBuilt(buildOutputPath));
  });
});
