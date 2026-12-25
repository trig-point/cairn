import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runInstall } from "./support/isolated-install-commands.mts";
import type { HostInstallRequest, MemberInstallContext } from "../src/install-shared-types.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { HERDR_RELEASE, HERDR_VERSION } from "../src/setup-tool-spec.ts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { windowsMember } from "./support/windows-member-fixture.mts";

const [major, minor, patch] = HERDR_RELEASE.split(".").map(Number) as [number, number, number];
const OTHER_VERSIONS = [["older", `herdr ${major}.${minor}.${patch - 1}`], ["newer", `herdr ${major}.${minor + 1}.0`]] as const;
const SKIP = { skip: process.platform === "win32" ? "both platforms are driven by fixtures on a POSIX host" : false };

for (const platform of ["darwin", "win32"] as const) for (const [age, running] of OTHER_VERSIONS) {
  void test(`a ${platform} member update leaves a managed Herdr that is ${age} than the pinned one running`, SKIP, async (testContext) => {
    const fixture = await memberFixture("darwin");
    testContext.after(() => fixture.close());
    fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
    const context: MemberInstallContext = platform === "win32" ? (await windowsMember(fixture)).context : fixture.context;
    const first = await runInstall(memberRequest, context);
    assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
    const herdrDefinitions = async () => Object.entries((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as { services: Record<string, { recorded: unknown }> }).services)
      .find(([label]) => label.toLowerCase().endsWith(".herdr"))![1].recorded;
    const before = await herdrDefinitions();
    // PATH now finds another copy, which must not be what the job is planned from.
    const elsewhere: MemberInstallContext = { ...context, herdrVersion: () => Promise.resolve(running), member: { ...context.member,
      resolveCli: (command) => command === "herdr" ? Promise.resolve({ found: true, command, directory: "/elsewhere" }) : context.member!.resolveCli!(command) } };
    fixture.output.length = 0;
    const second = await runInstall(memberRequest, elsewhere);
    assert.equal(second.status, "written", second.status === "refused" ? second.reason : "");
    assert.deepEqual(await herdrDefinitions(), before);
    assert.deepEqual(fixture.output.filter((line) => line.startsWith("Keeping the running")),
      [`Keeping the running ${running}; this update does not move it to ${HERDR_VERSION}.`]);
  });
}

void test("the Herdr that keeping an older one was looked at against is still the pinned one", SKIP, async (testContext) => {
  const fixture = await memberFixture("darwin");
  testContext.after(() => fixture.close());
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  assert.equal((await runInstall(memberRequest, fixture.context)).status, "written");
  const { connector: { daemon } } = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { daemon: { protocolVersion: number; forkCommit: string } } };
  assert.deepEqual([daemon.protocolVersion, daemon.forkCommit], [22, "cca4af8dfad1"],
    "The pinned Herdr protocol or source changed: look again at whether an update may keep an older running Herdr (recorded-herdr.ts).");
});

void test("a member update with --restart-herdr gets past a recorded program that is gone", SKIP, async (testContext) => {
  const fixture = await memberFixture("darwin");
  testContext.after(() => fixture.close());
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  assert.equal((await runInstall(memberRequest, fixture.context)).status, "written");
  const gone: MemberInstallContext = { ...fixture.context, herdrVersion: () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })) };
  const refused = await runInstall(memberRequest, gone);
  assert.match(refused.status === "refused" ? refused.reason : refused.status, /Put that file back, or run the same command again with --restart-herdr/u);
  const again = await runInstall({ ...memberRequest, restartHerdr: true }, gone);
  assert.equal(again.status, "written", again.status === "refused" ? again.reason : "");
});

void test("a host update leaves a managed Herdr of another version running, with no herdr on PATH", SKIP, async (testContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-kept-host-")));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository");
  await mkdir(repositoryRoot);
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment, host: { servicePrefix: "cairn-kept." } });
  const DOMAIN = ["example", "test"].join(".");
  const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`,
    corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
  const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };
  const first = await runInstall(request, fixture.context);
  assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
  const recordPath = resolveHostInstallPaths(environment, request.nodeId).recordPath;
  const herdrDefinitions = async () => (JSON.parse(await readFile(recordPath, "utf8")) as { services: Record<string, { recorded: unknown }> }).services["cairn-kept.herdr"]!.recorded;
  const before = await herdrDefinitions();
  const running = OTHER_VERSIONS[0][1];
  const host = fixture.context.host!;
  fixture.output.length = 0;
  const second = await runInstall(rerun, { ...fixture.context, herdrVersion: () => Promise.resolve(running), host: { ...host,
    resolveCli: (command) => command === "herdr" ? Promise.resolve({ found: false, command, absent: true, detail: "not on PATH" }) : host.resolveCli!(command) } });
  assert.equal(second.status, "written", second.status === "refused" ? second.reason : "");
  assert.deepEqual(await herdrDefinitions(), before);
  assert.deepEqual(fixture.output.filter((line) => line.startsWith("Keeping the running")),
    [`Keeping the running ${running}; this update does not move it to ${HERDR_VERSION}.`]);
});
