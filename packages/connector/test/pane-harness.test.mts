import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";

import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { HarnessProbe } from "../src/harness-versions.ts";
import { readAgentVersion, readExecutableVersion } from "../src/launch-models.ts";
import { paneHarnessCommand, readPaneHarness, writePaneHarness } from "../src/pane-harness.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

async function folders(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn pane harness "));
  context.after(() => rm(root, { recursive: true, force: true }));
  const [pane, service, probe] = [join(root, "pane bin"), join(root, "service bin"), join(root, "probe")];
  await Promise.all([mkdir(pane), mkdir(service), mkdir(probe)]);
  return { root, pane, service, probe };
}

async function fakeCli(directory: string, name: string, output: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
  await chmod(path, 0o755);
  return path;
}

/** Runs the generated shell half as a pane would, without the user's own zsh startup files. */
async function runShellHalf(shell: string, probe: string, panePath: string, signal: AbortSignal): Promise<void> {
  const ran = await systemGitRunner({ ...process.env, PATH: panePath, ZDOTDIR: probe }, shell)(probe, ["-c", paneHarnessCommand(probe)], signal);
  assert.ok(ran.ok, ran.ok ? undefined : ran.detail);
}

const posixShells = ["sh", "bash", "zsh"].map(name => ({
  name, path: (process.env.PATH ?? "").split(delimiter).map(directory => join(directory, name)).find(existsSync),
}));

for (const shell of posixShells) {
  void test(`a pane and service PATH that disagree report the pane copy as primary and the service copy as an alternate, in ${shell.name}`, {
    skip: process.platform === "win32" || shell.path === undefined ? "needs a POSIX shell" : false, timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    const { pane, service, probe } = await folders(context);
    const paneClaude = await fakeCli(pane, "claude", "2.1.300 (Claude Code)");
    const paneCodex = await fakeCli(pane, "codex", "codex-cli 0.180.0");
    const serviceClaude = await fakeCli(service, "claude", "2.1.200 (Claude Code)");
    const serviceCodex = await fakeCli(service, "codex", "codex-cli 0.170.0");
    const paneAgy = await fakeCli(pane, "agy", "1.6.1");
    const serviceAgy = await fakeCli(service, "agy", "1.5.0");
    const panePath = `${pane}:/usr/bin:/bin`;
    const serviceEnvironment = { ...process.env, PATH: `${service}:/usr/bin:/bin` };
    await runShellHalf(shell.path!, probe, panePath, context.signal);
    await writePaneHarness(probe, panePath, () => undefined);
    const harness = new HarnessProbe({
      moduleDirectory: probe, releaseBuild: "unknown", claudeHome: join(probe, ".claude"), codexHome: join(probe, ".codex"), agentConfigOutcomeFile: join(probe, "outcome.json"),
      routeSources: () => ({ claude: { kind: "none" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } }),
      readVersion: (kind, signal) => readAgentVersion(kind, { env: serviceEnvironment, signal }),
      serviceEnvironment, onDiagnostic: () => undefined,
    });
    const reading = readPaneHarness(probe);
    assert.ok(reading);
    harness.acceptPaneReading(reading);
    await harness.refresh();
    const report = harness.sample();
    assert.deepEqual([report?.claudeCode, report?.codex], [
      { status: "read", value: { version: "2.1.300" }, source: "pane", path: paneClaude,
        alternates: [{ path: serviceClaude, origin: "service", version: { status: "read", value: { version: "2.1.200" } } }] },
      { status: "read", value: { version: "0.180.0" }, source: "pane", path: paneCodex,
        alternates: [{ path: serviceCodex, origin: "service", version: { status: "read", value: { version: "0.170.0" } } }] },
    ]);
    assert.deepEqual(report?.agy, { status: "read", value: { version: "1.6.1" }, source: "pane", path: paneAgy,
      alternates: [{ path: serviceAgy, origin: "service", version: { status: "read", value: { version: "1.5.0" } } }] });
  });
}

void test("the pane helper writes every primary before any alternate runs, and a hung copy times out alone", {
  skip: process.platform === "win32" ? "POSIX pane helper" : false, timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { pane, service, probe } = await folders(context);
  await fakeCli(pane, "muse", "muse 1.2.3");
  const hung = join(service, "muse");
  await writeFile(hung, "#!/bin/sh\nexec sleep 600\n");
  await chmod(hung, 0o755);
  const order: string[] = [];
  await runShellHalf("/bin/sh", probe, `${pane}:${service}`, context.signal);
  await writePaneHarness(probe, `${pane}:${service}`, () => order.push(`committed ${String(existsSync(join(probe, "primary.json")))}`),
    async (path, environment, signal) => {
      order.push(path === hung ? "alternate" : "primary");
      return await readExecutableVersion(path, { env: environment, deadlineMs: path === hung ? 50 : 10_000, signal });
    });
  assert.deepEqual(order, ["primary", "committed true", "alternate"]);
  assert.deepEqual(readPaneHarness(probe)?.clis.muse, {
    primary: { kind: "file", path: join(pane, "muse"), identity: realpathSync(join(pane, "muse")), version: { status: "read", value: { version: "1.2.3" } } },
    alternates: { copies: [{ path: hung, identity: realpathSync(hung), version: { status: "unknown", reason: "timed-out" } }], total: 1 },
  });
  assert.equal((JSON.parse(await readFile(join(probe, "primary.json"), "utf8")) as { path: string }).path, `${pane}:${service}`);
});
