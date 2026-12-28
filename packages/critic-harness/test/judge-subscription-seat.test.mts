import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, delimiter, join } from "node:path";
import { setImmediate as checkpoint } from "node:timers/promises";
import { inspectReviewProcess, reviewProcessCensus, signalCalibrationProcess } from "../src/review-admission/calibration-processes.ts";
import test, { type TestContext } from "node:test";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { checkoutGit, reviewLauncherFingerprint } from "../src/index.ts";
import { DRAIN_PROBE_MS, preparationGroupGone, type SeatProcessGate } from "../src/seat-cli-process.ts";
import { checkout } from "./fixtures/unpacked-git.mts";
import { claudeProbeFixture, traceText, readTraceRows } from "./fixtures/claude-trace.mts";
import type { SubscriptionRound } from "../src/judge-execution.ts";

const subscriptionModel = "claude-sonnet-5-6";
const scoreInit = { type: "system", subtype: "init", model: subscriptionModel, tools: [], mcp_servers: [], plugins: [], skills: [] };
const scoreMessage = { model: subscriptionModel, content: [{ type: "text", text: "score" }] };
const scoreResult = { type: "result", subtype: "success", is_error: false, modelUsage: { [subscriptionModel]: {} }, result: '{"reasoning":"ok","confidence":1,"producer":null,"subject":"product"}', total_cost_usd: 123 };
const scoreStream = [JSON.stringify(scoreInit), JSON.stringify({ type: "assistant", message: scoreMessage }), JSON.stringify(scoreResult)] as const;

void test("subscription judge rejects invalid auth and score output", async () => {
  const { captureScore, verifyLogin } = await import("../src/judge-subscription-seat.ts");
  const login = { loggedIn: true, authMethod: ["claude", "ai"].join("."), apiProvider: "firstParty" };
  for (const output of [JSON.stringify({ ...login, authMethod: "api" }), JSON.stringify({ ...login, apiProvider: "other" }),
    JSON.stringify(login).replace('"loggedIn":', '"loggedIn":false,"loggedIn":')]) assert.throws(() => verifyLogin(output), /could not be qualified/u);
  const [initLine, assistantLine, resultLine] = scoreStream;
  for (const [status, isUsingOverage, expected] of [
    ["allowed", false, "reviewed"], ["allowed_warning", false, "reviewed"],
    ["allowed", true, "no_output"], ["rejected", false, "no_output"],
  ] as const) {
    const capture = captureScore();
    for (const line of [initLine, JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, isUsingOverage } }),
      assistantLine, resultLine]) capture.record(line);
    assert.equal(capture.finish({ code: 0, diagnostic: "", droppedRow: false }).status, expected);
  }
  for (const [name, records] of [
    ["wrong assistant model", [initLine, JSON.stringify({ type: "assistant", message: { ...scoreMessage, model: "other" } }), resultLine]],
    ["extra result model", [initLine, assistantLine, JSON.stringify({ ...scoreResult, modelUsage: { ...scoreResult.modelUsage, other: {} } })]],
    ["missing text", [initLine, JSON.stringify({ type: "assistant", message: { ...scoreMessage, content: [{ type: "text" }] } }), resultLine]],
    ["duplicate model", [initLine, assistantLine.replace('"model":', '"model":"other","model":'), resultLine]],
    ["duplicate usage", [initLine, assistantLine, resultLine.replace('"modelUsage":', '"modelUsage":{"other":{}},"modelUsage":')]],
    ["second result", [...scoreStream, resultLine]],
  ] as const) {
    const capture = captureScore();
    for (const line of records) capture.record(line);
    assert.equal(capture.finish({ code: 0, diagnostic: "", droppedRow: false }).status, "no_output", name);
  }
});

// Claude Code 2.1.354 on Windows with the judge's arguments and environment; IDs replaced and unread fields shortened.
const currentStream = [
  '{"type":"system","subtype":"init","cwd":"/fixture","session_id":"00000000-0000-4000-8000-000000000001","tools":[],"mcp_servers":[],"model":"claude-sonnet-5-6","permissionMode":"plan","slash_commands":[],"apiKeySource":"none","claude_code_version":"2.1.354","output_style":"default","agents":["claude","Explore","general-purpose","Plan"],"skills":[],"plugins":[],"uuid":"00000000-0000-4000-8000-000000000002"}',
  '{"type":"system","subtype":"thinking_tokens","estimated_tokens":50,"estimated_tokens_delta":50,"session_id":"00000000-0000-4000-8000-000000000001","uuid":"00000000-0000-4000-8000-000000000003"}',
  '{"type":"system","subtype":"thinking_tokens","estimated_tokens":262,"estimated_tokens_delta":212,"session_id":"00000000-0000-4000-8000-000000000001","uuid":"00000000-0000-4000-8000-000000000004"}',
  '{"type":"assistant","message":{"model":"claude-sonnet-5-6","id":"msg_fixture","type":"message","role":"assistant","content":[{"type":"thinking","thinking":"","signature":"fixture"}],"stop_reason":null},"parent_tool_use_id":null,"session_id":"00000000-0000-4000-8000-000000000001","uuid":"00000000-0000-4000-8000-000000000005","request_id":"req_fixture"}',
  '{"type":"assistant","message":{"model":"claude-sonnet-5-6","id":"msg_fixture","type":"message","role":"assistant","content":[{"type":"text","text":"{\\"arrival\\":\\"19:04\\"}"}],"stop_reason":null},"parent_tool_use_id":null,"session_id":"00000000-0000-4000-8000-000000000001","uuid":"00000000-0000-4000-8000-000000000006","request_id":"req_fixture"}',
  '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1798351200,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false},"uuid":"00000000-0000-4000-8000-000000000007","session_id":"00000000-0000-4000-8000-000000000001"}',
  '{"duration_api_ms":1925,"stop_reason":"end_turn","session_id":"00000000-0000-4000-8000-000000000001","total_cost_usd":0.013274900000000001,"modelUsage":{"claude-sonnet-5-6":{"inputTokens":2,"outputTokens":229,"provider":"firstParty"}},"is_error":false,"num_turns":1,"subtype":"success","result":"{\\"arrival\\":\\"19:04\\"}","type":"result","duration_ms":1965,"uuid":"00000000-0000-4000-8000-000000000008"}',
] as const;

interface SeatScript {
  readonly version?: string;
  readonly versionExit?: number;
  readonly lines?: readonly string[];
  readonly exit?: number;
  readonly flood?: true;
  readonly changeLauncher?: true;
  readonly email?: string;
  readonly authMethod?: string;
  readonly orgId?: string;
}

async function subscriptionRig(context: TestContext) {
  const { executeSubscriptionJudgeRound } = await import("../src/judge-execution.ts");
  const { withSubscriptionFixture } = await import("../src/judge-subscription-seat.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-judge-versions-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "fixture.cjs"), control = join(root, "control"), trace = join(root, "trace");
  writeFileSync(script, `
    const fs = require("node:fs");
    const options = process.argv.slice(2), control = JSON.parse(fs.readFileSync(${JSON.stringify(control)}, "utf8"));
    const call = options.includes("auth") ? "auth" : options[0];
    fs.appendFileSync(${JSON.stringify(trace)}, call + "\\n");
    fs.appendFileSync(${JSON.stringify(trace + ".env")}, JSON.stringify({ call, first: options[0], env: process.env }) + "\\n");
    process.stdin.resume();
    process.stdin.on("end", () => {
      if (options[0] === "--version") { console.log(control.version); process.exitCode = control.versionExit; return; }
      if (call === "auth") return console.log(JSON.stringify({loggedIn:true, authMethod:control.authMethod ?? ["claude","ai"].join("."), apiProvider:"firstParty", email: control.email, orgId: control.orgId}));
      if (control.flood) {
        const block = "x".repeat(1 << 22);
        const pump = () => { while (process.stdout.write(block)); process.stdout.once("drain", pump); };
        return pump();
      }
      for (const line of control.lines) process.stdout.write(line + "\\n");
      process.exitCode = control.exit;
    });
  `, { mode: 0o700 });
  const repo = join(root, "repo"), revision = checkout(repo, [["evidence.txt", "fixture evidence\n", "100644"]]);
  writeFileSync(join(repo, "evidence.txt"), "fixture evidence\n");
  await checkoutGit(repo, Date.now() + readTestTimeout(undefined, "hangCeilingMs"), ["read-tree", revision]);
  const round = { roundKey: "versions", targetRef: revision,
    findings: [{ id: "one", summary: "finding-one", severity: "high" as const, locations: ["evidence.txt:1"] }] };
  function prepare(seat: SeatScript) {
    const { version = "2.1.354 (Claude Code)", versionExit = 0, lines = currentStream, exit = 0, flood, changeLauncher, email, orgId, authMethod } = seat;
    writeFileSync(control, JSON.stringify({ version, versionExit, lines, exit, flood, email, orgId, authMethod }));
    writeFileSync(trace, "");
    writeFileSync(`${trace}.env`, "");
    return {
      fixture: { kind: "controlled-fixture" as const, role: "JUDGE_SONNET" as const, uid: process.geteuid!(), script,
        fingerprint: reviewLauncherFingerprint(realpathSync(process.execPath)), scriptFingerprint: reviewLauncherFingerprint(script) },
      signal: context.signal, now: () => 0, executeUntil: 20_000, drainUntil: 21_000, launchUntil: () => 10_000,
      schedule(deadline: number, callback: () => void) {
        if (deadline > DRAIN_PROBE_MS) return () => {};
        const retry = setImmediate(callback);
        return () => clearImmediate(retry);
      },
      gate: ((start, role) => {
        if (changeLauncher && role === "seat") writeFileSync(script, readFileSync(script));
        return Promise.resolve(start(() => {}));
      }) satisfies SeatProcessGate,
      unverifiedDrain: () => assert.fail("A fixture child was left running"),
    };
  }
  const launched = () => readFileSync(trace, "utf8").split("\n").filter(Boolean);
  const environments = () => readFileSync(`${trace}.env`, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { call: string; first: string; env: Record<string, string> });
  return {
    launched,
    environments,
    prepare,
    repo,
    recordedRound: round,
    /** One probe pair and one score, without an evidence checkout. */
    async score(seat: SeatScript, endStart = () => {}) {
      try {
        return { text: await withSubscriptionFixture({ ...prepare(seat), endStart }, 1, score => score("prompt")) };
      } catch (error) {
        const { code, message } = error as { code: string; message: string };
        return { code, message };
      }
    },
    async round(seat: SeatScript) {
      const result = await executeSubscriptionJudgeRound(round, repo, () => "2026-12-22T00:00:00.000Z", prepare(seat));
      return result.ok ? { scored: result.decision.judgments.length } : { code: result.code, message: result.message };
    },
  };
}

void test("the round's scoring time starts at the first score, after both probes", { skip: process.platform === "win32" }, async context => {
  const rig = await subscriptionRig(context);
  const startedAt: number[] = [];
  await rig.score({}, () => startedAt.push(rig.launched().length));
  assert.equal(startedAt[0], 2);
});

void test("a round refused before any score still ends its start", { skip: process.platform === "win32" }, async context => {
  const rig = await subscriptionRig(context);
  let ended = 0;
  await rig.score({ version: "1.0.0 (Claude Code)" }, () => ended++);
  assert.equal(ended, 1);
});

void test("subscription judge scores on Claude Code 2.1.330 and later", { skip: process.platform === "win32" }, async context => {
  const judge = await subscriptionRig(context);
  for (const version of ["2.1.354", "2.1.330"]) {
    assert.deepEqual(await judge.score({ version: `${version} (Claude Code)` }), { text: '{"arrival":"19:04"}' }, version);
  }
});

void test("subscription judge refuses an older or unreadable Claude Code version by name", { skip: process.platform === "win32" }, async context => {
  const judge = await subscriptionRig(context);
  const refusal = (found: string) =>
    ({ code: "transport_failed", message: `Subscription judge needs Claude Code 2.1.330 or later, found ${found}` });
  for (const [version, found] of [["2.1.329 (Claude Code)", "2.1.329"], ["2.1.354 (Claude Cod)", "an unrecognized version"]] as const) {
    assert.deepEqual(await judge.score({ version }), refusal(found), version);
    assert.deepEqual(judge.launched(), ["--version"], version);
  }
  assert.deepEqual(await judge.round({ version: "2.1.329 (Claude Code)" }), refusal("2.1.329"));
  assert.deepEqual(await judge.score({ versionExit: 1 }), { code: "transport_failed", message: "Subscription judge seat unavailable" });
});

void test("subscription judge names the first reason a score was refused", { skip: process.platform === "win32" }, async context => {
  const judge = await subscriptionRig(context);
  const { captureScore } = await import("../src/judge-subscription-seat.ts");
  const read = (lines: readonly string[], droppedRow = false) => {
    const capture = captureScore();
    for (const line of lines) capture.record(line);
    return capture.finish({ code: 0, diagnostic: "", droppedRow });
  };
  const invalid = (label: string) => ({ status: "no_output", reason: `Subscription judge output was invalid: ${label}`, usage: null });
  const [start, thinking, , , answer, , result] = currentStream;
  const event = (fields: object) => JSON.stringify(fields);
  const startWith = (fields: object) => event({ ...(JSON.parse(start) as object), ...fields });
  const hook = event({ type: "system", subtype: "hook_started" });
  for (const [lines, label] of [
    [[thinking, ...currentStream], "unexpected event system/thinking_tokens"],
    [[...currentStream, thinking], "unexpected event system/thinking_tokens"],
    [[start, hook, answer, result], "unexpected event system/hook_started"],
    [[start, event({ type: "system", subtype: "Hook Started" }), answer, result], "unexpected event system/unknown"],
    [[start, event({ type: "ping" })], "unexpected event ping/unknown"],
    [[start, event({ type: "system", subtype: "a".repeat(58) })], "unexpected event unknown"],
    [[event({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }), ...currentStream], "unexpected event rate_limit_event/unknown"],
    [[start, start], "unexpected event system/init"],
    [[startWith({ model: "other", tools: ["Bash"] })], "wrong model at start"],
    [[startWith({ tools: ["Bash"], mcp_servers: ["server"] })], "tools not empty at start"],
    [[startWith({ mcp_servers: ["server"], plugins: ["plugin"] })], "mcp_servers not empty at start"],
    [[startWith({ plugins: ["plugin"], skills: ["skill"] })], "plugins not empty at start"],
    [[startWith({ skills: ["skill"] })], "skills not empty at start"],
    [["noise", ...currentStream], "a line was not a JSON object"],
    [["[]", ...currentStream], "a line was not a JSON object"],
    [[start, thinking.replace('"uuid":', '"uuid":"other","uuid":'), answer, result], "a line repeated a key"],
    [[start, event({ type: "assistant", message: null }), result], "bad assistant event"],
    [[start, result], "bad result"],
    [[start, answer, event({ type: "result", subtype: "success", is_error: false, result: "score" })], "bad result"],
    [[start, event({ type: "rate_limit_event" }), answer, result], "malformed rate limit data"],
    [[start, event({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } }), answer, result], "overage is in use"],
    [[start, answer], "no result"],
  ] as const) {
    assert.deepEqual(read(lines), invalid(label), label);
  }
  assert.deepEqual(read([start, answer], true), invalid("a row was dropped"));
  assert.deepEqual(read([start, hook], true), invalid("unexpected event system/hook_started"));
  assert.deepEqual(await judge.score({ lines: ["x".repeat(1024 * 1024 + 1), start, answer] }),
    { code: "invalid_scorer_output", message: "Subscription judge output was invalid: a row was dropped" });
  assert.deepEqual(await judge.round({ lines: [start, hook, answer, result] }),
    { code: "invalid_scorer_output", message: "Subscription judge output was invalid: unexpected event system/hook_started" });
  assert.deepEqual(await judge.score({ lines: [start, hook], exit: 1 }), { code: "transport_failed", message: "Subscription judge child failed" });
  assert.deepEqual(await judge.score({ flood: true }), { code: "invalid_scorer_output", message: "CLI output exceeded the stream limit" });
  assert.deepEqual(await judge.score({ changeLauncher: true }), { code: "transport_failed", message: "Review launcher changed" });
});

void test("a judge start may list only the account guard plugin", async () => {
  const { captureScore } = await import("../src/judge-subscription-seat.ts");
  const guard = { name: "cc-plugin-sec-default", source: "cc-plugin-sec-default@builtin" };
  const refused = "Subscription judge output was invalid: plugins not empty at start";
  for (const [name, plugins, reason] of [
    ["no plugin", [], undefined],
    ["the guard", [guard], undefined],
    ["another plugin", [{ name: "other", source: "other@builtin" }], refused],
    ["the guard and a second plugin", [guard, { name: "other", source: "other@builtin" }], refused],
    ["the guard twice", [guard, guard], refused],
    ["its name from another source", [{ name: guard.name, source: "cc-plugin-sec-default@market" }], refused],
    ["its name without a source", [{ name: guard.name }], refused],
    ["no list", guard, refused],
  ] as const) {
    const capture = captureScore();
    for (const line of [JSON.stringify({ ...scoreInit, plugins }), ...scoreStream.slice(1)]) capture.record(line);
    const outcome = capture.finish({ code: 0, diagnostic: "", droppedRow: false });
    assert.equal("reason" in outcome ? outcome.reason : undefined, reason, name);
  }
});

void test("subscription judge reports a reached usage limit over any other reason", { skip: process.platform === "win32" }, async context => {
  const judge = await subscriptionRig(context);
  const [start] = currentStream;
  const limit = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: true } });
  const hook = JSON.stringify({ type: "system", subtype: "hook_started" });
  const { captureScore } = await import("../src/judge-subscription-seat.ts");
  for (const lines of [[limit], [start, hook, limit], [start, limit, hook], [...currentStream, limit]]) {
    for (const [exit, status] of [[0, "no_output"], [1, "unavailable"]] as const) {
      const capture = captureScore();
      for (const line of lines) capture.record(line);
      const outcome = capture.finish({ code: exit, diagnostic: "", droppedRow: false });
      assert.ok("reason" in outcome);
      assert.deepEqual([outcome.status, outcome.reason], [status, "Claude usage limit reached"], `${exit} ${lines.length}`);
    }
  }
  for (const [exit, code] of [[0, "invalid_scorer_output"], [1, "transport_failed"]] as const) {
    assert.deepEqual(await judge.score({ lines: [start, limit], exit }), { code, message: "Claude usage limit reached" }, `${exit}`);
  }
});

void test("subscription fixture qualifies before releasing isolated judge scores", { skip: process.platform === "win32" }, async context => {
  const { executeSubscriptionJudgeRound } = await import("../src/judge-execution.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-judge-control-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "fixture.cjs"), trace = join(root, "trace"), control = join(root, "control");
  writeFileSync(script, `
    const fs = require("node:fs");
    const options = process.argv.slice(2), mode = fs.readFileSync(${JSON.stringify(control)}, "utf8");
    const emit = record => console.log(JSON.stringify(record, null, mode === "multiline-auth" ? 2 : undefined));
    let input = "";
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      // Readers see a record only once its rename lands, so a child killed mid-write leaves no partial line.
      const record = JSON.stringify({args:options,input,cwd:process.cwd(),env:process.env})+"\\n", part = ${JSON.stringify(trace)} + "/." + process.pid;
      fs.writeFileSync(part, record);
      fs.renameSync(part, ${JSON.stringify(trace)} + "/" + String(process.hrtime.bigint()).padStart(24, "0") + "-" + process.pid);
      if (options[0] === "auth" && mode === "auth-exit") {
        emit({loggedIn:true, authMethod:["claude","ai"].join("."), apiProvider:"firstParty"});
        process.exit(7);
      }
      ${claudeProbeFixture('mode === "version"', "2.1.329", '["claude","ai"].join(".")', 'mode !== "login"')}
      if (mode === "timeout" || mode === "undrained") { process.stdin.resume(); return fs.watch(__dirname, () => {}); }
      for (const line of ${JSON.stringify(scoreStream)}) console.log(line);
      if (mode === "overflow") console.log("x".repeat(1048577));
      if (mode === "second" && input.includes("finding-two")) process.exitCode = 1;
    });
  `, { mode: 0o700 });
  const repo = join(root, "repo"), revision = checkout(repo, [["evidence.txt", "fixture evidence\n", "100644"]]);
  writeFileSync(join(repo, "evidence.txt"), "fixture evidence\n");
  await checkoutGit(repo, Date.now() + 5000, ["read-tree", revision]);
  const round = { roundKey: "fixture", targetRef: revision, findings: ["one", "two", "three"].map(name =>
    ({ id: name, summary: `finding-${name}`, severity: "high" as const, locations: ["evidence.txt:1"] })) };
  const ready = join(root, "checkout-ready");
  writeFileSync(join(root, "git"), `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
require("node:fs").watch(__dirname, () => {});
`, { mode: 0o700 });
  let clock = 0, attempt = 0, drains = 0, fired = 0, firstFiredAt: number | undefined;
  const released: (number | undefined)[] = [];
  const baseline = new Map(reviewProcessCensus("launch").after.map(row => [row.pid, row]));
  const ancestors = [baseline.get(1)];
  for (let pid = process.pid; pid > 1; pid = baseline.get(pid)?.parentPid ?? 0) ancestors.push(baseline.get(pid));
  let grantLate: (() => void) | undefined;
  const retained: string[] = [];
  const probes: { probe: string; exitCode: number | null }[] = [];
  let logged: (() => void) | undefined;
  let observeDrainProbe: ((groups: Set<number>) => void) | undefined;
  let stepClock: ((time: number) => void) | undefined;
  const execute = async (mode: string, scores = 1, executeUntil = 20000, publish = () => "") => {
    console.error(`Subscription fixture: ${mode} (${scores} findings, budget ${executeUntil})`);
    retained.length = 0;
    probes.length = 0;
    writeFileSync(control, mode);
    rmSync(trace, { recursive: true, force: true });
    mkdirSync(trace);
    clock = attempt = drains = fired = released.length = 0;
    firstFiredAt = undefined;
    const groups = new Set<number>(), timers = new Map<() => void, number>();
    const drainUntil = executeUntil + 1000;
    const now = () => clock;
    const step = (time: number) => {
      clock = Math.max(clock, time);
      for (const [callback, deadline] of timers) if (deadline <= clock) { timers.delete(callback); fired++; firstFiredAt ??= clock; callback(); }
    };
    stepClock = step;
    const fixture = { kind: "controlled-fixture" as const, role: "JUDGE_SONNET" as const, uid: process.geteuid!(), script,
      fingerprint: reviewLauncherFingerprint(realpathSync(process.execPath)), scriptFingerprint: reviewLauncherFingerprint(script) };
    const readySignal = new AbortController();
    const checkoutTimeout = mode === "checkout-window";
    const scoreTimeout = mode === "timeout" || mode === "undrained";
    const childReady = checkoutTimeout || scoreTimeout ? (async () => {
      while (!readySignal.signal.aborted) {
        if (checkoutTimeout ? existsSync(ready) : traceText(trace).includes('"input":"VERIFIED EVIDENCE')) {
          step(2000);
          if (checkoutTimeout && fired === 0) step(executeUntil);
          return;
        }
        await checkpoint();
      }
    })() : undefined;
    const previousPath = process.env.PATH;
    if (checkoutTimeout) process.env.PATH = [root, previousPath].join(delimiter);
    const result = await executeSubscriptionJudgeRound({ ...round, findings: round.findings.slice(0, scores) }, repo, publish, {
      fixture,
      signal: context.signal, now, schedule(deadline, callback) {
        if (deadline - now() <= DRAIN_PROBE_MS) {
          const retry = setImmediate(() => {
            observeDrainProbe?.(groups);
            callback();
          });
          return () => clearImmediate(retry);
        }
        timers.set(callback, deadline);
        return () => { timers.delete(callback); };
      }, executeUntil, drainUntil, launchUntil: left => clock + 2000 * left <= executeUntil ? clock + 2000 : clock,
      onProbe: reading => probes.push(reading),
      unverifiedDrain: path => { drains++; if (path) { retained.push(path); logged?.(); } },
      readProcessRows(phase) {
        if (mode === "delay" && phase === "drain" && clock === executeUntil - 8100 && traceText(trace).includes("finding-one")) clock += 900;
        if (["undrained", "checkout-window"].includes(mode) && phase === "drain" && clock >= 2000) {
          step(drainUntil);
          return [undefined];
        }
        return [...ancestors, ...[...groups].flatMap(pid => preparationGroupGone(pid) ? [] : inspectReviewProcess(pid) ?? [])];
      },
      gate: (start, role) => {
        attempt++;
        if (attempt === 17 && mode === "gate-timeout") throw new DOMException("Gate deadline expired", "TimeoutError");
        if (attempt === 12 && mode === "evidence-budget") clock = executeUntil;
        if (attempt === 2 && mode === "drift" || role === "seat" && mode === "score-drift" && traceText(trace).includes("finding-one")) writeFileSync(script, readFileSync(script));
        if (role === "seat" && mode === "descriptor") fixture.uid = -1;
        if (role === "seat" && mode === "delay" && traceText(trace).includes("finding-one")) clock = executeUntil - 3900;
        if (attempt === 1 && mode === "pending") {
          step(executeUntil);
          const waiting = Promise.withResolvers<void>();
          grantLate = waiting.resolve;
          return waiting.promise.then(() => Promise.resolve(start(pid => released.push(pid))));
        }
        let rejectAfterSpawn: ((error: Error) => void) | undefined;
        const denied = new Promise<never>((_resolve, reject) => { rejectAfterSpawn = reject; });
        const child = start(pid => {
          released.push(pid);
          if (pid) { groups.clear(); groups.add(pid); }
          if (pid && attempt === 1 && mode === "qualification-shortfall") clock = 1001;
          if (pid && role === "seat" && mode === "late-reject") rejectAfterSpawn?.(new Error("Admission lost"));
          if (!pid || !["timeout", "undrained", "checkout-window"].includes(mode) || (role === "seat") === (mode === "checkout-window")) return;
          const owned = inspectReviewProcess(pid);
          context.after(() => { if (owned && inspectReviewProcess(pid)?.birth === owned.birth) signalCalibrationProcess(owned); });
        });
        return Promise.race([Promise.resolve(child), denied]);
      },
    }).finally(async () => {
      if (checkoutTimeout) process.env.PATH = previousPath;
      readySignal.abort();
      await childReady;
    });
    const rows = readTraceRows(trace);
    return { result, rows, scores: rows.filter(row => row.input).length };
  };
  async function verifyLifecycle() {
    const { classifyJudgeSeatFailures, JudgeSeatFailure } = await import("../src/judge-seat-supervisor.ts");
    const cleanupFailure = new JudgeSeatFailure("transport_failed", "Scratch rename failed");
    const exitFailure = new JudgeSeatFailure("budget_exhausted", "Exit unverified at drain cutoff");
    assert.equal(classifyJudgeSeatFailures(new Map([[cleanupFailure.code, cleanupFailure], [exitFailure.code, exitFailure]])), exitFailure);
    const pending = await execute("pending", 0);
    grantLate?.();
    await Promise.resolve();
    assert.deepEqual([!pending.result.ok && pending.result.code, released], ["budget_exhausted", [undefined]]);
    const rename = fs.renameSync.bind(fs);
    const verifyCleanup = context.mock.method(fs, "renameSync", (source: string, target: string) => {
      assert.ok([...released].every(pid => !pid || !inspectReviewProcess(pid)));
      rename(source, target);
    });
    syncBuiltinESMExports();
    try {
      const late = await execute("late-reject");
      assert.deepEqual([!late.result.ok && late.result.code, existsSync(late.rows[0]!.cwd)], ["transport_failed", false]);
      assert.ok(verifyCleanup.mock.callCount() > 0);
    } finally {
      verifyCleanup.mock.restore();
      syncBuiltinESMExports();
    }
    const { result: staleScore } = await execute("success", 1, 20000, () => { clock = 20000; return ""; });
    assert.equal(!staleScore.ok && staleScore.code, "budget_exhausted");
    const expireCleanup = context.mock.method(fs, "renameSync", (source: string, target: string) => {
      rename(source, target);
      clock = 21000;
    });
    syncBuiltinESMExports();
    try {
      const cleanup = await execute("success", 0);
      assert.equal(!cleanup.result.ok && cleanup.result.code, "budget_exhausted");
      assert.ok(retained.length > 0 && retained.every(existsSync));
      for (const path of retained) rmSync(path, { recursive: true, force: true });
    } finally {
      expireCleanup.mock.restore();
      syncBuiltinESMExports();
    }
  }
  await verifyLifecycle();
  const rejected = await execute("gate-timeout", 2);
  assert.deepEqual([!rejected.result.ok && rejected.result.code, attempt, released.length, rejected.scores],
    ["budget_exhausted", 17, 16, 0]);
  const expected = "judge:sha256:b42e018ca82eaedc3661ac8188fe5cf21e322c13686a19c45459b6f14df40e3d";
  const priorApiKey = process.env.ANTHROPIC_API_KEY;
  const priorEndpoint = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "fixture-inherited-key";
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:43111";
  const result = await execute("multiline-auth", 2).finally(() => {
    if (priorApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = priorApiKey;
    if (priorEndpoint === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = priorEndpoint;
  });
  assert.ok(result.result.ok, JSON.stringify(result.result));
  assert.equal(result.result.decision.judgeVersion, expected);
  assert.deepEqual([result.result.cost.costUsd, result.scores, result.result.decision.judgments.length], [null, 2, 2]);
  for (const row of result.rows.slice(2)) {
    assert.deepEqual(row.args, ["-p", "--model", "claude-sonnet-5-6", "--effort", "high", "--permission-mode", "plan",
      "--restricted", "--safe-mode", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--setting-sources", "", "--disable-slash-commands", "--settings", JSON.stringify({
        disableAllHooks: true, enableAllProjectMcpServers: false, enabledPlugins: {
          "cc-plugin-agents-md@builtin": false, "cc-plugin-privacy@builtin": false, "cc-plugin-plugin-authoring@builtin": false,
          "cc-plugin-verbs@builtin": false, "cc-plugin-flag-gate@builtin": false, "cc-plugin-flag@builtin": false,
        },
      }),
      "--no-session-persistence", "--output-format", "stream-json", "--verbose"]);
    assert.match(row.input, /^VERIFIED EVIDENCE/u);
  }
  assert.deepEqual(result.rows.slice(0, 2).map(row => [row.args, row.input]), [[["--version"], ""], [["auth", "status", "--json"], ""]]);
  for (const row of result.rows) {
    assert.equal(row.env.HOME, row.cwd);
    const explicit = Object.keys(row.env).filter(key => !["PWD", "SHLVL", "__CF_USER_TEXT_ENCODING", "_", "NODE_V8_COVERAGE"].includes(key));
    assert.deepEqual(explicit.sort(), ["ANTHROPIC_CONFIG_DIR", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_CLAUDE_MDS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CONFIG_DIR",
      "DISABLE_AUTOUPDATER", "HOME", "PATH", "TMPDIR", "XDG_CONFIG_HOME"]);
    assert.equal(existsSync(row.cwd), false);
  }
  assert.equal(drains, 0);
  const failedProbe = await execute("auth-exit");
  assert.deepEqual([!failedProbe.result.ok && failedProbe.result.code, failedProbe.scores, probes.at(-1)?.exitCode, drains],
    ["transport_failed", 0, 7, 0]);
  for (const [mode, count, released, evidenceAt] of [["version", 0, 0, 0], ["login", 1, 0, 0], ["drift", 1, 0, 0], ["descriptor", 1, 0, 0],
    ["score-drift", 3, 1, 0], ["overflow", 1, 1, 0], ["second", 3, 2, 0], ["delay", 3, 1, 20000 - 8100]] as const) {
    const { result, scores } = await startEvidenceAt(evidenceAt, () => execute(mode, count));
    assert.deepEqual([result.ok, scores], [false, released], mode);
  }
  async function startEvidenceAt(time: number, run: () => ReturnType<typeof execute>) {
    const makeScratch = fs.mkdtempSync.bind(fs);
    const allocate = context.mock.method(fs, "mkdtempSync", (prefix: string) => {
      if (basename(prefix) === "cairn-judge-evidence-") clock = Math.max(clock, time);
      return makeScratch(prefix);
    });
    syncBuiltinESMExports();
    try { return await run(); } finally { allocate.mock.restore(); syncBuiltinESMExports(); }
  }
  async function withDelayedScoreClose() {
    const registerOnce = Reflect.get(EventEmitter.prototype, "once");
    const probesBeforeClose = 800;
    let deliverClose: (() => void) | undefined;
    let closedPid: number | undefined;
    let probes = 0;
    observeDrainProbe = groups => {
      if (closedPid === undefined) return;
      groups.delete(closedPid);
      if (++probes === probesBeforeClose) deliverClose?.();
    };
    const delayClose = context.mock.method(EventEmitter.prototype, "once", function (
      this: EventEmitter & Partial<ChildProcess>, event: string | symbol, listener: (...args: unknown[]) => void,
    ) {
      return registerOnce.call(this, event, event === "close" && this.spawnargs?.includes(script) && this.spawnargs.includes("-p")
        ? (...args: unknown[]) => {
          closedPid = this.pid;
          deliverClose = () => listener.apply(this, args);
        }
        : listener);
    });
    try {
      const outcome = await execute("timeout");
      assert.equal(fired, 1, "The drain cutoff fired before the delayed close");
      assert.equal(probes, probesBeforeClose, "The delayed close was not delivered");
      return outcome;
    } finally {
      delayClose.mock.restore();
      observeDrainProbe = undefined;
    }
  }
  for (const mode of ["timeout", "undrained"] as const) {
    const outcome = mode === "timeout" ? await withDelayedScoreClose() : await execute(mode);
    assert.ok(!outcome.result.ok && fired === (mode === "undrained" ? 2 : 1));
    assert.equal(outcome.result.code, "budget_exhausted");
    assert.equal(existsSync(outcome.rows[0]!.cwd), mode === "undrained");
    assert.equal(retained.includes(outcome.rows[0]!.cwd), mode === "undrained");
    assert.equal(drains, { timeout: 0, undrained: 2 }[mode]);
    for (const path of retained) rmSync(path, { recursive: true, force: true });
    context.after(() => rmSync(outcome.rows[0]!.cwd, { recursive: true, force: true }));
  }
  assert.equal((await execute("success", 2, 3000)).rows.length, 0);
  const exhausted = await execute("evidence-budget");
  assert.deepEqual([!exhausted.result.ok && exhausted.result.code, released.slice(11)], ["budget_exhausted", [undefined]]);
  const checkoutWindow = await execute("checkout-window");
  assert.deepEqual([!checkoutWindow.result.ok && checkoutWindow.result.code, firstFiredAt, fired, drains, checkoutWindow.scores],
    ["budget_exhausted", 2000, 2, 1, 0]);
  for (const path of retained) rmSync(path, { recursive: true, force: true });
  assert.ok(existsSync(ready));
  async function inspectPreGitShortfall() {
    const makeScratch = fs.mkdtempSync.bind(fs);
    const allocate = context.mock.method(fs, "mkdtempSync", (prefix: string) => {
      if (basename(prefix) === "cairn-judge-evidence-") clock = 18_001;
      return makeScratch(prefix);
    });
    syncBuiltinESMExports();
    try {
      const { result } = await execute("success");
      assert.ok(allocate.mock.calls.length > 1 && allocate.mock.calls.every(call => call.result && !existsSync(call.result)));
      return result.ok ? result : { code: result.code, message: result.message };
    } finally { allocate.mock.restore(); syncBuiltinESMExports(); }
  }
  async function inspectSlowReclamation() {
    const reclamation = Promise.withResolvers<never>();
    const reported = Promise.withResolvers<void>();
    logged = reported.resolve;
    const paths: string[] = [];
    const remove = context.mock.method(fsPromises, "rm", (path: string) => {
      paths.push(path);
      if (paths.length === 2) {
        assert.ok(stepClock);
        stepClock(21_000);
      }
      return reclamation.promise;
    });
    syncBuiltinESMExports();
    try {
      const decision = await execute("success", 0);
      reclamation.reject(new Error("Reclamation failed"));
      await reported.promise;
      return [!decision.result.ok && decision.result.code, retained.length, paths.length,
        paths.every(path => retained.includes(path) && path.endsWith(".retired") && existsSync(path))];
    } finally {
      remove.mock.restore();
      syncBuiltinESMExports();
      logged = undefined;
      for (const path of new Set([...retained, ...paths])) rmSync(path, { recursive: true, force: true });
    }
  }
  const reservation = (await execute("qualification-shortfall", 1, 7000)).result;
  assert.deepEqual([!reservation.ok && reservation.code, await inspectPreGitShortfall(), await inspectSlowReclamation()],
    ["budget_exhausted", { code: "budget_exhausted", message: "budget_exhausted" }, ["budget_exhausted", 2, 2, true]]);
  rmSync(trace, { recursive: true, force: true });
  mkdirSync(trace);
  const missingFixture = await executeSubscriptionJudgeRound(round, repo, () => "");
  assert.deepEqual([!missingFixture.ok && missingFixture.code, readdirSync(trace)], ["transport_failed", []]);
});

void test("native judge refuses a drifting registry or launcher before releasing a child", { skip: process.platform === "win32" }, async context => {
  const { withNativeSubscriptionSeat } = await import("../src/judge-subscription-seat.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-native-judge-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "node");
  fs.copyFileSync(realpathSync(process.execPath), command);
  chmodSync(command, 0o700);
  const registryPath = join(root, "models.env");
  const pins = "MODEL_JUDGE_SONNET=claude-sonnet-5-6\nEFFORT_JUDGE_SONNET=high\nPOOL_JUDGE_SONNET=claude-cap\n";
  const fingerprint = reviewLauncherFingerprint(command);
  const work = { executeUntil: 105_000, drainUntil: 119_000, launchUntil: () => 2_000, now: () => 0, signal: context.signal,
    schedule: () => () => {}, gate: () => assert.fail("Started a child"), unverifiedDrain: () => assert.fail("No child to drain") };
  for (const [registry, digest, message] of [
    [pins.replace("claude-cap", "dollars"), fingerprint, "Subscription judge registry pins do not match"],
    [pins, "bad-fingerprint", { code: "transport_failed", message: "Subscription judge launcher fingerprint changed" }],
  ] as const) {
    writeFileSync(registryPath, registry, { mode: 0o600 });
    await assert.rejects(withNativeSubscriptionSeat(work, { command, fingerprint: digest, registryPath, profile: root }, 1,
      () => assert.fail("Released the judge before readiness")), typeof message === "string" ? { message } : message);
  }
});

/** A judge whose configured command is a real link; the script fixture runs where the resolved binary would. */
async function linkedJudge(context: TestContext) {
  const { withNativeSubscriptionSeat } = await import("../src/judge-subscription-seat.ts");
  const judge = await subscriptionRig(context);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-linked-judge-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const [home, profile, links, versions] = ["home", "profile", "links", "versions"].map(name => {
    mkdirSync(join(root, name), { mode: 0o700 });
    return join(root, name);
  }) as [string, string, string, string];
  const account = os.userInfo();
  const userInfo = context.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  syncBuiltinESMExports();
  context.after(() => { userInfo.mock.restore(); syncBuiltinESMExports(); });
  const registryPath = join(root, "models.env");
  writeFileSync(registryPath, "MODEL_JUDGE_SONNET=claude-sonnet-5-6\nEFFORT_JUDGE_SONNET=high\nPOOL_JUDGE_SONNET=claude-cap\n", { mode: 0o600 });
  const header = process.platform === "darwin" ? [0xcf, 0xfa, 0xed, 0xfe] : [0x7f, 0x45, 0x4c, 0x46];
  const install = (name: string) => {
    const path = join(versions, name);
    writeFileSync(path, Buffer.concat([Buffer.from(header), Buffer.from(name)]), { mode: 0o700 });
    return path;
  };
  const first = install("first"), second = install("second"), link = join(links, "claude");
  const point = (target: string) => { rmSync(link, { force: true }); symlinkSync(target, link); };
  point(first);
  let script = "";
  const binaries: string[] = [];
  // Every new child runs this initializer before its spawn call, which is where this test can swap the binary.
  const emitters = EventEmitter as unknown as { init(this: object, options?: unknown): void };
  const initialize = Reflect.get(emitters, "init");
  context.mock.method(emitters, "init", function (this: object, options?: unknown) {
    initialize.call(this, options);
    const original = Reflect.get(this, "spawn") as ((options: { args: string[] }) => unknown) | undefined;
    if (typeof original !== "function") return;
    Reflect.set(this, "spawn", (launch: { args: string[] }) => {
      // The permit wrapper is /bin/sh -c <script> cairn <binary> ...; only the binary is replaced.
      if (launch.args[0] === "/bin/sh" && launch.args[3] === "cairn") binaries.push(...launch.args.splice(4, 1, process.execPath, script));
      return original.call(this, launch);
    });
  });
  return {
    root, home, profile, registryPath, links, first, second, link, point,
    launched: judge.launched,
    environments: judge.environments,
    async score(launcher: { command: string; fingerprint?: string; account?: string; organization?: string; profile?: string },
      beforeLaunch: (launch: number) => void = () => {}, seat: SeatScript = {}) {
      const { fixture, gate, ...work } = judge.prepare(seat);
      script = fixture.script;
      binaries.length = 0;
      let launches = 0;
      const changingGate: SeatProcessGate = (start, role) => { beforeLaunch(++launches); return gate(start, role); };
      try {
        const text = await withNativeSubscriptionSeat({ ...work, gate: changingGate }, { registryPath, profile, ...launcher }, 1,
          score => score("prompt"));
        return { text, binaries: [...binaries] };
      } catch (error) {
        const { code, message } = error as { code?: string; message: string };
        return { code, message, binaries: [...binaries] };
      }
    },
  };
}

const scored = (binary: string) => ({ text: '{"arrival":"19:04"}', binaries: [binary, binary, binary] });

void test("native judge launches the file Claude Code's link names, with or without a configured fingerprint",
  { skip: process.platform === "win32" }, async context => {
    const judge = await linkedJudge(context);
    const fingerprint = reviewLauncherFingerprint(judge.first);
    for (const [name, launcher] of [
      ["no fingerprint", { command: judge.link }],
      ["a matching fingerprint through a link", { command: judge.link, fingerprint }],
      ["a matching fingerprint on a direct path", { command: judge.first, fingerprint }],
    ] as const) assert.deepEqual(await judge.score(launcher), scored(judge.first), name);
  });

void test("native judge refuses a wrong fingerprint, a missing link target and a writable link folder before any launch",
  { skip: process.platform === "win32" }, async context => {
    const judge = await linkedJudge(context);
    assert.deepEqual(await judge.score({ command: judge.link, fingerprint: "a".repeat(64) }),
      { code: "transport_failed", message: "Subscription judge launcher fingerprint changed", binaries: [] });
    chmodSync(judge.links, 0o777);
    assert.deepEqual(await judge.score({ command: judge.link }),
      { code: undefined, message: "Seat credential temp directory is inaccessible", binaries: [] });
    chmodSync(judge.links, 0o700);
    judge.point(join(judge.root, "removed"));
    const missing = await judge.score({ command: judge.link });
    assert.deepEqual([missing.code, missing.binaries], ["ENOENT", []]);
  });

void test("native judge keeps a round on the binary it resolved when the link moves", { skip: process.platform === "win32" }, async context => {
  const judge = await linkedJudge(context);
  const moveAfterVersion = (launch: number) => { if (launch === 2) judge.point(judge.second); };
  assert.deepEqual(await judge.score({ command: judge.link }, moveAfterVersion), scored(judge.first));
  assert.deepEqual(await judge.score({ command: judge.link }), scored(judge.second));
});

void test("native judge releases nothing more once its binary is replaced or removed", { skip: process.platform === "win32" }, async context => {
  const judge = await linkedJudge(context);
  for (const [name, target, change] of [
    ["replaced", judge.first, () => writeFileSync(judge.first, readFileSync(judge.second))],
    ["removed", judge.second, () => rmSync(judge.second)],
  ] as const) {
    judge.point(target);
    assert.deepEqual(await judge.score({ command: judge.link }, launch => { if (launch === 2) change(); }),
      { code: "transport_failed", message: "Review launcher changed", binaries: [target] }, name);
    assert.deepEqual(judge.launched(), ["--version"], name);
  }
});

/** Runs one score as that platform up to the first launch, where the folder and environment are already chosen. */
async function scoreAs(judge: Awaited<ReturnType<typeof linkedJudge>>, platform: "darwin" | "linux",
  launcher: { account?: string; profile?: string } = {}, seat: SeatScript = {}) {
  const host = Object.getOwnPropertyDescriptor(process, "platform")!;
  const header = platform === "darwin" ? [0xcf, 0xfa, 0xed, 0xfe] : [0x7f, 0x45, 0x4c, 0x46];
  writeFileSync(judge.first, Buffer.from(header));
  Object.defineProperty(process, "platform", { ...host, value: platform });
  const restore = () => Object.defineProperty(process, "platform", host);
  try { return await judge.score({ command: judge.first, ...launcher }, restore, seat); }
  finally { restore(); }
}

const platforms = ["darwin", "linux"] as const;

void test("native judge with an account setting scores only on a login that reports that account",
  { skip: process.platform === "win32" }, async context => {
    const judge = await linkedJudge(context);
    const account = "judge@example.invalid";
    const other = "The review judge is signed in to another account than its setting names";
    const unnamed = "Claude reported no account for the review judge";
    for (const [name, setting, email, expected] of [
      ["the named account", account, "JUDGE@example.invalid", undefined],
      ["another account", account, "other@example.invalid", other],
      ["no email", account, undefined, unnamed],
      ["an empty email", account, "", unnamed],
      ["no email and no setting", undefined, undefined, undefined],
    ] as const) {
      const result = await judge.score({ command: judge.first, ...(setting && { account: setting }) }, () => {},
        email === undefined ? {} : { email });
      assert.deepEqual([result.message, judge.launched()],
        [expected, expected === undefined ? ["--version", "auth", "-p"] : ["--version", "auth"]], name);
    }
    const organization = "00000000-0000-4000-8000-00000000000a";
    const elsewhere = "00000000-0000-4000-8000-00000000000b";
    const otherOrganization = "The review judge is signed in to another organization than its setting names";
    const noOrganization = "Claude reported no organization for the review judge";
    for (const [name, setting, email, orgId, expected] of [
      ["the named organization", organization, account, organization.toUpperCase(), undefined],
      ["another organization", organization, account, elsewhere, otherOrganization],
      ["no organization", organization, account, undefined, noOrganization],
      ["an empty organization", organization, account, "", noOrganization],
      ["no organization setting", undefined, account, elsewhere, undefined],
      ["another account and organization", organization, "other@example.invalid", elsewhere, other],
    ] as const) {
      const result = await judge.score({ command: judge.first, account, ...(setting && { organization: setting }) }, () => {},
        { email, ...(orgId !== undefined && { orgId }) });
      assert.deepEqual([result.message, judge.launched()],
        [expected, expected === undefined ? ["--version", "auth", "-p"] : ["--version", "auth"]], name);
    }
  });

void test("native judge with an account setting refuses the default login folder", { skip: process.platform === "win32" }, async context => {
  const judge = await linkedJudge(context);
  const folder = join(judge.home, ".claude");
  mkdirSync(folder, { mode: 0o700 });
  for (const platform of platforms) {
    const result = await scoreAs(judge, platform, { account: "judge@example.invalid", profile: folder }, { email: "judge@example.invalid" });
    assert.deepEqual([result.message, judge.launched()], ["A review judge with an account setting needs its own login folder", []], platform);
    assert.equal((await scoreAs(judge, platform, { profile: folder })).message, undefined, `${platform} without the setting`);
  }
});

void test("native judge gives a named login folder the home its platform needs and no shared sign-in profile",
  { skip: process.platform === "win32" }, async context => {
    const judge = await linkedJudge(context);
    for (const platform of platforms) {
      assert.equal((await scoreAs(judge, platform)).message, undefined, platform);
      const launches = judge.environments();
      assert.equal(launches.length, 3, platform);
      for (const { env } of launches) {
        const scratch = env.TMPDIR;
        assert.deepEqual([env.HOME, env.USER, env.LOGNAME, env.CLAUDE_CONFIG_DIR, env.ANTHROPIC_CONFIG_DIR],
          platform === "darwin" ? [judge.home, os.userInfo().username, os.userInfo().username, judge.profile, scratch]
            : [scratch, undefined, undefined, judge.profile, scratch], platform);
      }
      assert.equal(launches[1]!.first, platform === "darwin" ? "--restricted" : "auth", platform);
    }
  });

void test("native judge applies the machine policy rule to the folder it really uses", { skip: process.platform === "win32" }, async context => {
  const judge = await linkedJudge(context);
  const run = async () => (await judge.score({ command: judge.first })).message;
  const shared = join(judge.home, ".claude");
  mkdirSync(shared, { mode: 0o700 });
  writeFileSync(join(shared, "remote-settings.json"), '{"model":"other"}');
  assert.equal(await run(), undefined, "a real policy in the default folder");
  const remote = join(judge.profile, "remote-settings.json");
  writeFileSync(remote, "{}\n");
  assert.equal(await run(), undefined, "an empty remote policy");
  writeFileSync(remote, '{"model":"other"}');
  assert.equal(await run(), "Subscription judge seat could not be qualified", "a real remote policy");
  rmSync(remote);
  for (const name of ["settings.json", "settings.local.json", "managed-settings.json"]) {
    writeFileSync(join(judge.profile, name), "{}");
    assert.equal(await run(), "Subscription judge seat could not be qualified", name);
    assert.deepEqual(judge.launched(), [], name);
    rmSync(join(judge.profile, name));
  }
});

// Claude Code 2.1.358 on a pool with no account left, as TeamClaude 1.1.37 words it; IDs and unread fields dropped.
const poolRefusal = "API Error: Request rejected (429) · No account can serve this request for claude-sonnet-5-6: all 3 accounts are at their quota or rate limit. Quota resets in 1h.";
const usedUpStream = [JSON.stringify(scoreInit),
  JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: poolRefusal }] }, error: "rate_limit" }),
  JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: poolRefusal })];
const route = { env: { ANTHROPIC_AUTH_TOKEN: "stand-in-route-token", HTTPS_PROXY: "http://127.0.0.1:1" } };

async function pooledRig(context: TestContext) {
  const rig = await subscriptionRig(context);
  const { withPooledSeat } = await import("../src/judge-subscription-seat.ts");
  async function score(seat: SeatScript) {
    const { fixture, ...work } = rig.prepare({ authMethod: "oauth_token", ...seat });
    try {
      return await withPooledSeat(work, { command: realpathSync(process.execPath), prefix: [fixture.script], check() {} }, route, 1,
        async run => ({ answer: await run("prompt") }));
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      return { code, message };
    }
  }
  return { ...rig, score };
}

void test("the pooled Claude judge scores with the route's environment in a scratch home that is gone afterwards",
  { skip: process.platform === "win32" }, async context => {
    const judge = await pooledRig(context);
    assert.deepEqual(await judge.score({}), { answer: '{"arrival":"19:04"}' });
    assert.deepEqual(judge.launched(), ["--version", "auth", "-p"]);
    for (const { env } of judge.environments()) {
      assert.equal(env.CLAUDE_CONFIG_DIR, env.HOME);
      assert.ok(env.HOME!.includes("cairn-judge-"));
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, route.env.ANTHROPIC_AUTH_TOKEN);
      assert.equal(env.HTTPS_PROXY, route.env.HTTPS_PROXY);
      assert.equal(env.USER, undefined);
      assert.ok(!existsSync(env.HOME!));
    }
  });

void test("the pooled Claude judge refuses a seat that reports a machine login", { skip: process.platform === "win32" }, async context => {
  const judge = await pooledRig(context);
  const result = await judge.score({ authMethod: ["claude", "ai"].join(".") });
  assert.deepEqual(result, { code: "transport_failed", message: "Subscription judge seat unavailable" });
  assert.deepEqual(judge.launched(), ["--version", "auth"]);
});

void test("the pooled Claude judge names a used-up pool a usage limit, and no other seat or throttle is read so",
  { skip: process.platform === "win32" }, async context => {
    const judge = await pooledRig(context);
    const reason = async (lines: readonly string[]) => (await judge.score({ lines, exit: 1 }) as { message: string }).message;
    assert.equal(await reason(usedUpStream), "Claude usage limit reached");
    const throttled = usedUpStream.map(line => line.replaceAll("Request rejected (429)",
      "Server is temporarily limiting requests (not your usage limit)"));
    assert.equal(await reason(throttled), "Subscription judge child failed");
    const { captureScore } = await import("../src/judge-subscription-seat.ts");
    const own = captureScore();
    for (const line of usedUpStream) own.record(line);
    assert.deepEqual(own.finish({ code: 1, diagnostic: "", droppedRow: false }),
      { status: "unavailable", reason: "Subscription judge child failed" });
  });

void test("a round the pooled Claude seat scores carries the Sonnet judge's version", { skip: process.platform === "win32" }, async context => {
  const judge = await pooledRig(context);
  const { withPooledSeat } = await import("../src/judge-subscription-seat.ts");
  const { nativeJudgeIdentity, withQualifiedPooledJudge } = await import("../src/judge-execution.ts");
  const { fixture, gate, unverifiedDrain, ...work } = judge.prepare({ authMethod: "oauth_token", lines: scoreStream });
  const permit = { supervise: (run: (...args: unknown[]) => unknown) => run(gate, unverifiedDrain, context.signal, () => {}) };
  const result = await withQualifiedPooledJudge<Awaited<ReturnType<SubscriptionRound>>>(
    permit as unknown as Parameters<typeof withQualifiedPooledJudge>[0], work, { command: "/unused", registryPath: "/unused" }, route, 1,
    execute => execute(judge.recordedRound, judge.repo, () => "2026-12-24T00:00:00.000Z"),
    (permitted, _launcher, gateway, count, score) => withPooledSeat(permitted,
      { command: realpathSync(process.execPath), prefix: [fixture.script], check() {} }, gateway, count, score));
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.decision.judgeVersion, nativeJudgeIdentity.judgeVersion);
});
