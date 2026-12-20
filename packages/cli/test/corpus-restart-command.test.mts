import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { tryTakeRunLock } from "@cairn/host-service";
import { runMcpCommand } from "../src/mcp-command.ts";
import { muxInstallLockPath, takeMuxInstallLock } from "../src/mcp-mux-runtime.ts";
import { launchFixture } from "./support/corpus-launch-fixture.mts";
import { windowsLaunchHome } from "./support/corpus-launch-windows-home.mts";
import { assertPrivateFixture } from "../../../test-support/private-directory.mts";

void test("Windows launch HOME retries a transient rename EPERM", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "launch-home-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let attempts = 0;
  const fixture = await windowsLaunchHome(root, 19, async (source, destination) => {
    if (++attempts === 1) throw Object.assign(new Error("transient rename EPERM"), { code: "EPERM" });
    await rename(source, destination);
  });
  assert.equal(attempts, 2);
  await assertPrivateFixture(fixture.home, "directory");
  await fixture.cleanup();
  assert.deepEqual(await readdir(root), []);
});

const flags = ["--repository", "/release", "--expected-bundle", "server-abc1234-20261020T100000000Z.mjs"];
void test("R4 a publication lock held elsewhere, or a lock that is not the installation's, is exit 4 (red: the installation's own lock proceeds past the lock check)", async () => {
  const fixture = await launchFixture();
  try {
    const context = { environment: fixture.inputs.environment, platform: "darwin" as const, architecture: "arm64" };
    const progress: string[] = [];
    const warnings: string[] = []; const hooks = { ...context, progress: { isTerminal: false, write: (text: string) => { progress.push(text); } }, print: () => undefined, warn: (line: string) => { warnings.push(line); } };
    assert.equal(await runMcpCommand([], hooks), 2);
    assert.equal(await runMcpCommand(["restart-corpus"], hooks), 2);
    assert.equal(progress.length, 0);
    const lockPath = muxInstallLockPath(context); await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
    await chmod(dirname(lockPath), 0o700); await writeFile(lockPath, "", { mode: 0o600, flag: "wx" });
    const holder = await takeMuxInstallLock(context);
    try { assert.equal(await runMcpCommand(["restart-corpus", ...flags], hooks), 4); } finally { holder.release(); }
    assert.equal(await runMcpCommand(["restart-corpus", ...flags], hooks), 1); assert.match(warnings.at(-1) ?? "", /stable release slot/u);
    assert.ok(progress.includes("cairn: Checking corpus launch: done\n"));
    const stdout: string[] = [];
    assert.equal(await runMcpCommand(["restart-corpus", ...flags, "--json"], { ...hooks,
      print: line => { stdout.push(line); }, progress: { isTerminal: true, write: text => { if (text === "\n") throw new Error("stderr closed"); } } }), 1);
    assert.deepEqual(stdout, []);
    const foreign = await tryTakeRunLock(`${muxInstallLockPath(context)}.foreign`);
    assert.equal(foreign.kind, "held");
    if (foreign.kind === "held") {
      try { assert.equal(await runMcpCommand(["restart-corpus", ...flags], { ...hooks, publicationLock: foreign.lock }), 4); } finally { foreign.lock.release(); }
    }
  } finally { await fixture.cleanup(); }
});
