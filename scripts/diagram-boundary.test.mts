import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { cruise, type IConfiguration, type ICruiseResult } from "dependency-cruiser";

const require = createRequire(import.meta.url);
const config = require("../.dependency-cruiser.cjs") as IConfiguration;
const installedElk = realpathSync(join(dirname(require.resolve("../apps/web/package.json")), "node_modules/elkjs"));

/** Cruises a throwaway web source tree (paths under apps/web/src) with the repository's real rules and returns the error findings. */
async function diagramErrors(files: Record<string, string>): Promise<{ from: string; to: string; rule: string }[]> {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "cairn-diagram-boundary-")));
  try {
    mkdirSync(join(tree, "node_modules"));
    symlinkSync(installedElk, join(tree, "node_modules/elkjs"));
    for (const [path, source] of Object.entries({ "shared/diagram/DiagramCanvas.tsx": "export const canvas = 1;\n", ...files })) {
      mkdirSync(dirname(join(tree, "apps/web/src", path)), { recursive: true });
      writeFileSync(join(tree, "apps/web/src", path), source);
    }
    const result = await cruise(["apps/web/src"], { ...config.options, baseDir: tree, ruleSet: { forbidden: config.forbidden ?? [] }, validate: true, outputType: "json" });
    const report = JSON.parse(result.output as string) as ICruiseResult;
    assert.ok(report.modules.some((module) => module.source.endsWith("diagram/DiagramCanvas.tsx")), "the fixture tree was not cruised");
    return report.summary.violations.filter((violation) => violation.rule.severity === "error")
      .map((violation) => ({ from: violation.from, to: violation.to.replace(/^.*node_modules\/elkjs\//u, "elkjs/"), rule: violation.rule.name }));
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

const lazyEntry = 'export const load = () => import("./DiagramCanvas.tsx");\n';

void test("the diagram rules reject a static canvas import from the eager status line and accept the entry's lazy import", async () => {
  assert.deepEqual(await diagramErrors({ "shared/diagram/status.tsx": 'import "./DiagramCanvas.tsx";\nexport const status = 1;\n' }), [
    { from: "apps/web/src/shared/diagram/status.tsx", to: "apps/web/src/shared/diagram/DiagramCanvas.tsx", rule: "diagram-entry-stays-lazy" },
  ]);
  assert.deepEqual(await diagramErrors({ "shared/diagram/index.tsx": lazyEntry, "shared/diagram/status.tsx": "export const status = 1;\n" }), []);
});

void test("the diagram rules reject a diagram file imported from outside the folder and accept the public entry", async () => {
  assert.deepEqual(await diagramErrors({ "features/map/Map.tsx": 'import "../../shared/diagram/DiagramCanvas.tsx";\n' }), [
    { from: "apps/web/src/features/map/Map.tsx", to: "apps/web/src/shared/diagram/DiagramCanvas.tsx", rule: "diagram-stays-lazy" },
  ]);
  assert.deepEqual(await diagramErrors({ "features/map/Map.tsx": 'import "../../shared/diagram/index.tsx";\n', "shared/diagram/index.tsx": lazyEntry }), []);
});

void test("the diagram rules reject ELK's main-thread bundle and accept its worker client", async () => {
  assert.deepEqual(await diagramErrors({ "shared/diagram/layout-client.ts": 'import "elkjs/lib/elk.bundled.js";\n' }), [
    { from: "apps/web/src/shared/diagram/layout-client.ts", to: "elkjs/lib/elk.bundled.js", rule: "diagram-elk-in-worker" },
  ]);
  assert.deepEqual(await diagramErrors({ "shared/diagram/layout-client.ts": 'import "elkjs/lib/elk-api.js";\n' }), []);
});
