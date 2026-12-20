import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { corpusSyncJobSchema, equalCorpusSyncFileIdentity, parseCorpusSyncRecord } from "../src/corpus-sync.ts";

const identity = { nodeId: "scratch", jobId: "da39fd7d-8f8f-4f96-aa47-65e71cb8205d", host: "scratch", root: "/scratch/corpus", remote: "/scratch/remote", metadata: "/scratch/corpus/.git" };
const job = {
  version: 1, identity, configPath: "/scratch/config.json", publisherConfigPath: "/scratch/publisher.json",
  home: "/scratch/home", stateDirectory: "/scratch/state", keyPath: "/scratch/key", knownHostsPath: "/scratch/known-hosts",
  nodeProgram: "/usr/bin/node", cliPath: "/scratch/cli", gitProgram: "/usr/bin/git", sshProgram: "/usr/bin/ssh",
  pathEnvironment: "/usr/bin", scratchDirectory: "/scratch/tmp", rootIdentity: { volume: "1", fileId: "2" },
  metadataIdentity: { volume: "1", fileId: "3" }, intervalSeconds: 60, deadlineMilliseconds: 900,
  service: { kind: "launchd", label: "com.cairn.corpus-sync" }, scratch: null,
  normalization: "git-text-eol-v1", author: "cairn-corpus-sync", email: "cairn-corpus-sync@localhost",
} as const;

void describe("the publication check's job record", () => {
  void it("compares file identities field by field, independently of property order", () => {
    assert.equal(equalCorpusSyncFileIdentity({ volume: "1", fileId: "2" }, { fileId: "2", volume: "1" }), true);
    assert.equal(equalCorpusSyncFileIdentity({ volume: "1", fileId: "2" }, { volume: "3", fileId: "2" }), false);
    assert.equal(equalCorpusSyncFileIdentity({ volume: "1", fileId: "2" }, { volume: "1", fileId: "3" }), false);
  });

  void it("rejects empty, malformed, oversized and foreign-version job records and bounds the ready ceiling", () => {
    assert.deepEqual(parseCorpusSyncRecord(JSON.stringify(job), corpusSyncJobSchema), job);
    for (const invalid of ["", "{", "null", "{}", JSON.stringify({ ...job, version: 2 }), JSON.stringify({ ...job, root: "/secret" }), " ".repeat(65_537)]) {
      assert.throws(() => parseCorpusSyncRecord(invalid, corpusSyncJobSchema));
    }
    assert.equal(corpusSyncJobSchema.parse({ ...job, readyCeilingMilliseconds: 60_000 }).readyCeilingMilliseconds, 60_000);
    for (const readyCeilingMilliseconds of [null, "", "60000", 0, -1, 1.5, 900_001]) {
      assert.equal(corpusSyncJobSchema.safeParse({ ...job, readyCeilingMilliseconds }).success, false);
    }
  });
});
