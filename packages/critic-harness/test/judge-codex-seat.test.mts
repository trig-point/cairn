import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REVIEW_CODEX_FLOOR } from "@cairn/contract/fleet";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { checkoutGit } from "../src/index.ts";
import { captureCodexScore, codexJudgeIdentity, withCodexSeat } from "../src/judge-codex-seat.ts";
import { withQualifiedCodexJudge, type SubscriptionRound } from "../src/judge-execution.ts";
import { reviewLauncherFingerprint, verifyReviewLauncher } from "../src/review-launcher.ts";
import { DRAIN_PROBE_MS, type SeatProcessGate } from "../src/seat-cli-process.ts";
import { checkout } from "./fixtures/unpacked-git.mts";

/** The supervisor rechecks a child's exit through this; only those short waits fire, so no deadline does. */
function schedule(deadline: number, callback: () => void): () => void {
  if (deadline > DRAIN_PROBE_MS) return () => {};
  const retry = setImmediate(callback);
  return () => clearImmediate(retry);
}
const posix = { skip: process.platform === "win32" };
const event = (type: string, fields: object = {}) => JSON.stringify({ type, ...fields });
const item = (fields: object, type = "item.completed") => event(type, { item: fields });
const thread = event("thread.started", { thread_id: "thread" }), turn = event("turn.started"), done = event("turn.completed", { usage: {} });
const answer = '{"reasoning":"evidence","confidence":0.5,"producer":null,"subject":"product"}';
const reply = item({ type: "agent_message", text: answer });
const stream = [thread, turn, item({ type: "reasoning", text: "thinking" }), reply, done];

/** A script stands in for Codex: it records each launch and answers the version, the catalog and the score. */
function codexRig(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-codex-judge-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "codex.cjs"), control = join(root, "control"), trace = join(root, "trace");
  writeFileSync(script, `
    const fs = require("node:fs");
    const args = process.argv.slice(2), control = JSON.parse(fs.readFileSync(${JSON.stringify(control)}, "utf8"));
    const read = flag => { const value = args[args.indexOf(flag) + 1]; return value; };
    let prompt = "";
    process.stdin.on("data", chunk => { prompt += chunk; });
    process.stdin.on("end", () => {
      const seen = { args, prompt, home: process.env.HOME, codexHome: process.env.CODEX_HOME };
      if (args[0] === "exec") {
        seen.schema = JSON.parse(fs.readFileSync(read("--output-schema"), "utf8"));
        seen.catalog = JSON.parse(fs.readFileSync(JSON.parse(args.find(arg => arg.startsWith("model_catalog_json=")).slice(19)), "utf8"));
      }
      fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(seen) + "\\n");
      if (args[0] === "exec" && !(args.includes("--ignore-user-config") && args.includes("--ignore-rules"))) return process.exit(2);
      if (args[0] === "--version") return console.log(control.version);
      if (args[0] === "debug") return console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", tool_mode: "freeform",
        supports_search_tool: true, apply_patch_tool_type: "freeform", experimental_supported_tools: ["shell"] }] }));
      for (const line of control.lines) process.stdout.write(line + "\\n");
      process.exitCode = control.exit;
    });
  `, { mode: 0o700 });
  const command = realpathSync(process.execPath);
  const fingerprint = reviewLauncherFingerprint(command);
  const diagnostics: string[] = [];
  async function score(seat: { lines?: readonly string[]; exit?: number; version?: string; prompts?: readonly string[];
    policy?: () => "allowed" | "unavailable" } = {}) {
    const { lines = stream, exit = 0, version = "codex-cli 0.179.0", prompts = ["prompt"], policy } = seat;
    writeFileSync(control, JSON.stringify({ lines, exit, version }));
    writeFileSync(trace, "");
    const work = { signal: context.signal, now: () => 0, executeUntil: 20_000, drainUntil: 21_000, launchUntil: () => 10_000,
      schedule, gate: ((start) => Promise.resolve(start(() => {}))) satisfies SeatProcessGate,
      unverifiedDrain: () => assert.fail("A fixture child was left running") };
    try {
      return await withCodexSeat(work, { command, prefix: [script], ...(policy && { policy }), check() { assert.ok(verifyReviewLauncher(command, fingerprint)); } },
        { flags: ["-c", "model_provider='stand-in'"] }, prompts.length, line => diagnostics.push(line),
        async run => {
          const answers: string[] = [];
          for (const prompt of prompts) answers.push(await run(prompt));
          return { answers };
        });
    } catch (error) {
      const { code, message } = error as { code: string; message: string };
      return { code, message };
    }
  }
  const launches = () => readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as {
    args: string[]; prompt: string; home: string; codexHome: string; schema?: { required: string[] };
    catalog?: { models: Record<string, unknown>[] };
  });
  /** One recorded round through the execution entry point, with the stand-in seat where the native one goes. */
  async function round() {
    const repo = join(root, "repo"), revision = checkout(repo, [["evidence.txt", "fixture evidence\n", "100644"]]);
    writeFileSync(join(repo, "evidence.txt"), "fixture evidence\n");
    await checkoutGit(repo, Date.now() + readTestTimeout(undefined, "hangCeilingMs"), ["read-tree", revision]);
    writeFileSync(control, JSON.stringify({ lines: stream, exit: 0, version: "codex-cli 0.179.0" }));
    writeFileSync(trace, "");
    const gate: SeatProcessGate = start => Promise.resolve(start(() => {}));
    const permit = { supervise: (run: (...args: unknown[]) => unknown) =>
      run(gate, () => assert.fail("A fixture child was left running"), context.signal, () => {}) };
    const work = { signal: context.signal, now: () => 0, executeUntil: 20_000, drainUntil: 21_000, launchUntil: () => 10_000,
      schedule };
    return withQualifiedCodexJudge<Awaited<ReturnType<SubscriptionRound>>>(permit as unknown as Parameters<typeof withQualifiedCodexJudge>[0], work,
      { command: "/unused", registryPath: "/unused" }, { flags: [] }, 1, () => {},
      execute => execute({ roundKey: "codex", targetRef: revision,
        findings: [{ id: "one", summary: "finding-one", severity: "high", locations: ["evidence.txt:1"] }] }, repo,
        () => "2026-12-24T00:00:00.000Z"),
      (permitted, _launcher, gateway, count, diagnostic, score) =>
        withCodexSeat(permitted, { command, prefix: [script], check() {} }, gateway, count, diagnostic, score));
  }
  return { score, launches, diagnostics, round };
}

void test("the Codex judge scores through the gateway route with no tool, a private home and the judge's answer schema", posix, async context => {
  const judge = codexRig(context);
  assert.deepEqual(await judge.score(), { answers: [answer] });
  const [version, catalog, scored, ...rest] = judge.launches();
  assert.deepEqual([version!.args, catalog!.args, rest], [["--version"], ["debug", "models", "--bundled"], []]);
  const { args, prompt, home, codexHome, schema } = scored!;
  assert.deepEqual([prompt, args[0], args.at(-1)], ["prompt", "exec", "-"]);
  for (const flag of ["model_provider='stand-in'", "mcp_servers={}", "shell_tool", "agents.enabled=false", 'web_search="disabled"',
    'model_reasoning_effort="high"', "gpt-6.2-sol", "read-only",
    "tools.experimental_request_user_input.enabled=false"]) assert.ok(args.includes(flag), flag);
  assert.notEqual(home, process.env.HOME);
  assert.ok(codexHome.includes("cairn-judge-"));
  assert.deepEqual(schema!.required, ["reasoning", "confidence", "producer", "subject"]);
  assert.deepEqual(scored!.catalog!.models, [{ slug: "gpt-6.2-sol", tool_mode: null, supports_search_tool: false,
    apply_patch_tool_type: null, experimental_supported_tools: [] }]);
});

void test("a round the Codex seat scores carries the JUDGE_CODEX version on every judgment", posix, async context => {
  const result = await codexRig(context).round();
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.decision.judgeVersion, codexJudgeIdentity.judgeVersion);
  assert.deepEqual(result.decision.judgments.map(({ judgeVersion }) => judgeVersion), [codexJudgeIdentity.judgeVersion]);
});

void test("the Codex judge refuses every stream that is not one quiet turn with an answer", posix, async context => {
  const judge = codexRig(context);
  const refusal = (label: string) => ({ code: "invalid_scorer_output", message: `Subscription judge output was invalid: ${label}` });
  for (const [name, lines, label] of [
    ["a tool item", [thread, turn, item({ type: "command_execution" }, "item.started"), reply, done], "unexpected item"],
    ["a second turn", [thread, turn, reply, turn, done], "a second turn started"],
    ["a malformed row", [thread, turn, "{", reply, done], "a line was not a JSON object"],
    ["an error event", [thread, turn, event("error", { message: "private text" }), reply, done], "the turn failed"],
    ["a failed turn", [thread, turn, reply, event("turn.failed", { error: { message: "private text" } })], "the turn failed"],
    ["another model", [thread, turn, reply, event("turn.completed", { model: "gpt-other" })], "another model answered"],
    ["no answer", [thread, turn, done], "no result"],
  ] as const) assert.deepEqual(await judge.score({ lines }), refusal(label), name);
  const read = captureCodexScore(() => {});
  for (const line of stream) read.record(line);
  assert.deepEqual(read.finish({ code: 0, droppedRow: true, diagnostic: "" }),
    { status: "no_output", reason: "Subscription judge output was invalid: a row was dropped", usage: null });
});

void test("the Codex judge takes the last finished agent message of its turn", posix, async context => {
  const earlier = item({ type: "agent_message", text: "an earlier draft" });
  assert.deepEqual(await codexRig(context).score({ lines: [thread, turn, earlier, reply, done] }), { answers: [answer] });
});

void test("the Codex judge refuses the next launch when the machine policy changes between two", posix, async context => {
  const judge = codexRig(context);
  const policy = () => judge.launches().length === 0 ? "allowed" : "unavailable";
  assert.deepEqual(await judge.score({ policy }), { code: "transport_failed", message: "Review launcher changed" });
  assert.deepEqual(judge.launches().map(launch => launch.args), [["--version"]]);
});

void test("the Codex judge names a usage limit", posix, async context => {
  const judge = codexRig(context);
  const lines = [thread, turn, event("turn.failed", { error: { message: "You've hit your usage limit. Try later." } })];
  assert.deepEqual(await judge.score({ lines, exit: 1 }), { code: "transport_failed", message: "Codex usage limit reached" });
});

void test("the Codex judge says once per round that no model was named, and nothing when one was", posix, async context => {
  const judge = codexRig(context);
  await judge.score({ prompts: ["one", "two"] });
  assert.deepEqual(judge.diagnostics, ["Codex named no model; the round is recorded as gpt-6.2-sol"]);
  await judge.score({ lines: [thread, turn, reply, event("turn.completed", { model: "gpt-6.2-sol" })] });
  assert.equal(judge.diagnostics.length, 1);
});

void test("the Codex judge refuses an older Codex CLI before any score", posix, async context => {
  const judge = codexRig(context);
  assert.deepEqual(await judge.score({ version: "codex-cli 0.1.0" }),
    { code: "transport_failed", message: `Subscription judge needs Codex CLI ${REVIEW_CODEX_FLOOR} or later, found 0.1.0` });
  assert.deepEqual(judge.launches().map(launch => launch.args), [["--version"]]);
});
