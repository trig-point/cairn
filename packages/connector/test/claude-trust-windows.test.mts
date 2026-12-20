import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeTrustEntry } from "../src/trust/claude-trust.ts";

async function fixture(contents: string) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-windows-trust-"));
  const path = join(directory, "synthetic-config.json");
  await writeFile(path, contents);
  return { path, cleanup: async () => { await rm(directory, { recursive: true, force: true }); } };
}

void test("Windows seeds the forward-slash project key Claude Code reads", async () => {
  const sandbox = await fixture("{}");
  try {
    const keys: string[] = [];
    assert.equal(await writeTrustEntry(sandbox.path, "C:\\work\\Example\\fresh", "win32", false, (item) => { keys.push(item.key); return Promise.resolve(); }), "seeded");
    assert.deepEqual(JSON.parse(await readFile(sandbox.path, "utf8")), {
      projects: { "C:/work/Example/fresh": { hasTrustDialogAccepted: true } },
    });
    assert.deepEqual(keys, ["C:/work/Example/fresh"], "CAI-3250 case 14: the receipt records the forward-slash key it wrote");
  } finally { await sandbox.cleanup(); }
});

void test("Windows does not mistake a legacy separator or case alias for the lookup key", async () => {
  for (const alias of ["C:\\work\\Example\\fresh", "c:/work/example/fresh"]) {
    const existing = { numStartups: 7, projects: { [alias]: { hasTrustDialogAccepted: true, lastCost: 2 } } };
    const sandbox = await fixture(JSON.stringify(existing));
    try {
      assert.equal(await writeTrustEntry(sandbox.path, "C:\\work\\Example\\fresh", "win32"), "seeded");
      assert.deepEqual(JSON.parse(await readFile(sandbox.path, "utf8")), {
        numStartups: 7,
        projects: { ...existing.projects, "C:/work/Example/fresh": { hasTrustDialogAccepted: true } },
      });
    } finally { await sandbox.cleanup(); }
  }
});

void test("Windows preserves the exact entry's other fields and then skips rewriting it", async () => {
  const existing = { projects: { "C:/work/Example/fresh": { hasTrustDialogAccepted: false, allowedTools: ["Read"] } } };
  const sandbox = await fixture(JSON.stringify(existing));
  try {
    assert.equal(await writeTrustEntry(sandbox.path, "C:\\work\\Example\\fresh", "win32"), "seeded");
    const contents = await readFile(sandbox.path, "utf8");
    assert.deepEqual(JSON.parse(contents), {
      projects: { "C:/work/Example/fresh": { hasTrustDialogAccepted: true, allowedTools: ["Read"] } },
    });
    assert.equal(await writeTrustEntry(sandbox.path, "C:/work/Example/fresh", "win32"), "already-trusted");
    assert.equal(await readFile(sandbox.path, "utf8"), contents);
  } finally { await sandbox.cleanup(); }
});
