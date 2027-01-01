import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_EFFORT_LEVELS, SUPPORTED_AGENT_KINDS } from "@cairn/contract";
import {
  buildLaunchFlags,
  bypassLaunchFlags,
  claudeSkillOverrideSettings,
  codexCorpusMcpFlags,
  codexHiddenSkillFlags,
  codexOwnPaneFlags,
  geminiSettingsFlags,
  parseCodexMcpGet,
  parseCodexMcpList,
  resolveCorpusMcpFlags,
  resolveLaneHiddenSkills,
  type CodexMcpRegistrationRead,
} from "../src/actions/launch-flags.ts";
import { shellCommandLine } from "@cairn/host-service";
import { nativeArgumentProblem } from "@cairn/host-service/windows-powershell";
import { SYSTEM_DURABLE_WRITE_OPERATIONS } from "../src/durable-write.ts";
import { parseLaunchArgv } from "../src/launch-readback.ts";
import { geminiCheckFlags, geminiTrustFlags, setupCheckToolFlags } from "../src/actions/launch-flags.ts";
import * as launchFlags from "../src/actions/launch-flags.ts";

const accepted = (flags: readonly string[]) => ({ accepted: true, flags });

void test("a codex launch carries the model and the reasoning effort override", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "codex", model: "gpt-6.2-sol", effort: "max" }),
    accepted(["-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=max"]));
});

void test("a codex launch turns plugins off", () => {
  const outcome = buildLaunchFlags({ kind: "codex" });
  assert.ok(outcome.accepted);
  assert.ok(outcome.flags.some((flag, index) => flag === "features.plugins=false" && outcome.flags[index - 1] === "-c"));
});

void test("a claude launch carries the model and the effort flag", () => {
  const outcome = buildLaunchFlags({ kind: "claude", model: "claude-opus-5", effort: "xhigh" });
  assert.deepEqual(outcome, accepted(["--model", "claude-opus-5", "--effort", "xhigh"]));
});

void test("an effort the harness does not accept is refused, and the reason names both", () => {
  const refused = buildLaunchFlags({ kind: "claude", effort: "ultra" });
  assert.equal(refused.accepted, false);
  assert.match(refused.reason, /claude/);
  assert.match(refused.reason, /ultra/);
  assert.equal(buildLaunchFlags({ kind: "codex", effort: "ultra" }).accepted, true);
});

void test("a muse start carries the model and the reasoning effort flag", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "muse", model: "muse-wonder" }), accepted(["--model", "muse-wonder"]));
  assert.deepEqual(buildLaunchFlags({ kind: "muse", effort: "high" }), accepted(["--reasoning-effort", "high"]));
  assert.deepEqual(buildLaunchFlags({ kind: "muse", model: "muse-ember-1.1", effort: "max" }),
    accepted(["--model", "muse-ember-1.1", "--reasoning-effort", "max"]));
});

void test("a gemini start carries the model and effort flags and refuses unsupported effort", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon" }), accepted(["--model", "gemini-4-neon"]));
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", effort: "xhigh" }), accepted(["--effort", "xhigh"]));
  assert.equal(buildLaunchFlags({ kind: "gemini", effort: "ultra" }).accepted, false);
});

void test("a gemini neon start with an effort names the effort in the model and sends no --effort", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon", effort: "high" }),
    accepted(["--model", "gemini-4-neon-high"]));
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon-low", effort: "xhigh" }),
    accepted(["--model", "gemini-4-neon-xhigh"]));
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon-high" }),
    accepted(["--model", "gemini-4-neon-high"]));
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon", effort: "max" }),
    { accepted: false, reason: "agy offers gemini-4-neon at low, medium, high, xhigh, not max" });
});

void test("Helium launch flags carry each level in the model name", () => {
  for (const effort of ["minimal", "low", "medium", "high", "xhigh"] as const) {
    const flags = ["--model", `gemini-helium-${effort}`];
    assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-helium", effort }), accepted(flags));
    assert.deepEqual(parseLaunchArgv("gemini", ["agy", ...flags]), { model: "gemini-helium", effort });
  }
  assert.equal(buildLaunchFlags({ kind: "gemini", model: "gemini-helium", effort: "max" }).accepted, false);
});

void test("a gemini start on a model outside the neon family keeps --effort", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", model: "gemini-4-carbon", effort: "low" }),
    accepted(["--model", "gemini-4-carbon", "--effort", "low"]));
});

void test("a gemini neon high launch reads back as neon high, the values a resume launches from", () => {
  const launch = buildLaunchFlags({ kind: "gemini", model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(launch, accepted(["--model", "gemini-4-neon-high"]));
  if (!launch.accepted) return;
  const readBack = parseLaunchArgv("gemini", ["agy", ...launch.flags]);
  assert.deepEqual(readBack, { model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(buildLaunchFlags({ kind: "gemini", ...readBack }), launch);
});

// Written out by hand, not read from the table (CAI-2536).
const EXPECTED_BYPASS_FLAGS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["claude", ["--dangerously-skip-permissions"]],
  ["codex", ["--dangerously-bypass-approvals-and-sandbox"]],
  ["muse", ["--yolo"]],
  ["gemini", ["--dangerously-skip-permissions"]],
];

void test("bypass starts Claude with --dangerously-skip-permissions and Codex in yolo mode, for every supported harness", () => {
  assert.deepEqual([...SUPPORTED_AGENT_KINDS].sort(), EXPECTED_BYPASS_FLAGS.map(([kind]) => kind).sort());
  for (const [kind, flags] of EXPECTED_BYPASS_FLAGS) {
    assert.deepEqual(bypassLaunchFlags(kind), flags, kind);
  }
  assert.equal(bypassLaunchFlags("aider"), undefined);
});

const CORPUS_MCP_HOST = { nodePath: "D:/tools/node/node.exe", serverPath: "D:/cairn/packages/mcp/dist/server.mjs" };
const corpusFlagsFor = (registrations: Parameters<typeof codexCorpusMcpFlags>[0]["registrations"]) =>
  codexCorpusMcpFlags({ kind: "codex", host: CORPUS_MCP_HOST, registrations });

const CAIRN_CORPUS_FLAGS = [
  "-c", "mcp_servers.cairn-corpus.command='D:/tools/node/node.exe'",
  "-c", "mcp_servers.cairn-corpus.args=['D:/cairn/packages/mcp/dist/server.mjs']",
];

void test("a codex launch carries the cairn-corpus MCP server as two config overrides", () => {
  assert.deepEqual(corpusFlagsFor([]), accepted(CAIRN_CORPUS_FLAGS));
});

void test("a Codex profile start without Cairn's server gets --no-daemon and no pane setting", () => {
  assert.deepEqual(codexOwnPaneFlags([], "w1:p1", true), { process: ["--no-daemon"], pane: [] });
});

void test("a claude launch carries no corpus MCP override, configured or not", () => {
  for (const host of [CORPUS_MCP_HOST, undefined]) {
    assert.deepEqual(codexCorpusMcpFlags({ kind: "claude", host, registrations: [] }), accepted([]));
  }
});

void test("a Windows path with backslashes stays one TOML literal string, backslashes undoubled", () => {
  const outcome = codexCorpusMcpFlags({
    kind: "codex",
    host: { nodePath: "C:\\node\\node.exe", serverPath: "C:\\cairn\\server.mjs" },
    registrations: [],
  });
  assert.deepEqual(outcome, accepted([
    "-c", "mcp_servers.cairn-corpus.command='C:\\node\\node.exe'",
    "-c", "mcp_servers.cairn-corpus.args=['C:\\cairn\\server.mjs']",
  ]));
});

// Written out by hand, not read from CORPUS_MCP_TOOL_NAMES, so a wrong list cannot agree with itself.
const CORPUS_TOOLS_LITERAL = "'aidb_backlinks','aidb_conventions','aidb_disposition_lookup','aidb_find_duplicates',"
  + "'aidb_get','aidb_graph','aidb_propose_topic','aidb_recurrence','aidb_search','aidb_suggest_bridges',"
  + "'aidb_suggest_labels','aidb_topics','aidb_update','aidb_write','cockpit_handoff','create_handoff','index_status','knowledge_read','knowledge_record','knowledge_name_topic'";

void test("an enabled cairn-aidb keeps its review and research tools and loses only the corpus tools", () => {
  const registrations = [{ name: "cairn-aidb", enabled: true, disabledTools: [] }];
  assert.deepEqual(corpusFlagsFor(registrations),
    accepted([...CAIRN_CORPUS_FLAGS, "-c", `mcp_servers.cairn-aidb.disabled_tools=[${CORPUS_TOOLS_LITERAL}]`]));
});

void test("tools the user already disabled on cairn-aidb stay disabled beside the corpus tools", () => {
  const registrations = [{ name: "cairn-aidb", enabled: true, disabledTools: ["review_backfill", "aidb_get"] }];
  assert.deepEqual(corpusFlagsFor(registrations),
    accepted([...CAIRN_CORPUS_FLAGS, "-c", `mcp_servers.cairn-aidb.disabled_tools=['review_backfill',${CORPUS_TOOLS_LITERAL}]`]));
});

void test("a disabled cairn-aidb, or any other server, gets no override that would register it", () => {
  const registrations = [
    { name: "cairn-aidb", enabled: false, disabledTools: [] },
    { name: "context7", enabled: true, disabledTools: [] },
  ];
  assert.deepEqual(corpusFlagsFor(registrations), accepted(CAIRN_CORPUS_FLAGS));
});

void test("codex mcp list --json output reads into server names and enabled flags", () => {
  const stdout = "\uFEFF" + JSON.stringify([
    { name: "cairn-aidb", enabled: true, disabled_reason: null, transport: { type: "stdio" }, auth_status: "unsupported" },
    { name: "alpha", enabled: false, disabled_reason: null },
  ]);
  const servers = [{ name: "cairn-aidb", enabled: true }, { name: "alpha", enabled: false }];
  assert.deepEqual(parseCodexMcpList(stdout), { read: true, servers });
  assert.deepEqual(parseCodexMcpList("[]"), { read: true, servers: [] });
});

for (const [label, stdout] of [
  ["empty output", ""],
  ["text that is not JSON", "Error: failed to load configuration"],
  ["an object instead of a list", "{}"],
  ["an entry with no name", JSON.stringify([{ enabled: true }])],
  ["an entry whose enabled flag is a string", JSON.stringify([{ name: "cairn-aidb", enabled: "yes" }])],
] as const) {
  void test(`codex mcp list output with ${label} is a failed read, never an empty list`, () => {
    const read = parseCodexMcpList(stdout);
    assert.equal(read.read, false);
    assert.match(read.reason, /codex mcp list --json/u);
  });
}

void test("codex mcp get --json output carries the tools the user disabled", () => {
  const stdout = JSON.stringify({ name: "cairn-aidb", enabled: true, enabled_tools: null, disabled_tools: ["review_backfill"] });
  const registration = { name: "cairn-aidb", enabled: true, disabledTools: ["review_backfill"] };
  assert.deepEqual(parseCodexMcpGet(stdout, "cairn-aidb"), { read: true, registration });
});

for (const [label, stdout] of [
  ["empty output", ""],
  ["a list instead of an object", "[]"],
  ["another server's entry", JSON.stringify({ name: "context7", enabled: true, disabled_tools: null })],
  ["no disabled_tools key", JSON.stringify({ name: "cairn-aidb", enabled: true, enabled_tools: null })],
  ["a disabled_tools value that is not names", JSON.stringify({ name: "cairn-aidb", enabled: true, disabled_tools: [1] })],
] as const) {
  void test(`codex mcp get output with ${label} is a failed read, never an empty list`, () => {
    const read = parseCodexMcpGet(stdout, "cairn-aidb");
    assert.equal(read.read, false);
    assert.match(read.reason, /codex mcp get cairn-aidb --json/u);
  });
}

void test("a codex launch whose registrations cannot be read is refused with the reason", async () => {
  const outcome = await resolveCorpusMcpFlags({
    kind: "codex",
    host: CORPUS_MCP_HOST,
    readRegistrations: () => Promise.resolve<CodexMcpRegistrationRead>({ read: false, reason: "where.exe found no codex on PATH" }),
  });
  assert.equal(outcome.accepted, false);
  assert.match(outcome.reason, /where\.exe found no codex on PATH/u);
});

// Written by hand: the spellings that choose a route. None may appear among the connector's own flags.
const ROUTING_OPTION_NAMES = ["--settings", "--setting-sources", "--profile", "-p", "--oss", "--local-provider"];
const ROUTING_CONFIG_KEYS = /^(?:model_provider|model_providers(?:\.|$)|profile$)/u;

function assertNamesNoRoute(flags: readonly string[], context: string): void {
  for (const [index, flag] of flags.entries()) {
    assert.equal(ROUTING_OPTION_NAMES.some((name) => flag === name || flag.startsWith(`${name}=`)), false, `${context}: ${flag}`);
    if (flag === "-c" || flag === "--config") {
      const key = (flags[index + 1] ?? "").split("=")[0] ?? "";
      assert.equal(ROUTING_CONFIG_KEYS.test(key), false, `${context}: -c ${key}`);
    }
  }
}

void test("no flag set the connector appends names a routing option or a provider or profile key", () => {
  const efforts = [...AGENT_EFFORT_LEVELS, undefined];
  for (const kind of ["claude", "codex"]) {
    for (const model of ["opus", "gpt-6.2-sol", undefined]) {
      for (const effort of efforts) {
        const outcome = buildLaunchFlags({ kind, ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }) });
        if (outcome.accepted) assertNamesNoRoute(outcome.flags, `${kind} ${String(model)} ${String(effort)}`);
      }
    }
    const corpus = codexCorpusMcpFlags({
      kind,
      host: { nodePath: "/opt/node", serverPath: "/opt/cairn/packages/mcp/dist/server.mjs" },
      registrations: [
        { name: "cairn-aidb", enabled: true, disabledTools: ["aidb_write"] },
        { name: "cairn-corpus", enabled: true, disabledTools: [] },
      ],
    });
    assert.equal(corpus.accepted, true);
    assertNamesNoRoute(corpus.flags, `${kind} corpus`);
  }
});

void test("a gemini launch passes Cairn's settings file with the survey off, and no other kind passes one", async (context) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-agy-settings-"));
  context.after(async () => await rm(stateRoot, { recursive: true, force: true }));
  const settingsPath = join(stateRoot, "agy-settings.json");
  for (const kind of SUPPORTED_AGENT_KINDS) {
    assert.deepEqual(geminiSettingsFlags(kind, stateRoot), accepted(kind === "gemini" ? ["--settings", settingsPath] : []), kind);
  }
  assert.equal(await readFile(settingsPath, "utf8"), '{"showFeedbackSurvey":false}');
  await writeFile(settingsPath, '{"showFeedbackSurvey":true}');
  assert.deepEqual(geminiSettingsFlags("gemini", stateRoot), accepted(["--settings", settingsPath]));
  assert.equal(await readFile(settingsPath, "utf8"), '{"showFeedbackSurvey":false}');
});

void test("a gemini settings file that cannot be written refuses the flag and names the file", async (context) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-agy-settings-"));
  context.after(async () => await rm(stateRoot, { recursive: true, force: true }));
  const outcome = geminiSettingsFlags("gemini", stateRoot, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename: () => { throw new Error("disk full"); },
  });
  assert.equal(outcome.accepted, false);
  assert.match(outcome.accepted ? "" : outcome.reason, /agy-settings\.json.*disk full/u);
});

void test("a gemini settings file that already holds the survey off is not rewritten, so a blocked rename still passes the flag", async (context) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-agy-settings-"));
  context.after(async () => await rm(stateRoot, { recursive: true, force: true }));
  const settingsPath = join(stateRoot, "agy-settings.json");
  assert.deepEqual(geminiSettingsFlags("gemini", stateRoot), accepted(["--settings", settingsPath]));
  const outcome = geminiSettingsFlags("gemini", stateRoot, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename: () => { throw new Error("file in use"); },
  });
  assert.deepEqual(outcome, accepted(["--settings", settingsPath]));
});

void test("geminiTrustFlags leaves a copy that already holds its content unwritten", async context => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-gemini-trust-"));
  context.after(() => rm(stateRoot, { recursive: true, force: true }));
  const base = geminiSettingsFlags("gemini", stateRoot);
  assert.ok(base.accepted);
  const first = geminiTrustFlags(base.flags, stateRoot);
  assert.ok(first.accepted);
  assert.deepEqual(geminiTrustFlags(base.flags, stateRoot, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename: () => { throw new Error("file in use"); },
  }), first);
});

void test("a check's Gemini agent may call the one tool the check asks for, with the start's other settings kept, and no other agent may", async context => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-gemini-check-"));
  context.after(() => rm(stateRoot, { recursive: true, force: true }));
  const settings = join(stateRoot, "agy-gateway-settings.json"), flags = ["--no-server", "--settings", settings, "--model", "gemini-4-neon-high"];
  await writeFile(settings, '{"showFeedbackSurvey":false,"modelProvider":"gemini"}');
  const checkName = `setup-check-${"0".repeat(20)}`;
  for (const [kind, name] of [["gemini", "lane-a"], ["gemini", "setup-check-mine"], ["claude", checkName], ["codex", checkName]] as const) {
    assert.deepEqual(geminiCheckFlags(kind, name, flags), accepted(flags), `${kind} ${name}`);
  }
  const allowed = geminiCheckFlags("gemini", checkName, flags);
  assert.ok(allowed.accepted);
  const copy = allowed.flags[2]!;
  assert.deepEqual(allowed.flags, flags.with(2, copy));
  assert.deepEqual(JSON.parse(await readFile(copy, "utf8")), { showFeedbackSurvey: false, modelProvider: "gemini", permissions: { allow: ["mcp(cairn-corpus/index_status)"] } });
  assert.equal(await readFile(settings, "utf8"), '{"showFeedbackSurvey":false,"modelProvider":"gemini"}');
  assert.equal(geminiCheckFlags("gemini", checkName, []).accepted, false);
});

void test("only a setup Gemini gets a new private log file", async context => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-check-log-"));
  context.after(() => rm(stateRoot, { recursive: true, force: true }));
  const name = `setup-check-${"0".repeat(20)}`;
  assert.equal(typeof launchFlags.prepareGeminiCheckLog, "function");
  assert.equal(await launchFlags.prepareGeminiCheckLog("claude", name, stateRoot, "darwin"), undefined);
  assert.equal(await launchFlags.prepareGeminiCheckLog("gemini", "lane-a", stateRoot, "darwin"), undefined);
  const path = await launchFlags.prepareGeminiCheckLog("gemini", name, stateRoot, "darwin");
  assert.ok(path?.startsWith(`${stateRoot}/`));
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.equal(await readFile(path, "utf8"), "");
  await assert.rejects(launchFlags.prepareGeminiCheckLog("gemini", name, stateRoot, "darwin"));
});

void test("resolveLaneHiddenSkills hides skills only for Claude and Codex lanes outside kept repositories", () => {
  const configured = { skills: ["alpha-skill", "beta:skill", "alpha-skill"], keepInRepositories: ["example/kept-repo"] };
  for (const kind of ["claude", "codex"]) {
    assert.deepEqual(resolveLaneHiddenSkills(configured, "lane", kind, undefined), ["alpha-skill", "beta:skill"], `${kind} no repo`);
    assert.deepEqual(resolveLaneHiddenSkills(configured, "lane", kind, ""), ["alpha-skill", "beta:skill"], `${kind} unreadable repo`);
    assert.deepEqual(resolveLaneHiddenSkills(configured, "lane", kind, "example/other-repo"), ["alpha-skill", "beta:skill"], `${kind} other repo`);
    assert.deepEqual(resolveLaneHiddenSkills(configured, "lane", kind, "Example/Kept-Repo"), [], `${kind} kept repo`);
  }
  for (const role of ["orchestrator", "director", null, undefined] as const) {
    assert.deepEqual(resolveLaneHiddenSkills(configured, role, "claude", undefined), [], String(role));
  }
  for (const kind of ["gemini", "muse"]) {
    assert.deepEqual(resolveLaneHiddenSkills(configured, "lane", kind, undefined), [], kind);
  }
  assert.deepEqual(resolveLaneHiddenSkills(undefined, "lane", "codex", undefined), []);
  assert.deepEqual(resolveLaneHiddenSkills({ skills: [], keepInRepositories: [] }, "lane", "claude", undefined), []);
});

void test("codexHiddenSkillFlags uses TOML literal strings that pass Windows PowerShell quoting unchanged", () => {
  assert.deepEqual(codexHiddenSkillFlags([]), []);
  assert.equal(claudeSkillOverrideSettings([]), undefined);
  const flags = codexHiddenSkillFlags(["alpha-skill", "beta:skill"]);
  assert.deepEqual(flags, ["-c", "skills.config=[{name='alpha-skill',enabled=false},{name='beta:skill',enabled=false}]"]);
  assert.equal(flags.some((flag) => nativeArgumentProblem(flag) !== undefined), false);
  assert.equal(
    shellCommandLine("win32", ["codex", ...flags]),
    "codex -c 'skills.config=[{name=''alpha-skill'',enabled=false},{name=''beta:skill'',enabled=false}]'",
  );
  assert.deepEqual(claudeSkillOverrideSettings(["alpha-skill", "beta:skill"]), {
    skillOverrides: { "alpha-skill": "off", "beta:skill": "off" },
  });
  assert.deepEqual(codexHiddenSkillFlags([
    "alpha-skill", "bad'skill", 'bad"skill', "bad\u2018skill", "bad\u201bskill",
    "bad&skill", "bad|skill", "bad<skill", "bad>skill", "bad^skill", "bad%skill", "bad\u0007skill", "",
  ]), [
    "-c",
    "skills.config=[{name='alpha-skill',enabled=false}]",
  ]);
});

for (const [kind, flags] of [
  ["claude", ["--allowedTools=mcp__cairn-corpus__index_status"]],
  ["codex", ["-c", "mcp_servers.cairn-corpus.tools.index_status.approval_mode='approve'"]],
  ["gemini", []],
] as const) {
  void test(`a check's ${kind} agent is allowed the one tool the check asks for, and no other agent is`, () => {
    assert.deepEqual(setupCheckToolFlags(kind, `setup-check-${"0".repeat(20)}`), flags);
    assert.deepEqual(setupCheckToolFlags(kind, "setup-check-mine"), []);
  });
}
