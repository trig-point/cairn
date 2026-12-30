import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { deploy, runDir, sha256, type Go, type Paths } from "../host-deploy-runner.mts";
import { readTestTimeout } from "../run-package-tests.mts";

export async function assertWindowsUpdateChildRelay(context: TestContext): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-update-child-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const paths: Paths = {
    profile: root, root, owned: join(root, "private"), runner: join(root, "runner.mts"),
    go: join(root, "go.json"), claims: join(root, "claims"),
    receipts: { run: join(root, "receipts"), dry: join(root, "receipts-dry") },
  };
  const go: Go = {
    mode: "run", track: "cairn", nodeId: "relay-fixture", issuedAt: "", notAfter: "",
    target: { sha: "a".repeat(40), stage: "target", archiveSha256: "b".repeat(64) },
    rollback: { sha: "c".repeat(40), stage: "rollback", archiveSha256: "d".repeat(64) },
    runnerSha256: "e".repeat(64), allow: [], expectedTasks: [],
  };
  const checked = { managedHerdr: "herdr", configPath: join(root, "config.json"), archiveBytes: Buffer.alloc(0), readAgents: () => Promise.resolve([]) };
  const hangCeiling = readTestTimeout(undefined, "hangCeilingMs");
  const code = 7;
  const runInstaller = async (stream: "stdout" | "stderr", output: string): Promise<string> => {
    const script = `process.exitCode = ${String(code)}; process.${stream}.write(${JSON.stringify(output)});`;
    const digest = sha256(Buffer.from(script));
    const bin = join(root, `${stream}.cjs`);
    const log = join(paths.owned, `${digest}.install.log`);
    const receipt: Record<string, unknown> = {};
    await mkdir(runDir(paths, digest), { recursive: true });
    await writeFile(bin, script);
    await assert.rejects(deploy({
      paths, digest, go, receipt, recoverable: true, left: (ceiling) => Math.min(ceiling, hangCeiling),
      step: (name) => assert.equal(name, "install"),
    }, checked, bin, root), { message: `install exited ${String(code)}` });
    assert.deepEqual(receipt.install, { code, timedOut: false, log });
    return readFile(log, "utf8");
  };

  const json = { skipped: ["cairn.tunnel"] };
  assert.deepEqual(JSON.parse(await runInstaller("stdout", JSON.stringify(json) + "\n")) as unknown, json);
  const stderr = "Error: child diagnostic\n";
  assert.equal(await runInstaller("stderr", stderr), stderr);
}
