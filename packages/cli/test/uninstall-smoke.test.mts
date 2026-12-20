import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { runInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { discoverLaunchdLabels, runLaunchdListing } from "../src/uninstall-services.ts";
import { assertNoListeners, runSmokeTool } from "../smoke/install-host-helpers.mts";

// This smoke drives the real launchctl, which the package test script's process guard refuses (CAI-3172). Run it on its
// own from packages/cli, where no guard loads: CAIRN_UNINSTALL_SMOKE_PARENT=<folder> node --test test/uninstall-smoke.test.mts
const scratchParent = process.env.CAIRN_UNINSTALL_SMOKE_PARENT;
void test("T7 real macOS boundary: host install, uninstall, and fresh install in the same scratch HOME", { skip: scratchParent === undefined }, async () => {
  assert.equal(process.platform, "darwin");
  assert.equal(process.version, "v22.23.4");
  assert.ok(scratchParent);
  assertNoListeners(await runSmokeTool("lsof", ["-nP", "-iTCP:8420", "-iTCP:8422", "-sTCP:LISTEN"]));
  const root = await mkdtemp(join(await realpath(scratchParent), "cai2059-"));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH };
  const agentsDirectory = join(root, "agents");
  const prefix = `cairn-smoke-2059.${process.pid}.`;
  const paths = resolveHostInstallPaths(environment, "uninstall-smoke");
  const actual = createLaunchdServiceManager({ agentsDirectory });
  const targets = new Map<string, ServiceTarget>();
  function qualify(target: ServiceTarget): void {
    const name = serviceName(target);
    assert.ok(name.startsWith(prefix), `unsafe smoke service ${name}`);
    targets.set(name, target);
  }
  const manager: ServiceManager = {
    render: (spec) => { qualify(spec.target); return actual.render(spec); },
    inspect: (target) => { qualify(target); return actual.inspect(target); },
    register: (spec) => { qualify(spec.target); return actual.register(spec); },
    replace: (spec) => { qualify(spec.target); return actual.replace(spec); },
    remove: (target) => { qualify(target); return actual.remove(target); },
    start: (target, expected) => { qualify(target); return actual.start(target, expected); },
  };
  const output: string[] = [];
  const print = (line: string) => { output.push(line); process.stdout.write(`${line}\n`); };
  const domain = ["example", "test"].join(".");
  const request = { role: "host" as const, nodeId: "uninstall-smoke", overwrite: false, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/smoke-corpus.git`, reviewResearchHost: "chosen-research" };
  const context = {
    environment, platform: process.platform, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), runningNodeVersion: process.version,
    host: { manager, servicePrefix: prefix }, stdoutIsTerminal: false, docker: ABSENT_DOCKER,
    print: (line: string) => { if (!line.startsWith("Sidecar passphrase: ")) print(line); }, warn: print,
  };
  print(`Scratch root ${root}; services ${prefix}; agents ${agentsDirectory}`);
  try {
    const installed = await runInstall(request, context);
    print(`Initial install: ${JSON.stringify(installed)}`);
    assert.equal(installed.status, "written");
    const snapshot = join(paths.corpusHome, "snapshots", "a".repeat(40));
    const lease = join(paths.corpusHome, "leases", "a".repeat(40));
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(snapshot, "document.md"), "scratch snapshot\n");
    await mkdir(lease, { recursive: true });
    await writeFile(join(lease, "reader"), "");
    assert.equal(await runUninstallCommand(["--yes"], { discoverLaunchdLabels: (prefix) => discoverLaunchdLabels(prefix, runLaunchdListing), docker: ABSENT_DOCKER, environment, platform: process.platform, manager, agentsDirectory, print }), 0, output.join("\n"));
    assert.ok(targets.size > 0);
    for (const [name, target] of targets) {
      assert.equal((await actual.inspect(target)).status, "absent");
      const result = await runSmokeTool("launchctl", ["print", `gui/${process.getuid!()}/${name}`]);
      print(`launchctl print gui/${process.getuid!()}/${name}: exit=${result.exitCode}\n${result.stdout}${result.stderr}`);
      assert.notEqual(result.exitCode, 0);
      assert.match(result.stderr, /Could not find service/u);
    }
    for (const directory of [dirname(paths.configPath), paths.cairnState, paths.corpusHome, agentsDirectory]) {
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
      print(`DIRECTORY ${directory}: ${names === undefined ? "absent" : JSON.stringify(names.sort())}`);
    }
    // CAI-3156: nothing Cairn wrote remains in its config folder.
    assert.equal(await readdir(dirname(paths.configPath)).catch(() => undefined), undefined);
    const reinstalled = await runInstall(request, context);
    print(`Fresh install in same HOME: ${JSON.stringify(reinstalled)}`);
    assert.equal(reinstalled.status, "written");
    for (const target of targets.values()) assert.equal((await actual.inspect(target)).status, "present");
    assert.equal(await runUninstallCommand(["--yes"], { discoverLaunchdLabels: (prefix) => discoverLaunchdLabels(prefix, runLaunchdListing), docker: ABSENT_DOCKER, environment, platform: process.platform, manager, agentsDirectory, print }), 0);
  } finally {
    for (const target of targets.values()) {
      const state = await actual.inspect(target);
      if (state.status === "absent") continue;
      assert.equal((await manager.remove(target)).outcome, "removed");
    }
    print(`Scratch retained at ${root}; every smoke service removed.`);
  }
});
