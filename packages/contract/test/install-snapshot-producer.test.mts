import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSnapshotProducerInvocation, LEGACY_SNAPSHOT_PRODUCER_LABEL,
  resolveSnapshotProducerPaths, SNAPSHOT_PRODUCER_LABEL, SNAPSHOT_PRODUCER_TEMPLATE,
} from "../src/install-config.ts";

// CAI-2830: written out by hand, so a label that drifts from the installer's prefix, or loses its legacy name, fails here.
void test("macOS job labels follow the installer's cairn. prefix and keep only the legacy names for recognition", () => {
  assert.equal(SNAPSHOT_PRODUCER_LABEL, "cairn.corpus-snapshot");
  assert.equal(LEGACY_SNAPSHOT_PRODUCER_LABEL, "com.aidb.corpus.install");
  assert.equal(SNAPSHOT_PRODUCER_TEMPLATE, "launchagents/cairn.corpus-snapshot.plist");
  const paths = resolveSnapshotProducerPaths({ home: "/scratch/fixture", publisherConfigPath: "/scratch/fixture/.config/aidb-corpus/config.json" }, "darwin");
  assert.equal(paths.savedPlist, "/scratch/fixture/Library/LaunchAgents/cairn.corpus-snapshot.plist");
  assert.equal(paths.legacySavedPlist, "/scratch/fixture/Library/LaunchAgents/com.aidb.corpus.install.plist");
});

for (const platform of ["darwin", "win32"] as const) {
  void test(`producer invocation takes explicit ${platform} paths, owner and saved cadence`, () => {
    const home = platform === "win32" ? "C:\\scratch\\fixture" : "/scratch/fixture";
    const node = platform === "win32" ? "C:\\runtime\\node.exe" : "/runtime/node";
    const publisherConfigPath = platform === "win32" ? "C:\\scratch\\fixture\\.config\\aidb-corpus\\config.json" : "/scratch/fixture/.config/aidb-corpus/config.json";
    const installer = platform === "win32" ? "C:\\scratch\\fixture\\.config\\aidb-corpus\\bin\\install.mts" : "/scratch/fixture/.config/aidb-corpus/bin/install.mts";
    assert.deepEqual(buildSnapshotProducerInvocation({ platform, home, node, publisherConfigPath, owner: "fixture-owner", fetchIntervalMinutes: 7, freshnessWindowMinutes: 31 }), {
      platform, executable: node, argv: [installer], scriptArguments: [], home,
      unsetEnvironment: ["AIDB_CORPUS_CONFIG"], owner: "fixture-owner", intervalSeconds: 420, freshnessWindowMinutes: 31,
    });
  });
}
