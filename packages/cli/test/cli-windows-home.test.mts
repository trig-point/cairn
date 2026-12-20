import assert from "node:assert/strict";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";
import { runUninstallCommand } from "../src/uninstall.ts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { EMPTY_USER_PATH } from "./support/isolated-install-commands.mts";

const HOME_ERROR = "Cannot resolve the home directory";

type Profile = Readonly<{ root: string; profile: string; environment: NodeJS.ProcessEnv }>;

/** A desktop session's environment: USERPROFILE and LOCALAPPDATA, no HOME; the XDG roots keep every read inside the scratch folder. */
async function desktopProfile(body: (fixture: Profile) => Promise<void>): Promise<void> {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cairn-desktop-home-"));
  try {
    const profile = join(root, "profile");
    await mkdir(join(profile, "AppData", "Local"), { recursive: true, mode: 0o700 });
    const environment: NodeJS.ProcessEnv = { USERPROFILE: profile, LOCALAPPDATA: join(profile, "AppData", "Local"),
      XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), PATH: "" };
    await body({ root, profile, environment });
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** What the CLI entry does for `cairn uninstall`: settle HOME, then preview with every tool faked so nothing reaches the machine's own. */
async function previewAfterSettle(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, output: string[]): Promise<number> {
  await settleWindowsHome(environment, platform);
  const unexpected = (name: string) => () => Promise.reject(new Error(`unexpected ${name}`));
  return runUninstallCommand([], {
    environment, platform, manager: absentCorpusSyncServiceManager, discoverLaunchdLabels: NO_LAUNCHD_JOBS, docker: ABSENT_DOCKER, userPath: EMPTY_USER_PATH,
    discoverWindowsTasks: (namePrefix: string) => Promise.resolve({ outcome: "no-matching-tasks" as const, namePrefix, message: "no matching tasks" }),
    git: { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: unexpected("git config change") },
    github: unexpected("gh call"), agentMcp: () => Promise.resolve(undefined), removeAfterExit: unexpected("after-exit start"),
    signingTools: unexpected("signing tool"), print: (line: string) => { output.push(line); },
  });
}

void test("CAI-3260: uninstall from a Windows desktop session with USERPROFILE and no HOME previews instead of stopping", async () => desktopProfile(async ({ profile, environment }) => {
  const output: string[] = [];
  const exitCode = await previewAfterSettle(environment, "win32", output);
  assert.ok(!output.join("\n").includes(HOME_ERROR), output.join("\n"));
  assert.ok(output.includes("Nothing to remove."), output.join("\n"));
  assert.equal(exitCode, 0, output.join("\n"));
  assert.equal(environment.HOME, profile);
}));

void test("CAI-3260: a HOME that is already set is left exactly as it was", async () => desktopProfile(async ({ root, environment }) => {
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  const output: string[] = [];
  const preset: NodeJS.ProcessEnv = { ...environment, HOME: elsewhere };
  await previewAfterSettle(preset, "win32", output);
  assert.equal(preset.HOME, elsewhere);
  assert.ok(!output.join("\n").includes(HOME_ERROR), output.join("\n"));
}));
