import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seedClaudeTrust, seedCodexTrust } from "@cairn/connector";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { applyReplay, loadReceipt, planReplay, type ReplayBase, type ReplayContext } from "../src/uninstall-receipt.ts";

const skip = process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false;

type Home = Readonly<{ home: string; outside: string; fresh: string; claude: string; codex: string }>;

/** A synthetic home with a spawn root, and seeding that records into its receipt as the connector does. */
async function inHome(body: (home: Home, seed: (cli: "claude" | "codex", completeOnboarding?: boolean) => Promise<string>) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-trust-undo-"));
  const home = join(root, "home");
  const paths = { home, outside: join(root, "outside"), fresh: join(home, "spawn", "fresh"), claude: join(home, ".claude.json"), codex: join(home, ".codex", "config.toml") };
  await mkdir(paths.fresh, { recursive: true });
  await mkdir(paths.outside);
  const options = { workingDirectory: paths.fresh, spawnRoot: join(home, "spawn"), homeDirectory: home,
    record: (item: Parameters<typeof recordReceipt>[3]) => recordReceipt({ HOME: home }, "darwin", "connector", item, "shared") };
  const seed = async (cli: "claude" | "codex", completeOnboarding = false) =>
    cli === "claude" ? await seedClaudeTrust({ ...options, kind: cli, completeOnboarding }) : await seedCodexTrust({ ...options, kind: cli });
  try { await body(paths, seed); } finally { await rm(root, { recursive: true, force: true }); }
}

async function uninstall(home: string, between?: () => Promise<void>, claudeConfigDir?: string): Promise<Readonly<{ finished: boolean; output: string[] }>> {
  const output: string[] = [];
  const base: ReplayBase = { protectedRoots: [join(home, ".codex")], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false,
    knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment: { HOME: home, ...claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: claudeConfigDir } }, platform: "darwin", print: (line) => output.push(line), launchd: undefined, docker: ABSENT_DOCKER, git: undefined,
    userPath: undefined, github: undefined, deleteTunnel: undefined, removeAgentClis: false, ask: undefined, deletedTunnels: new Set() };
  const plan = await planReplay(await loadReceipt({ HOME: home }, "darwin", undefined), base, context);
  await between?.();
  return { finished: await applyReplay(plan, base, context), output };
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

void test("CAI-3250 case 12: uninstall takes out only the trust the connector seeded; the config files and trust that was there first stay", { skip }, async () => inHome(async (paths, seed) => {
  const claudeBefore = json({ numStartups: 3, projects: { [join(paths.home, "spawn")]: { hasTrustDialogAccepted: true, allowedTools: ["Read"] } } });
  const codexBefore = `model = "gpt"\n\n[projects."${join(paths.home, "spawn")}"]\ntrust_level = "trusted"\n`;
  await put(paths.claude, claudeBefore);
  await put(paths.codex, codexBefore);
  assert.deepEqual([await seed("claude", true), await seed("claude", true), await seed("codex"), await seed("codex")], ["seeded", "already-trusted", "seeded", "already-trusted"]);
  assert.notEqual(await readFile(paths.claude, "utf8"), claudeBefore);
  const { finished, output } = await uninstall(paths.home);
  assert.equal(finished, true, output.join("\n"));
  assert.equal(await readFile(paths.claude, "utf8"), claudeBefore);
  assert.equal(await readFile(paths.codex, "utf8"), codexBefore);
  assert.ok(output.includes(`Removed the trust Cairn added for ${paths.fresh} from ${paths.codex}.`), output.join("\n"));
}));

void test("uninstall undoes Claude trust the connector seeded into CLAUDE_CONFIG_DIR", async () => inHome(async (paths) => {
  const configFile = join(paths.outside, ".claude.json");
  const before = json({ projects: { [paths.outside]: { lastCost: 1 } } });
  await put(configFile, before);
  assert.equal(await seedClaudeTrust({ kind: "claude", workingDirectory: paths.fresh, spawnRoot: join(paths.home, "spawn"), homeDirectory: paths.home,
    configDirectory: paths.outside, record: (item) => recordReceipt({ HOME: paths.home }, "darwin", "connector", item, "shared") }), "seeded");
  assert.notEqual(await readFile(configFile, "utf8"), before);
  const { finished, output } = await uninstall(paths.home, undefined, paths.outside);
  assert.equal(finished, true, output.join("\n"));
  assert.equal(await readFile(configFile, "utf8"), before);
}));

void test("uninstall reverses only the Claude bypass setting recorded by Cairn", { skip }, async () => {
  const field = "skipDangerousModePermissionPrompt";
  const rows = [
    { name: "new file", before: undefined, after: undefined },
    { name: "empty existing file", before: {}, after: {} },
    { name: "home receipt with a different uninstall config", before: {}, after: {}, alternateUninstallConfig: true },
    { name: "other settings", before: { language: "English" }, after: { language: "English" }, custom: true },
    { name: "pre-existing true", before: { [field]: true }, after: { [field]: true } },
    { name: "pre-existing false", before: { [field]: false }, after: { [field]: false } },
    { name: "changed to false", before: {}, after: { [field]: false }, changed: true },
    { name: "foreign config", before: {}, after: { [field]: true }, custom: true, foreign: true },
  ];
  for (const row of rows) await inHome(async (paths) => {
    const path = join(row.custom ? paths.outside : join(paths.home, ".claude"), "settings.json");
    if (row.before !== undefined) await put(path, json(row.before));
    await seedClaudeTrust({
      kind: "claude", workingDirectory: paths.fresh, spawnRoot: join(paths.home, "spawn"), homeDirectory: paths.home,
      ...(row.custom ? { configDirectory: paths.outside } : {}), acceptBypass: true,
      record: (item) => recordReceipt({ HOME: paths.home }, "darwin", "connector", item, "shared"),
    });
    const records = await loadReceipt({ HOME: paths.home }, "darwin", undefined);
    assert.ok(records.receipt, row.name);
    const bypassEntries = records.receipt.entries.filter((entry) => entry.kind === "agent-trust" && entry.field === field);
    const preExisting = row.before !== undefined && Object.hasOwn(row.before, field);
    assert.equal(bypassEntries.length, preExisting ? 0 : 1, row.name);
    if (!preExisting) {
      const [receipt] = bypassEntries;
      assert.ok(receipt?.kind === "agent-trust", row.name);
      assert.equal(receipt.path, path, row.name);
      assert.equal(receipt.fileAdded, row.before === undefined ? true : undefined, row.name);
    }
    if (row.changed) await writeFile(path, json(row.after));
    const { finished, output } = await uninstall(paths.home, undefined, row.alternateUninstallConfig || (row.custom && !row.foreign) ? paths.outside : undefined);
    assert.equal(finished, !row.foreign, output.join("\n"));
    if (row.foreign) assert.ok(output.some((line) => line.includes(path) && line.includes("it is not the file")), row.name);
    if (row.after === undefined) await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
    else assert.deepEqual(JSON.parse(await readFile(path, "utf8")), row.after, row.name);
  });
});

for (const { name, project } of [{ name: "absent", project: undefined }, { name: "false", project: { hasTrustDialogAccepted: false, lastCost: 2 } },
  { name: "other", project: { hasTrustDialogAccepted: "yes" } }, { name: "codex absent", project: undefined }]) {
  for (const edited of [false, true]) {
    void test(`CAI-3250 case 13: uninstall restores the prior value only while Cairn's value is still there (${name}, ${edited ? "edited after" : "unchanged"})`, { skip }, async () => inHome(async (paths, seed) => {
      const cli = name.startsWith("codex") ? "codex" : "claude";
      const path = cli === "claude" ? paths.claude : paths.codex;
      const before = cli === "claude" ? json({ projects: project === undefined ? {} : { [paths.fresh]: project } }) : "";
      if (before !== "") await put(path, before);
      assert.equal(await seed(cli), "seeded");
      const seeded = await readFile(path, "utf8");
      const later = cli === "codex" ? seeded.replace('trust_level = "trusted"', 'trust_level = "untrusted"')
        : json({ ...JSON.parse(seeded) as object, projects: { [paths.fresh]: { hasTrustDialogAccepted: { by: "hand" } } } });
      if (edited) await writeFile(path, later);
      const { finished, output } = await uninstall(paths.home);
      assert.equal(finished, true, output.join("\n"));
      assert.equal(await readFile(path, "utf8"), edited ? later : before);
      assert.equal(output.includes(`Kept ${path} ${paths.fresh}: changed after Cairn set it.`), edited, output.join("\n"));
    }));
  }
}

const corruptions: readonly Readonly<{ name: string; cli: "claude" | "codex"; reason: string; corrupt?: (paths: Home) => Promise<void>; between?: (paths: Home) => Promise<void> }>[] = [
  { name: "malformed JSON", cli: "claude", reason: "it is not valid JSON", corrupt: (paths) => appendFile(paths.claude, "}") },
  { name: "duplicated TOML table", cli: "codex", reason: "appears more than once", corrupt: (paths) => appendFile(paths.codex, `\n[projects."${paths.fresh}"]\ntrust_level = "trusted"\n`) },
  { name: "malformed TOML table", cli: "codex", reason: "cannot be read", corrupt: async (paths) => writeFile(paths.codex, (await readFile(paths.codex, "utf8")).replace('"trusted"', "trusted")) },
  { name: "table text quoted inside a string", cli: "codex", reason: "cannot be read as TOML",
    corrupt: (paths) => writeFile(paths.codex, `notes = """\n[projects."${paths.fresh}"]\ntrust_level = "trusted"\n"""\n`) },
  { name: "table header the line match cannot read", cli: "codex", reason: "cannot be read as TOML",
    corrupt: async (paths) => writeFile(paths.codex, (await readFile(paths.codex, "utf8")).replace(`[projects."${paths.fresh}"]`, `[projects."${paths.fresh}"] # mine`)) },
  { name: "linked file", cli: "claude", reason: "it is a link", corrupt: async (paths) => { await rename(paths.claude, join(paths.outside, "claude.json")); await symlink(join(paths.outside, "claude.json"), paths.claude); } },
  { name: "linked parent", cli: "codex", reason: "is a link", corrupt: async (paths) => { await rename(join(paths.home, ".codex"), join(paths.outside, "codex")); await linkDirectory(join(paths.outside, "codex"), join(paths.home, ".codex")); } },
  { name: "parent swapped after planning", cli: "codex", reason: "its folder was replaced", between: async (paths) => {
    await rename(join(paths.home, ".codex"), join(paths.outside, "codex"));
    await cp(join(paths.outside, "codex"), join(paths.home, ".codex"), { recursive: true });
  } },
];

for (const { name, cli, reason, corrupt, between } of corruptions) {
  void test(`CAI-3250 case 15: a config uninstall cannot edit safely is named and never edited or deleted (${name})`, { skip }, async () => inHome(async (paths, seed) => {
    assert.equal(await seed(cli), "seeded");
    const path = cli === "claude" ? paths.claude : paths.codex;
    await corrupt?.(paths);
    const before = await readFile(path, "utf8");
    const { finished, output } = await uninstall(paths.home, between === undefined ? undefined : () => between(paths));
    assert.equal(finished, false, output.join("\n"));
    assert.equal(await readFile(path, "utf8"), before);
    assert.ok(output.some((line) => line.startsWith(`Kept ${path}: `) && line.includes(reason)), output.join("\n"));
  }));
}

void test("CAI-3250 case 15: unrelated content added between the seed and uninstall stays", { skip }, async () => inHome(async (paths, seed) => {
  const codexBefore = `model = "gpt"\n`;
  await put(paths.codex, codexBefore);
  assert.deepEqual([await seed("claude"), await seed("codex")], ["seeded", "seeded"]);
  const claude = JSON.parse(await readFile(paths.claude, "utf8")) as { projects: object };
  await writeFile(paths.claude, json({ ...claude, theme: "dark", projects: { ...claude.projects, [paths.outside]: { lastCost: 1 } } }));
  await appendFile(paths.codex, `\n[profiles.work]\nmodel = "o"\n`);
  const { finished, output } = await uninstall(paths.home);
  assert.equal(finished, true, output.join("\n"));
  assert.deepEqual(JSON.parse(await readFile(paths.claude, "utf8")), { projects: { [paths.outside]: { lastCost: 1 } }, theme: "dark" });
  assert.equal(await readFile(paths.codex, "utf8"), `${codexBefore}\n[profiles.work]\nmodel = "o"\n`);
}));
