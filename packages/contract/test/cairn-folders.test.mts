import assert from "node:assert/strict";
import { normalize } from "node:path";
import test from "node:test";

import { WINDOWS_PNPM_SHIM_FOLDER_NAME, resolveBackupRoleDirectory, resolveConfigFilePath, resolveFleetStatePath, resolveHerdrSigningStateDirectory, resolveNotificationLockPath, resolveTaskLedgerPath } from "../src/config.ts";
import { HOST_STATE_LEFT_ALONE, HOST_STATE } from "../src/host-state-list.ts";
import { resolveHostInstallPaths } from "../src/install-config.ts";
import { bootstrapRoot } from "../src/install-receipt.ts";

// macOS, Linux and a Windows home. The rooted forms are absolute on every system the tests run on.
const HOMES = ["/fixture/mac", "/fixture/linux", "/fixture/windows"];

const movable = (environment: Readonly<{ HOME: string; XDG_CONFIG_HOME?: string; XDG_STATE_HOME?: string }>) => [
  resolveConfigFilePath(environment),
  resolveFleetStatePath(undefined, environment),
  resolveTaskLedgerPath(environment),
  resolveBackupRoleDirectory("canonical", environment),
  resolveHostInstallPaths(environment, "node").tunnelConfigPath,
];
const fixed = (home: string) => [resolveNotificationLockPath(home), resolveHerdrSigningStateDirectory(home)];

void test("config and state paths stay under the home folder when no variable moves them", () => {
  for (const home of HOMES) {
    assert.deepEqual(movable({ HOME: home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "" }), [
      `${home}/.config/cairn/config.json`,
      `${home}/.local/state/cairn/fleet-revocation.json`,
      `${home}/.local/state/cairn/tasks.sqlite`,
      `${home}/.local/state/cairn/backup/canonical`,
      `${home}/.config/cairn/cloudflared.yml`,
    ].map((path) => normalize(path)));
    assert.deepEqual(fixed(home), [`${home}/.local/state/cairn/notification-lock.db`, `${home}/.local/state/cairn/herdr-signing`].map((path) => normalize(path)));
  }
});

void test("XDG variables move config and state paths and leave the account's own locks", (context) => {
  // The locks take no environment, so only the process's own variables could move them.
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  context.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, { XDG_CONFIG_HOME: "/moved/config", XDG_STATE_HOME: "/moved/state" });
  for (const home of HOMES) {
    assert.deepEqual(movable({ HOME: home, XDG_CONFIG_HOME: "/moved/config", XDG_STATE_HOME: "/moved/state" }), [
      "/moved/config/cairn/config.json",
      "/moved/state/cairn/fleet-revocation.json",
      "/moved/state/cairn/tasks.sqlite",
      "/moved/state/cairn/backup/canonical",
      "/moved/config/cairn/cloudflared.yml",
    ].map((path) => normalize(path)));
    assert.deepEqual(fixed(home), [`${home}/.local/state/cairn/notification-lock.db`, `${home}/.local/state/cairn/herdr-signing`].map((path) => normalize(path)));
  }
});

void test("the pnpm shim folder keeps its name", () => {
  assert.equal(WINDOWS_PNPM_SHIM_FOLDER_NAME, ".cairn-corepack-pnpm");
});

void test("the bootstrap folder on each system, with and without LOCALAPPDATA", () => {
  for (const [platform, home] of [["darwin", HOMES[0]!], ["linux", HOMES[1]!]] as const) {
    assert.equal(bootstrapRoot({ HOME: home, LOCALAPPDATA: "/moved/local" }, platform), normalize(`${home}/.local/share/cairn`));
  }
  const profile = HOMES[2]!;
  assert.equal(bootstrapRoot({ USERPROFILE: profile, LOCALAPPDATA: "/moved/local" }, "win32"), normalize("/moved/local/Cairn"));
  assert.equal(bootstrapRoot({ USERPROFILE: profile }, "win32"), normalize(`${profile}/AppData/Local/Cairn`));
  assert.equal(bootstrapRoot({ HOME: profile }, "win32"), normalize(`${profile}/AppData/Local/Cairn`));
});

void test("what a way back leaves alone keeps its Cairn folder paths", () => {
  assert.equal(HOST_STATE.find(entry => entry.path === "review-model-settings.json" && entry.root === "config")?.after, "stays");
  const paths = HOST_STATE_LEFT_ALONE.map(({ root, path }) => `${root}:${path}`);
  for (const expected of ["state:.cairn-corpus-*", "home:.codex/.cairn-profile", "home:.cache/cairn", "home:.cairn/setup-check", "config:config.json.local-cutover.*.tmp", "state:review-model-settings-*.json"]) {
    assert.ok(paths.includes(expected), expected);
  }
  for (const path of ["lane-model-settings-*.json.lock*", "review-model-settings-*.json.lock*"]) {
    assert.ok(HOST_STATE_LEFT_ALONE.some(entry => entry.root === "state" && entry.path === path && entry.why === "A lock."), path);
  }
});
