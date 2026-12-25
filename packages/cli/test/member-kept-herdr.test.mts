import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInstall } from "./support/isolated-install-commands.mts";
import type { MemberInstallContext } from "../src/install-shared-types.ts";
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
