import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildSpawnReceipt, readSpawnEvidence, writeSpawnEvidence, type SpawnSmokeFacts } from "./spawn-evidence.mts";
import { readSmokeArgs, readStart, runSpawnSmoke, type SmokeHost } from "./windows-spawn-smoke.mts";

const target = "3d539250a1b2c3d4e5f60718293a4b5c6d7e8f90";
const other = "daf97bb9a1b2c3d4e5f60718293a4b5c6d7e8f90";
const digest = "7".repeat(64);
const pipeEndpoint = "unix:///" + encodeURIComponent("/./pipe/C:/runtime/herdr.sock");
const smoke: SpawnSmokeFacts = {
  target, installedBuildSha: target, archiveSha256: digest, herdrEndpoint: pipeEndpoint,
  startedAgentId: "agent-1", stoppedAgentId: "agent-1", sourceLog: "C:/smoke/run.log",
};

const folders: string[] = [];
after(() => { for (const directory of folders) rmSync(directory, { recursive: true, force: true }); });
function scratch(): { directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "spawn-smoke-test-"));
  folders.push(directory);
  return { directory };
}

void test("a passed smoke builds a receipt with every field the reader checks", () => {
  assert.deepEqual(buildSpawnReceipt(smoke), {
    schemaVersion: 1, sha: target, installedBuildSha: target, archiveSha256: digest, platform: "win32", herdrEndpoint: pipeEndpoint,
    startedAgentId: "agent-1", stoppedAgentId: "agent-1", outcome: "passed", sourceLog: "C:/smoke/run.log",
  });
});

const failedRows: [string, Partial<SpawnSmokeFacts>][] = [
  ["the start failed", { startedAgentId: null, stoppedAgentId: null }],
  ["the stop was not confirmed", { stoppedAgentId: null }],
  ["another agent was stopped", { stoppedAgentId: "agent-2" }],
  ["another build is installed", { installedBuildSha: other }],
];
for (const [title, change] of failedRows) {
  void test(`a smoke where ${title} builds a failed receipt`, () => {
    assert.equal(buildSpawnReceipt({ ...smoke, ...change }).outcome, "failed");
  });
}

void test("the written receipt reads back through readSpawnEvidence unchanged", () => {
  const folder = scratch();
  const written = writeSpawnEvidence(buildSpawnReceipt(smoke), folder.directory);
  assert.equal(written, join(folder.directory, `${target}.json`));
  const reading = readSpawnEvidence(target, folder.directory);
  assert.equal(reading.kind, "receipt");
  assert.deepEqual(reading.kind === "receipt" ? reading.receipt : undefined, buildSpawnReceipt(smoke));
  assert.deepEqual(readdirSync(folder.directory), [`${target}.json`]);
});

const rejectedRows: [string, Partial<SpawnSmokeFacts>][] = [
  ["a short target SHA", { target: target.slice(0, 12) }],
  ["an uppercase installed SHA", { installedBuildSha: target.toUpperCase() }],
  ["a prefixed archive digest", { archiveSha256: `sha256:${digest}` }],
  ["a blank endpoint", { herdrEndpoint: " " }],
  ["a blank log reference", { sourceLog: "" }],
];

void test("Windows start checks pin each cheap model and reject other pins", async context => {
  const base = ["--target", target, "--machine", "win-test", "--expect-computer-name", "WIN-TEST-1"];
  for (const [kind, model] of [["claude", "claude-haiku-5-5"], ["codex", "gpt-6-luna"], ["gemini", "gemini-4-hydrogen"]] as const) {
    await context.test(kind, () => {
      const parsed = readSmokeArgs([...base, "--kind", kind]);
      assert.deepEqual([parsed.model, parsed.effort], [model, "low"]);
      assert.throws(() => readSmokeArgs([...base, "--kind", kind, "--model", model]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
      assert.throws(() => readSmokeArgs([...base, "--kind", kind, "--effort", "low"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
    });
  }
});
for (const [title, change] of rejectedRows) {
  void test(`the writer refuses a receipt with ${title} and leaves no file`, () => {
    const folder = scratch();
    assert.throws(() => writeSpawnEvidence(buildSpawnReceipt({ ...smoke, ...change }), folder.directory), /reader refused/u);
    assert.deepEqual(readdirSync(folder.directory), []);
  });
}

void test("the start reader takes the agent ID and pane only from a clean start", () => {
  const started = "started smoke-1 on test-node in w1:p2 standalone\r\nCairn agent ID agent-9\r\nbrief submitted\r\n";
  assert.deepEqual(readStart("smoke-1", { exitCode: 0, output: started }), { agentId: "agent-9", pane: "w1:p2" });
  assert.deepEqual(readStart("smoke-1", { exitCode: 1, output: started }), { pane: "w1:p2", problem: `exit 1: ${started.trim()}` });
  assert.deepEqual(readStart("smoke-1", { exitCode: 1, output: "cairn: internal: Agent start failed\n" }), { problem: "exit 1: cairn: internal: Agent start failed" });
  assert.deepEqual(readStart("smoke-1", { exitCode: 0, output: "started smoke-2 on test-node in w1:p2\nCairn agent ID agent-9\n" }),
    { problem: "exit 0: started smoke-2 on test-node in w1:p2\nCairn agent ID agent-9" });
});

void test("the argument reader refuses a run that does not name the expected computer", () => {
  assert.throws(() => readSmokeArgs(["--target", target, "--machine", "win-test"]), /--expect-computer-name/u);
  assert.throws(() => readSmokeArgs(["--target", target, "--machine", "win-test", "--expect-computer-name", " "]), /--expect-computer-name/u);
  assert.throws(() => readSmokeArgs(["--target", "3d53925", "--machine", "win-test", "--expect-computer-name", "WIN-TEST-1"]), /full 40-character/u);
  assert.deepEqual(readSmokeArgs(["--target", target, "--machine", "win-test", "--expect-computer-name", "WIN-TEST-1"]),
    { target, machine: "win-test", expectComputerName: "WIN-TEST-1", kind: "claude", model: "claude-haiku-5-5", effort: "low", evidenceDirectory: undefined });
});

type Answers = { facts?: Record<string, unknown>; start?: Record<string, unknown>; stop?: Record<string, unknown> };
function fakeHost(answers: Answers): { host: SmokeHost; calls: string[] } {
  const calls: string[] = [];
  const host: SmokeHost = (operation) => {
    calls.push(operation);
    const step = operation.replace("spawn-smoke-", "") as keyof Answers;
    const answer = answers[step];
    if (answer === undefined) throw new Error(`${operation}: no answer`);
    return answer;
  };
  return { host, calls };
}

const facts = { computer: "WIN-TEST-1", served: target, endpoint: pipeEndpoint, node: "win-test-node" };
const closed = { closeExit: 0, closed: "", agents: JSON.stringify({ result: { agents: [] } }), named: true, saved: "no", why: "" };
const startedOutput = (name: string) => `started ${name} on win-test-node in w1:p3 standalone\nCairn agent ID agent-7\nbrief submitted\n`;
const runOptions = (directory: string) => ({
  target, machine: "win-test", expectComputerName: "win-test-1", kind: "claude", model: "claude-haiku-4-5", effort: "low", evidenceDirectory: directory,
});

function run(directory: string, answers: (name: string) => Answers) {
  let name = "";
  const calls: string[] = [];
  const scripts = new Map<string, string>();
  const result = runSpawnSmoke(runOptions(directory), {
    host: (operation, script) => {
      name ||= /spawn-smoke-[0-9a-f]{8}-[0-9a-z]+/u.exec(script)?.[0] ?? "";
      const fake = fakeHost(answers(name));
      calls.push(operation);
      scripts.set(operation, script);
      return fake.host(operation, script);
    },
    archive: () => ({ asset: { id: 1, digest, size: 10 } }),
    now: () => new Date("2026-12-20T06:00:00Z"),
  });
  return { result, calls, name, scripts };
}

void test("a smoke that starts and stops one agent writes a passed receipt and its log", () => {
  const folder = scratch();
  const { result, calls } = run(folder.directory, (name) => ({
    facts, start: { exitCode: 0, output: startedOutput(name) }, stop: { ...closed, agents: JSON.stringify({ result: { agents: [{ pane_id: "w1:p9", status: "idle" }] } }) },
  }));
  assert.deepEqual(calls, ["spawn-smoke-facts", "spawn-smoke-start", "spawn-smoke-stop"]);
  assert.equal(result.outcome, "passed");
  const reading = readSpawnEvidence(target, folder.directory);
  assert.equal(reading.kind === "receipt" ? reading.receipt.outcome : reading.error, "passed");
  const log = reading.kind === "receipt" ? reading.receipt.sourceLog : "";
  assert.match(readFileSync(log, "utf8"), /Cairn agent ID agent-7/u);
});

void test("the start script writes the brief to a file in the lane folder and passes that path as --brief", () => {
  const folder = scratch();
  const { scripts } = run(folder.directory, (name) => ({
    facts, start: { exitCode: 0, output: startedOutput(name) }, stop: closed,
  }));
  const start = scripts.get("spawn-smoke-start") ?? "";
  assert.match(start, /\$brief=Join-Path \$cwd 'brief\.md'/u);
  assert.match(start, /Set-Content -LiteralPath \$brief -Value 'Spawn smoke\. Reply with the word ready\.'/u);
  assert.match(start, /--brief \$brief(?:\s|$)/u);
  assert.doesNotMatch(start, /--brief '/u);
});

void test("a receipt the writer refuses leaves a failed log that never says passed", () => {
  const folder = scratch();
  mkdirSync(join(folder.directory, `${target}.json`));
  const { result } = run(folder.directory, (name) => ({
    facts, start: { exitCode: 0, output: startedOutput(name) }, stop: closed,
  }));
  assert.equal(result.outcome, "failed");
  assert.equal(result.stage, "receipt");
  const log = readFileSync(result.log ?? "", "utf8");
  assert.doesNotMatch(log, /"outcome": "passed"/u);
  assert.match(log, /"outcome": "failed"/u);
});

void test("a start that fails with internal writes no receipt and names agent.start", () => {
  const folder = scratch();
  const { result, calls } = run(folder.directory, () => ({
    facts, start: { exitCode: 1, output: "cairn: internal: Agent start failed\ncairn: failed; do not retry\n" },
  }));
  assert.deepEqual(calls, ["spawn-smoke-facts", "spawn-smoke-start"]);
  assert.equal(result.outcome, "failed");
  assert.equal(result.stage, "agent.start");
  assert.match(result.detail, /internal: Agent start failed/u);
  assert.equal(existsSync(join(folder.directory, `${target}.json`)), false);
});

void test("a start that names a pane but fails still closes the pane and writes no receipt", () => {
  const folder = scratch();
  const { result, calls } = run(folder.directory, (name) => ({
    facts, start: { exitCode: 1, output: `agent may be starting on win-test-node in w1:p3\ncairn: internal: ${name}\n` },
    stop: closed,
  }));
  assert.deepEqual(calls, ["spawn-smoke-facts", "spawn-smoke-start", "spawn-smoke-stop"]);
  assert.equal(result.stage, "agent.start");
  assert.equal(existsSync(join(folder.directory, `${target}.json`)), false);
});

void test("an agent still listed after the stop writes no receipt", () => {
  for (const row of [(name: string) => ({ name }), () => ({})]) {
    const folder = scratch();
    const { result } = run(folder.directory, (name) => ({
      facts, start: { exitCode: 0, output: startedOutput(name) },
      stop: { ...closed, agents: JSON.stringify({ result: { agents: [{ ...row(name), pane_id: "w1:p3", status: "idle" }] } }) },
    }));
    assert.equal(result.stage, "agent.stop");
    assert.match(result.detail, /is still listed in pane w1:p3/u);
    assert.equal(existsSync(join(folder.directory, `${target}.json`)), false);
  }
});

void test("a saved session that Herdr removed after the close counts as a stop", () => {
  const { result } = run(scratch().directory, (name) => ({ facts, start: { exitCode: 0, output: startedOutput(name) }, stop: { ...closed, saved: "gone" } }));
  assert.equal(result.outcome, "passed", result.detail);
});

const savedRows: [string, Record<string, unknown>, (name: string) => string][] = [
  ["still names the agent", { saved: "yes" }, (name) => `Herdr's saved session still names ${name}`],
  ["is unreadable", { saved: "unreadable", why: "not valid JSON" }, () => "Herdr's saved session can't be read: not valid JSON"],
  ["was missing before the close too", { named: false, saved: "unreadable", why: "the file is missing" }, () => "Herdr's saved session can't be read: the file is missing"],
  ["never named the agent", { named: false, saved: "no" }, (name) => `Herdr's saved session never named ${name} before the close`],
  ["got no answer", { named: undefined, saved: undefined, why: undefined }, () => "Herdr's saved session can't be read: no answer"],
];
for (const [title, answer, detail] of savedRows) {
  void test(`a stop whose saved session ${title} writes no receipt`, () => {
    const folder = scratch();
    const { result, name } = run(folder.directory, (agent) => ({ facts, start: { exitCode: 0, output: startedOutput(agent) }, stop: { ...closed, ...answer } }));
    assert.equal(result.stage, "agent.stop");
    assert.equal(result.detail, detail(name));
    assert.equal(existsSync(join(folder.directory, `${target}.json`)), false);
  });
}

const refusedFacts: [string, Record<string, unknown>, RegExp][] = [
  ["the machine reports another computer name", { ...facts, computer: "LIVE-HOST" }, /reports computer LIVE-HOST, not win-test-1/u],
  ["the machine reports no computer name", { ...facts, computer: undefined }, /reports computer undefined, not win-test-1/u],
  ["another build is installed", { ...facts, served: other }, /installed build is daf97bb9/u],
  ["the sidecar stamp is unreadable", { ...facts, served: "unreadable: refused" }, /installed build is unreadable/u],
  ["the config names no node", { ...facts, node: null }, /node ID/u],
];
for (const [title, answer, reason] of refusedFacts) {
  void test(`no agent is started when ${title}`, () => {
    const folder = scratch();
    const { result, calls } = run(folder.directory, () => ({ facts: answer }));
    assert.deepEqual(calls, ["spawn-smoke-facts"]);
    assert.equal(result.stage, "select");
    assert.match(result.detail, reason);
    assert.equal(existsSync(join(folder.directory, `${target}.json`)), false);
  });
}

void test("a release without an archive digest stops before the host is read", () => {
  const folder = scratch();
  const calls: string[] = [];
  const result = runSpawnSmoke(runOptions(folder.directory), {
    host: (operation) => { calls.push(operation); return {}; },
    archive: () => ({ problem: "build-3d539250 has no release archive" }),
    now: () => new Date("2026-12-20T06:00:00Z"),
  });
  assert.deepEqual(calls, []);
  assert.equal(result.stage, "select");
  assert.match(result.detail, /no release archive/u);
});
