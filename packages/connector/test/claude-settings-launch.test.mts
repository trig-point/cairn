import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { readClaudeSettingsLaunch, readSettingsSource, type SettingsSourceRead } from "../src/claude-settings-launch.ts";
import { claudeSettingsBypass } from "../src/launch-readback.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

// Shaped like the operator's user settings file on 2026-10-14: per-model entries keyed by full model id.
const USER_SETTINGS = {
  model: "opus",
  effortLevel: "medium",
  modelSettings: { "claude-sonnet-5-5": { effortLevel: "high" }, "claude-opus-5-5": { effortLevel: "xhigh" } },
};

let scratch = "";
let claudeHome = "";
let projectDirectory = "";

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "claude-settings-launch-"));
  claudeHome = join(scratch, "home", ".claude");
  projectDirectory = join(scratch, "project");
  await mkdir(claudeHome, { recursive: true });
  await mkdir(join(projectDirectory, ".claude"), { recursive: true });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value));
}

function projectFile(name: string): string {
  return join(projectDirectory, ".claude", name);
}

function collector(): { messages: string[]; onDiagnostic: (message: string) => void } {
  const messages: string[] = [];
  return { messages, onDiagnostic: (message) => messages.push(message) };
}

void test("the user's file alone: the model's own entry outranks the top-level effortLevel", async () => {
  await writeJson(join(claudeHome, "settings.json"), USER_SETTINGS);
  assert.deepEqual(
    await readClaudeSettingsLaunch({ cwd: projectDirectory, settingsFile: undefined, model: "claude-sonnet-5-5" }, { claudeHome }),
    { model: "opus", effort: "high" },
  );
  assert.deepEqual(
    await readClaudeSettingsLaunch({ cwd: projectDirectory, settingsFile: undefined, model: "sonnet" }, { claudeHome }),
    { model: "opus", effort: "medium" },
    "an alias has no per-model entry, so the top-level level applies",
  );
});

void test("with no model given, the per-model entry is looked up under the settings' own model", async () => {
  await writeJson(join(claudeHome, "settings.json"), { model: "claude-opus-5-5", effortLevel: "low", modelSettings: USER_SETTINGS.modelSettings });
  assert.deepEqual(
    await readClaudeSettingsLaunch({ cwd: undefined, settingsFile: undefined, model: undefined }, { claudeHome }),
    { model: "claude-opus-5-5", effort: "xhigh" },
  );
});

void test("the files are read in Claude's order: --settings file, project local, project shared, then user", async () => {
  const settingsFile = join(scratch, "route-settings.json");
  await writeJson(settingsFile, { effortLevel: "max" });
  await writeJson(projectFile("settings.local.json"), { effortLevel: "xhigh" });
  await writeJson(projectFile("settings.json"), { effortLevel: "low" });
  await writeJson(join(claudeHome, "settings.json"), USER_SETTINGS);
  const read = (file: string | undefined): ReturnType<typeof readClaudeSettingsLaunch> =>
    readClaudeSettingsLaunch({ cwd: projectDirectory, settingsFile: file, model: "claude-sonnet-5-5" }, { claudeHome });

  assert.equal((await read(settingsFile)).effort, "max");
  assert.equal((await read(undefined)).effort, "xhigh");
  await rm(projectFile("settings.local.json"));
  assert.equal((await read(undefined)).effort, "low");
  await rm(projectFile("settings.json"));
  assert.equal((await read(undefined)).effort, "high");
});

void test("in each file the model's own entry comes before that file's top-level level", async () => {
  await writeJson(projectFile("settings.json"), {
    effortLevel: "low",
    modelSettings: { "claude-sonnet-5-5": { effortLevel: "max" } },
  });
  await writeJson(join(claudeHome, "settings.json"), USER_SETTINGS);
  const launch = await readClaudeSettingsLaunch(
    { cwd: projectDirectory, settingsFile: undefined, model: "claude-sonnet-5-5" },
    { claudeHome },
  );
  assert.equal(launch.effort, "max");
});

void test("a malformed settings file is skipped with a diagnostic, and the next file still applies", async () => {
  await writeFile(projectFile("settings.local.json"), "{ not json");
  await writeJson(projectFile("settings.json"), { effortLevel: "low" });
  const diagnostics = collector();
  const launch = await readClaudeSettingsLaunch(
    { cwd: projectDirectory, settingsFile: undefined, model: undefined },
    { claudeHome, onDiagnostic: diagnostics.onDiagnostic },
  );
  assert.deepEqual(launch, { effort: "low" });
  assert.deepEqual(diagnostics.messages, [`settings ${projectFile("settings.local.json")} is not JSON; skipped`]);
});

void test("a --settings path that does not exist is skipped with a diagnostic, and the next file still applies", async () => {
  await writeJson(join(claudeHome, "settings.json"), USER_SETTINGS);
  const missing = join(scratch, "gone.json");
  const diagnostics = collector();
  const launch = await readClaudeSettingsLaunch(
    { cwd: projectDirectory, settingsFile: missing, model: "claude-sonnet-5-5" },
    { claudeHome, onDiagnostic: diagnostics.onDiagnostic },
  );
  assert.equal(launch.effort, "high");
  assert.deepEqual(diagnostics.messages, [`settings ${missing} unreadable; skipped`]);
});

void test("a malformed settings file's diagnostic names the path and a fixed reason, never the file's text", async () => {
  // An unquoted value is where V8 quotes the input around the bad token into its message.
  await writeFile(projectFile("settings.json"), '{"env":{"ANTHROPIC_API_KEY":SECRETVALUE-fake}}');
  const reported: string[] = [];
  await readClaudeSettingsLaunch(
    { cwd: projectDirectory, settingsFile: undefined, model: undefined },
    {
      claudeHome,
      onDiagnostic: (message, error) => {
        reported.push(message, error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : JSON.stringify(error) ?? "");
      },
    },
  );
  assert.ok(reported.some((text) => text.includes("is not JSON")), reported.join("\n"));
  assert.equal(reported.some((text) => text.includes("SECRET")), false, reported.join("\n"));
});

const NEVER: Promise<SettingsSourceRead> = new Promise(() => undefined);

void test("a source that stalls past its deadline is skipped, and the next file applies", async () => {
  await writeJson(projectFile("settings.local.json"), { effortLevel: "max" });
  await writeJson(projectFile("settings.json"), { effortLevel: "low" });
  const stalled = projectFile("settings.local.json");
  const diagnostics = collector();
  const launch = await awaitWithDeadline(
    readClaudeSettingsLaunch(
      { cwd: projectDirectory, settingsFile: undefined, model: undefined },
      {
        claudeHome,
        onDiagnostic: diagnostics.onDiagnostic,
        readSource: (path) => path === stalled ? NEVER : readSettingsSource(path),
        // The stalled source's deadline has already passed; every other source's never does.
        sourceDeadline: (path) => ({ expired: path === stalled ? Promise.resolve() : new Promise(() => undefined), cancel: () => undefined }),
      },
    ),
    "the stalled settings read",
    CONNECTOR_TEST_HANG_CEILING_MS,
  );
  assert.deepEqual(launch, { effort: "low" });
  assert.deepEqual(diagnostics.messages, [`settings ${stalled} timed out; skipped`]);
});

void test("bypass as the default mode counts in the user's and --settings files, and an unreadable file leaves it open", async () => {
  const bypass = { permissions: { defaultMode: "bypassPermissions" } };
  const off = { skipDangerousModePermissionPrompt: true };
  const named = join(scratch, "named.json");
  const user = join(claudeHome, "settings.json");
  for (const [place, argv, files, expected] of [
    ["the user's file", [], [[user, JSON.stringify({ ...bypass, ...off })]], "named"],
    ["a file named by --settings", ["--settings", named], [[named, JSON.stringify(bypass)], [user, JSON.stringify(off)]], "named"],
    ["inline in --settings", ["--settings", JSON.stringify({ ...bypass, ...off })], [], "named"],
    ["nowhere", [], [[user, JSON.stringify({ permissions: { defaultMode: "plan" } })]], "none"],
    ["a file that is no JSON", [], [[user, "{broken"]], "unread"],
  ] as const) {
    await rm(user, { force: true });
    for (const [path, text] of files) await writeFile(path, text);
    assert.equal(await claudeSettingsBypass(["claude", ...argv], projectDirectory, { claudeHome }), expected, place);
  }
  await rm(user, { force: true });
});

void test("bypass in a project's files does not start Claude in it", async () => {
  const paths = [projectFile("settings.json"), projectFile("settings.local.json")];
  for (const path of paths) await writeFile(path, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  assert.equal(await claudeSettingsBypass(["claude"], projectDirectory, { claudeHome }), "none");
  for (const path of paths) await rm(path, { force: true });
});

void test("a named default mode starts no bypass whatever the settings say", async () => {
  const user = join(claudeHome, "settings.json");
  await writeFile(user, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  assert.equal(await claudeSettingsBypass(["claude", "--permission-mode", "default"], projectDirectory, { claudeHome }), "none");
  assert.equal(await claudeSettingsBypass(["claude", "--permission-mode", "auto"], projectDirectory, { claudeHome }), "none");
  await rm(user, { force: true });
});

void test("bypass typed as the permission mode meets the warning screen like the flag", async () => {
  await rm(join(claudeHome, "settings.json"), { force: true });
  for (const argv of [["--permission-mode", "bypassPermissions"], ["--permission-mode=bypassPermissions"]]) {
    assert.equal(await claudeSettingsBypass(["claude", ...argv], projectDirectory, { claudeHome }), "warns", argv[0]);
  }
});

void test("bypass whose warning screen was not switched off says that the screen comes first", async () => {
  const user = join(claudeHome, "settings.json");
  const flag = ["claude", "--dangerously-skip-permissions"];
  await rm(user, { force: true });
  assert.equal(await claudeSettingsBypass(flag, projectDirectory, { claudeHome }), "warns");
  await writeFile(user, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  assert.equal(await claudeSettingsBypass(["claude"], projectDirectory, { claudeHome }), "warns");
  await writeFile(user, JSON.stringify({ skipDangerousModePermissionPrompt: true }));
  assert.equal(await claudeSettingsBypass(flag, projectDirectory, { claudeHome }), "named");
  await rm(user, { force: true });
});
