import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { defaultReviewModelSettings } from "@cairn/contract";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { createCredentialDirectory, credentialEndpoint, pausedSeatIds, provisionReviewAdmission, receiptWatch, resolveWindowsReviewGit, ReviewAdmission,
  reviewPanelProfile, reviewPanelRoster, resolveReviewRoster, REVIEW_SEAT_SCRATCH_PREFIX, reviewSeatScratchRoot, runReviewPreparation, writeOwnerCredential } from "@cairn/critic-harness";
import { AtomicOpenError, startWindowsJobTool } from "@cairn/host-service/windows-job-tool";
import { activateReviewAdmission } from "../src/review-panel/activate.ts";
import { runCalibrationCommand } from "../src/review-panel/calibration.ts";
import { launchSeat, panelPreparationGate, panelSeatGate, runCalibrationPanel, runReviewPanelCommand, reviewSeatUnavailable, missingCredentialHandoff, type ReviewExecution } from "../src/review-panel/command.ts";
import { parseReviewCallerOptions, parseReviewPanelOptions, selectReviewPanel } from "../src/review-panel/options.ts";
import { openSeatLogins, readSeatLogin } from "@cairn/connector/review-seat-login";
import { roundStopReason, seatReceipt, sharedStep, stoppedSeatOutcome } from "../src/review-panel/round-stop.ts";
import { preparationGateFor } from "../src/review-panel/windows-gate.ts";
import { gitIn } from "./support/backup-sandbox.mts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";

const windows = { skip: process.platform !== "win32" };

void test("A failed Windows seat preparation leaves another seat running", async () => {
  const panel = new AbortController();
  const failed = new Error("Preparation output exceeded its limit");
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch(_request, signal, start, role) {
      assert.equal(role, "preparation");
      signal.throwIfAborted();
      return Promise.resolve(start(() => {}));
    },
  };
  const prepare = (seat: string) => panelPreparationGate(admission, "fixture-round", panel.signal, panel,
    { deadline: 100, unverifiedDrain: () => assert.fail("Verified preparation reported unverified drain") }, seat);
  const healthy = prepare("sonnet")(async () => {
    entered.resolve();
    const result = await finish.promise;
    panel.signal.throwIfAborted();
    return result;
  });
  await entered.promise;
  try { await assert.rejects(prepare("codex")(() => Promise.reject(failed)), error => error === failed); }
  finally { finish.resolve("sonnet still running"); }
  assert.equal(await healthy, "sonnet still running");
  assert.equal(panel.signal.aborted, false);
  const unsettled = panelPreparationGate(admission, "fixture-round", panel.signal, panel, undefined, "codex");
  await assert.rejects(unsettled(() => Promise.reject(failed)), error => error === failed);
  const exit = { status: "harness_error", reason: "Seat exit unverified" } as const;
  assert.deepEqual([roundStopReason(panel.signal), stoppedSeatOutcome(exit, panel.signal, "codex")],
    ["Seat preparation failed for seat codex", exit]);
});

void test("Windows panel defaults to the CLI seats and any direct seat that is not paused", windows, () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "fixture-round"];
  const parse = (...extra: string[]) => {
    const options = parseReviewPanelOptions([...args, ...extra]);
    assert.ok(options !== "help");
    return options.seats.map(seat => seat.id);
  };
  const neon = pausedSeatIds.includes("gemini-4-neon") ? [] : ["gemini-4-neon"];
  assert.deepEqual(parse(), ["codex-gpt-6.2-sol", ...neon, "sonnet", "conventions", "neon-agy"]);
  assert.deepEqual(parse("--exclude", "sonnet"), ["codex-gpt-6.2-sol", ...neon, "conventions", "neon-agy"]);
  assert.deepEqual(parse("--include", "musewonder-1.0"), ["musewonder-1.0"]);
  assert.deepEqual(parse("--include", "muse-ember-1.1"), ["muse-ember-1.1"]);
});

void test("Windows seat transport refusal settles only the seat and admission failure aborts the panel", windows, async () => {
  const panel = new AbortController();
  const refusal = new Error("Seat request was refused");
  const failure = new Error("Admission refused the worker");
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch(_request, _signal, start, role) {
      assert.equal(role, "seat");
      return Promise.resolve(start(() => { throw failure; }));
    },
  };
  const gate = panelSeatGate(admission, "fixture", panel.signal, panel, "gemini-4-neon", () => {});
  await assert.rejects(gate(() => { throw refusal; }), error => error === refusal);
  assert.equal(panel.signal.aborted, false);
  await assert.rejects(gate(record => record(42)), error => error === failure);
  const reason = panel.signal.reason as Error;
  assert.deepEqual([reason.message, reason.cause], ["Launch refused for seat gemini-4-neon", failure]);
});

void test("Windows panel names a missing owner handoff for an API seat", windows, async context => {
  const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fixture-round",
    "--include", "qwen3.8"]);
  assert.ok(options !== "help");
  const seats = reviewPanelRoster.filter(seat => seat.id === "gemini-4-neon" || seat.id === "qwen3.8-gw");
  assert.equal(seats.length, 2);
  const seatContext = { repo: process.cwd(), head: "", baseRef: "", prompt: "", timeoutMs: 1, signal: context.signal,
    processGate: () => assert.fail("Unavailable API seat entered admission") };
  const profile = reviewPanelProfile({ seatIds: seats.map(seat => seat.id) });
  for (const seat of seats) {
    const result = await launchSeat(seat, seatContext, options, { direct: undefined, gateway: undefined }, profile);
    assert.deepEqual(result.outcome, { status: "unavailable", reason: "Seat credential handoff is unavailable" });
  }
});

void test("a Windows gateway handoff is checked per reviewer", context => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-gateway-handoff-")));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const baseUrl = "http://127.0.0.1:4142/v1";
  const owner = createCredentialDirectory(scratch);
  const credentialHeaderFile = writeOwnerCredential(owner, "gateway", credentialEndpoint("gateway", baseUrl), "fixture-secret");
  const routes = { gateway: { kind: "gateway" as const, baseUrl, credentialHeaderFile }, direct: undefined };
  const unavailable = { ...routes, gateway: undefined };
  const login = { kind: "own", reviewGateway: true } as const;
  const roster = resolveReviewRoster([
    { provider: "gateway", model: "glm-5.3", effort: "high", on: true },
    { provider: "gateway", model: "unrouted-model", effort: "high", on: true },
    { provider: "muse", model: "muse-wonder-2.0", effort: "high", on: true },
  ], { model: "claude-sonnet-5-6", effort: "high" });
  const [gateway, unknown, muse] = roster.map(row => row.seat);
  assert.ok(gateway && unknown && muse);
  assert.equal(reviewSeatUnavailable(gateway, routes, login, undefined, {}, "win32"), undefined);
  assert.match(reviewSeatUnavailable(gateway, unavailable, login, undefined, {}, "win32") ?? "", /credential-owner\.cmd/u);
  assert.match(reviewSeatUnavailable(unknown, routes, login, undefined, {}, "win32") ?? "", /No review gateway route/u);
  assert.equal(muse.kind, "muse");
  assert.equal(missingCredentialHandoff([gateway, muse], unavailable, login, { platform: "win32", env: {} }), undefined);
});

void test("Windows Claude seats keep the machine's own login while the pool setting is off", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-login-"));
  const prior = process.env.XDG_CONFIG_HOME;
  context.after(() => {
    if (prior === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prior;
    rmSync(scratch, { recursive: true, force: true });
  });
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: join(scratch, "absent-key"),
    claude: { port: 9, caCertPath: join(scratch, "absent-ca") } };
  process.env.XDG_CONFIG_HOME = scratch;
  mkdirSync(join(scratch, "cairn"));
  writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config));
  const seats = [{ kind: "sonnet" }, { kind: "conventions" }];
  const logins = openSeatLogins(readSeatLogin(seats), seats, context.signal);
  assert.equal(logins.listens, false);
  assert.deepEqual([await logins.for(seats[0]!), await logins.for(seats[1]!)], [{}, {}]);
  await logins.release();
});

void test("Windows opens admission for a CLI panel", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-cli-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const prompt = join(scratch, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const openAdmission = context.mock.fn(() => Promise.reject(new Error("Admission fixture reached")));
  const output: string[] = [];
  const authority = join(scratch, "codex-home");
  mkdirSync(authority);
  writeFileSync(join(authority, "auth.json"), "{}");
  const codex = join(scratch, "codex.exe");
  writeFileSync(codex, "fixture");
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: authority, XDG_CONFIG_HOME: scratch, USERPROFILE: scratch });
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const args = ["--repo", repo, "--prompt-file", prompt, "--request-id", "fixture-round", "--codex-command", codex];
  assert.equal(await runReviewPanelCommand([...args, "--include", "codex-gpt-6.2-sol"], line => output.push(line),
    { openAdmission, artifactRoot: scratch, admissionDirectory: join(scratch, "admission"),
      readSettings: () => Promise.resolve({ status: "no-cairn", revision: "unset", readAt: new Date().toISOString() }) }), 2);
  assert.equal(openAdmission.mock.callCount(), 1);
  assert.deepEqual(messages, ["cairn review-panel: Admission fixture reached\n"]);
  assert.deepEqual(output, []);
  assert.deepEqual(readdirSync(scratch).sort(), ["checkout", "codex-home", "codex.exe", "prompt.md"]);
});

void test("Windows CLI panel parsing refuses timeout beyond the job owner's two-hour ceiling", windows, () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "fixture-round", "--include", "codex-gpt-6.2-sol", "--timeout-ms"];
  const allowed = parseReviewPanelOptions([...args, "7200000"]);
  assert.ok(allowed !== "help");
  assert.equal(allowed.timeoutMs, 7_200_000);
  assert.throws(() => parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fixture-round",
    "--include", "qwen3.8", "--timeout-ms", "7200000"]), /--timeout-ms must be between 1 and 1200000/u);
  assert.throws(() => parseReviewPanelOptions([...args, "7200001"]), /--timeout-ms must be between 1 and 7200000/u);
});

void test("the caller timeout ceiling names the maximum before selecting reviewers", () => {
  const maximum = process.platform === "win32" ? 7_200_000 : 2_147_483_647;
  assert.throws(() => parseReviewPanelOptions(["--request-id", "timeout-ceiling", "--timeout-ms", String(maximum + 1)]),
    new RegExp(`--timeout-ms must be between 1 and ${maximum}`, "u"));
});

void test("Windows calibration panel refuses before parsing round options", windows, async () => {
  await assert.rejects(runCalibrationCommand([], () => assert.fail("Calibration emitted output")), /Review calibration requires macOS or Linux/u);
  await assert.rejects(runCalibrationPanel([], "fixture", { artifactRoot: "", calibration: "fixture",
    commits: { head: "fixture", base: "fixture" } }, () => assert.fail("Calibration emitted output")), /Review calibration requires macOS or Linux/u);
});

void test("Windows activation creates and reopens temporary review admission", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-activate-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const directory = join(scratch, "state", "admission");
  const inputs = { directory, roots: [join(scratch, "runs")], node: () => "review-fixture" };
  const lines: string[] = [];
  assert.equal(await activateReviewAdmission([], line => lines.push(line), inputs), 0);
  assert.deepEqual(lines, ["Review admission active for node review-fixture"]);
  assert.equal(await activateReviewAdmission([], () => {}, inputs), 0);
  const admission = await ReviewAdmission.open(directory);
  try { assert.equal(admission.node, "review-fixture"); }
  finally { admission.close(); }
});

// Ending its own parent ends the job's supervisor, so the guardian has no receipt to give.
const LOSE_RECEIPT = "process.kill(process.ppid)";

void test("A reply read to its end is kept over a lost receipt, a short one too", async context => {
  for (const status of ["reviewed", "under_delivered", "harness_error"] as const) {
    const result = await seatReceipt(context.signal, () => {
      receiptWatch.getStore()?.("fixture words");
      return Promise.resolve({ outcome: { status, reason: "fixture", text: "fixture", usage: null } as SeatOutcome });
    });
    assert.equal(result.outcome.status, status);
    assert.equal("reason" in result.outcome && result.outcome.reason.endsWith("fixture words"), status === "harness_error", status);
  }
});

void test("Windows shared step that lost its job receipt stops the round and names itself, past an empty catch", windows, async context => {
  context.mock.method(process.stderr, "write", () => true);
  const panel = new AbortController();
  const gate = panelPreparationGate({ launch: (_run, _signal, start) => Promise.resolve(start(() => {})) }, "fixture-round",
    panel.signal, panel, { deadline: Date.now() + 60_000, unverifiedDrain: () => assert.fail("The job's processes are gone") });
  await sharedStep("Review base", panel, async () => {
    try { await runReviewPreparation({ command: process.execPath, args: ["-e", LOSE_RECEIPT], cwd: tmpdir(), limit: 100 }, panel.signal, gate); }
    catch { /* What the checkout's own catch does. */ }
  });
  assert.match(roundStopReason(panel.signal) ?? "", /^Review base lost its job receipt: outcome /u);
});

/** A two-seat Codex round on real jobs; `lose` gives the fixture's own code that ends a job without its receipt. */
async function lostReceiptRound(context: TestContext, lose: (root: string) => { version?: string; review?: string },
  startWindowsPreparation?: ReviewExecution["startWindowsPreparation"]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-lost-receipt-")));
  const prior = { codex: process.env.CODEX_HOME, profile: process.env.USERPROFILE, path: process.env.PATH };
  context.after(() => {
    for (const [name, value] of [["CODEX_HOME", prior.codex], ["USERPROFILE", prior.profile], ["PATH", prior.path]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const repo = join(root, "repo"), authority = join(root, "authority"), directory = join(root, "state", "admission");
  mkdirSync(authority);
  process.env.CODEX_HOME = authority;
  process.env.USERPROFILE = join(root, "home");
  mkdirSync(join(process.env.USERPROFILE, ".local", "state", "cairn"), { recursive: true });
  writeFileSync(join(authority, "auth.json"), "fixture");
  gitIn(root, ["init", "-q", repo]);
  gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base", "--allow-empty"]);
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", "HEAD"]);
  const codex = join(root, "codex.js");
  const { version = "", review = "" } = lose(root);
  writeFileSync(codex, `const fs = require("node:fs");
const args = process.argv.slice(2);
(function () {
if (args[0] === "--version") { ${version} console.log("codex-cli 0.179.0"); }
else if (args.includes("login")) console.log("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.1-terra" }] }));
else process.stdin.resume().on("end", () => {
  ${review}
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "The fixture reviewed the committed change with enough detail for the output contract.\\nVERDICT: SHIP" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }));
});
})();
`);
  process.env.PATH = [dirname(resolveWindowsReviewGit(repo)!), process.env.PATH].join(delimiter);
  const prompt = join(root, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  await activateReviewAdmission([], () => {}, { directory, roots: [join(root, "runs")], node: () => "review-fixture" });
  const lines: string[] = [], output: string[] = [];
  let launches: unknown;
  const openAdmission = async () => {
    const admission = await ReviewAdmission.open(directory);
    const finish = admission.finish.bind(admission);
    admission.finish = (...args) => {
      const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
      try {
        launches = database.prepare("SELECT COUNT(*) AS rows FROM launches WHERE seat='codex-gpt-6.1-terra' AND role='seat'").get()?.rows;
      } finally { database.close(); }
      return finish(...args);
    };
    return admission;
  };
  context.mock.method(process.stderr, "write", (line: string) => { lines.push(line); return true; });
  const round = (id: string, include: string) => runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo,
    "--base-remote", "fixture", "--include", include, "--codex-command", codex], line => output.push(line),
  { openAdmission, artifactRoot: join(root, "runs"), startWindowsPreparation });
  const exitCode = await round("lost-receipt", "codex-gpt-6.2-sol,codex-gpt-6.1-terra");
  const { seats, stopReason } = JSON.parse(output[0] ?? "{}") as { stopReason?: string; seats: { id: string; outcome: { status: string; reason?: string } }[] };
  return { exitCode, stopReason, seats, launches, stderr: lines.join(""), stdout: output.join(""), directory };
}

function assertPlaceFree(directory: string): void {
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT COUNT(*) AS held FROM panels").get()?.held, 0, "the review place is free");
  } finally { database.close(); }
}

void test("Windows checkout reports when the guarding program could not start Git", windows, async context => {
  const open = context.mock.fn(() => Promise.reject(new AtomicOpenError("closed", "staged")));
  const round = await lostReceiptRound(context, () => ({}), options => startWindowsJobTool(options, open));
  assert.equal(open.mock.callCount(), 1, round.stderr);
  assert.equal(round.exitCode, 2, round.stderr);
  assert.equal(round.seats.length, 2, round.stdout);
  for (const { outcome } of round.seats) {
    assert.equal(outcome.status, "config_error");
    assert.equal(outcome.reason, "Review checkout could not be read: Windows guarding program did not start the Git worker");
  }
  assertPlaceFree(round.directory);
});

void test("Windows round keeps going when one reviewer's job loses its receipt", windows, async context => {
  const round = await lostReceiptRound(context, () => ({
    review: `if (args[args.indexOf("--model") + 1] === "gpt-6.1-terra") return void ${LOSE_RECEIPT};`,
  }));
  assert.deepEqual([round.exitCode, round.stopReason, round.seats.map(seat => [seat.id, seat.outcome.status])],
    [0, undefined, [["codex-gpt-6.2-sol", "reviewed"], ["codex-gpt-6.1-terra", "harness_error"]]], round.stderr + round.stdout);
  assert.match(round.seats[1]!.outcome.reason ?? "", /^Seat lost its job receipt: outcome /u);
  assert.match(round.stderr, /Review job receipt lost: outcome /u);
  assert.equal(round.launches, 1, "one launch row for the failed reviewer: it was not tried again");
  assertPlaceFree(round.directory);
});

void test("Windows round keeps going when one reviewer's preparation loses its job receipt", windows, async context => {
  // Only the first version check to claim the marker loses its receipt, whichever seat runs it.
  const round = await lostReceiptRound(context, root => ({
    version: `let first = false; try { fs.writeFileSync(${JSON.stringify(join(root, "lost"))}, "", { flag: "wx" }); first = true; } catch {} if (first) return void ${LOSE_RECEIPT};`,
  }));
  assert.deepEqual([round.exitCode, round.stopReason, round.seats.map(seat => seat.outcome.status).sort()],
    [0, undefined, ["harness_error", "reviewed"]], round.stderr + round.stdout);
  assert.match(round.seats.find(seat => seat.outcome.status === "harness_error")?.outcome.reason ?? "", /^Seat lost its job receipt: outcome /u);
  assertPlaceFree(round.directory);
});

/** A home, a gateway with a stand-in reviewer and activated admission, all under one scratch folder. */
async function approachSandbox(context: TestContext, asked: () => string | undefined) {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-approach-")));
  context.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const server = createServer((request, response) => {
    void text(request).then(body => {
      const { model } = JSON.parse(body) as { model: string };
      const review = asked();
      if (review === undefined) return;
      const chunks = [{ model, choices: [{ index: 0, delta: { role: "assistant", content: review }, finish_reason: null }] },
        { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }];
      response.writeHead(200, { "content-type": "text/event-stream" })
        .end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
    });
  }).listen(0, "127.0.0.1");
  context.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const home = join(scratch, "home");
  const account = os.userInfo();
  const userInfo = context.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  syncBuiltinESMExports();
  context.after(() => { userInfo.mock.restore(); syncBuiltinESMExports(); });
  // Where the credential owner keeps a Windows seat's key.
  const credentials = join(home, ".local", "state", "cairn", "review-credentials");
  mkdirSync(credentials, { recursive: true });
  const set = { USERPROFILE: home, XDG_STATE_HOME: scratch, XDG_CONFIG_HOME: scratch,
    CAIRN_REVIEW_GATEWAY_BASE_URL: baseUrl, CAIRN_REVIEW_GATEWAY_HEADER_FILE: writeOwnerCredential(
      createCredentialDirectory(credentials), "gateway", credentialEndpoint("gateway", baseUrl), "fixture-only") };
  const prior = Object.keys(set).map(name => [name, process.env[name]] as const);
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, set);
  const directory = join(scratch, "admission");
  await provisionReviewAdmission("review-fixture", directory);
  const prompt = join(scratch, "brief.md");
  writeFileSync(prompt, "Check the plan.");
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  gitIn(repo, ["init", "--quiet"]);
  writeFileSync(join(repo, "plan.md"), "The plan.\n");
  gitIn(repo, ["add", "plan.md"]);
  gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "plan"]);
  const commit = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  context.mock.method(process.stderr, "write", () => true);
  const run = async (id: string, include: string, more: readonly string[], signal?: AbortSignal) => {
    const stored: { complete: boolean; seats: unknown }[] = [];
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["--mode", "approach", "--prompt-file", prompt, "--request-id", id,
      "--ticket", "CAI-7026", "--round", "R2", "--include", include, "--asked", include, ...more], line => output.push(line), {
      openAdmission: () => ReviewAdmission.open(directory), ...(signal && { signal }),
      storeApproach: operation => { stored.push(operation.arguments as typeof stored[number]); return Promise.resolve(undefined); },
    });
    const receipt = JSON.parse(output[0] ?? "{}") as { seats?: { path: string }[] };
    return { exitCode, stored: stored.map(({ complete, seats }) => ({ complete, seats })),
      answers: (receipt.seats ?? []).map(seat => readFileSync(seat.path, "utf8")) };
  };
  const left = () => {
    const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
    try { return { places: database.prepare("SELECT phase FROM panels").all().length, scratch: readdirSync(reviewSeatScratchRoot()) }; }
    finally { database.close(); }
  };
  return { run, left, home, repository: ["--repo", repo, "--commit", commit] };
}

void test("a Windows approach round stores what its reviewer answered and ends non-zero when nobody answers", windows, async context => {
  let reply = "APPROVE";
  const during: string[][] = [];
  const { run, left, repository } = await approachSandbox(context, () => {
    during.push(readdirSync(reviewSeatScratchRoot()));
    return reply;
  });
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  const viewed = await run("approach-view", "qwen3.8,muse-ember", repository);
  assert.deepEqual([viewed.exitCode, viewed.stored], [0, [{ complete: true,
    seats: [{ seatId: "muse-ember", noWord: "unavailable" }, { seatId: "qwen3.8", word: "APPROVE" }] }]], viewed.answers.join("\n"));
  assert.match(viewed.answers[0]!, /^SEAT_STATUS: UNAVAILABLE Muse approach seats are unavailable on Windows$/mu);
  assert.ok(during[0]!.some(name => name.startsWith(`${REVIEW_SEAT_SCRATCH_PREFIX}${process.pid}-`)), during[0]!.join());
  assert.deepEqual(left(), { places: 0, scratch: [] });
  const brief = await run("approach-brief", "qwen3.8", []);
  assert.deepEqual([brief.exitCode, brief.stored], [0, [{ complete: true, seats: [{ seatId: "qwen3.8", word: "APPROVE" }] }]], brief.answers.join("\n"));
  reply = "No verdict";
  const silent = await run("approach-silent", "qwen3.8", []);
  assert.deepEqual([silent.exitCode, silent.stored], [2, [{ complete: false, seats: [{ seatId: "qwen3.8", noWord: "no-verdict" }] }]]);
  assert.deepEqual(left(), { places: 0, scratch: [] });
});

void test("a stopped Windows approach round leaves no place and no folder", windows, async context => {
  const stop = new AbortController();
  const { run, left, repository } = await approachSandbox(context, () => { stop.abort(); return undefined; });
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  const stopped = await run("approach-stopped", "qwen3.8,muse-ember", repository, stop.signal);
  assert.equal(stopped.exitCode, 2);
  assert.equal(stop.signal.aborted, true);
  assert.deepEqual(left(), { places: 0, scratch: [] });
});

void test("a settled preparation gate keeps the role it was asked for", async () => {
  const roles: unknown[] = [];
  const gate = preparationGateFor((start, role) => { roles.push(role); return Promise.resolve(start(() => {})); },
    { deadline: 1, unverifiedDrain: () => {} });
  await gate(() => "ran", "preparation");
  assert.deepEqual(roles, ["preparation"]);
});

void test("the next approach round removes the folder a dead panel left with a read-only view", windows, async context => {
  const { run, left } = await approachSandbox(context, () => "APPROVE");
  const view = join(reviewSeatScratchRoot(), `${REVIEW_SEAT_SCRATCH_PREFIX}2147483646-dead`, "committed-view", "sub");
  mkdirSync(view, { recursive: true });
  writeFileSync(join(view, "plan.md"), "The plan.", { mode: 0o400 });
  chmodSync(view, 0o500);
  assert.equal((await run("approach-after-dead", "qwen3.8", [])).exitCode, 0);
  assert.deepEqual(left(), { places: 0, scratch: [] });
});

void test("a Windows Codex round without a repository answers when it starts in the home folder", {
  skip: process.platform !== "win32" || fileSymlinkSkip,
}, async context => {
  const { run, home } = await approachSandbox(context, () => undefined);
  const npm = join(home, "npm"), codex = join(npm, "node_modules", "@openai", "codex");
  const native = join(codex, "vendor", process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", "bin");
  for (const directory of [join(codex, "bin"), native, join(home, ".codex")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(native, "codex.exe"), "fixture");
  writeFileSync(join(home, ".codex", "auth.json"), "fixture");
  writeFileSync(join(npm, "codex.cmd"), '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  writeFileSync(join(codex, "bin", "codex.js"), `
    const args = process.argv.slice(2);
    if (args[0] === "--version") console.log("codex-cli 0.172.0");
    else if (args.includes("login")) console.log("Logged in using ChatGPT");
    else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
    else process.stdin.resume().on("end", () => {
      require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "APPROVE" }));
      console.log(JSON.stringify({ type: "turn.completed" }));
    });
  `);
  const prior = [["PATH", process.env.PATH], ["CODEX_HOME", process.env.CODEX_HOME]] as const;
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, { PATH: npm, CODEX_HOME: join(home, ".codex") });
  context.mock.method(process, "cwd", () => home);
  const round = await run("approach-home", "codex", []);
  assert.equal(round.exitCode, 0, round.answers.join("\n"));
});

// No key file, so the route is refused before Windows is asked who may read it.
void test("a Windows approach round ends Claude and Codex with the reason the shared accounts give, on no other sign-in", {
  skip: process.platform !== "win32" || fileSymlinkSkip,
}, async context => {
  const { run, home } = await approachSandbox(context, () => undefined);
  const scratch = dirname(home);
  const npm = join(home, "npm"), codex = join(npm, "node_modules", "@openai", "codex");
  const native = join(codex, "vendor", process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", "bin");
  for (const directory of [join(codex, "bin"), native, join(home, ".codex")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(native, "codex.exe"), "fixture");
  // The machine's own sign-in works, and would answer if it were used.
  writeFileSync(join(home, ".codex", "auth.json"), "fixture");
  writeFileSync(join(npm, "codex.cmd"), '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  writeFileSync(join(codex, "bin", "codex.js"), `
    const args = process.argv.slice(2);
    if (args[0] === "--version") console.log("codex-cli 0.172.0");
    else if (args.includes("login")) console.log("Logged in using ChatGPT");
    else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
    else process.stdin.resume().on("end", () => {
      require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "APPROVE" }));
      console.log(JSON.stringify({ type: "turn.completed" }));
    });
  `);
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: home }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: join(scratch, "absent-key"),
    claude: { port: 9, caCertPath: join(scratch, "absent-ca") }, codex: { port: 10 } };
  config.connector!.reviewSeatsUsePool = true;
  mkdirSync(join(scratch, "cairn"), { recursive: true });
  writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config));
  const prior = [["PATH", process.env.PATH], ["CODEX_HOME", process.env.CODEX_HOME]] as const;
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, { PATH: npm, CODEX_HOME: join(home, ".codex") });
  context.mock.method(process, "cwd", () => home);
  const round = await run("approach-refused", "codex,claude-opus", []);
  assert.equal(round.exitCode, 2, round.answers.join("\n"));
  assert.deepEqual(round.answers.map(answer => answer.split("\n", 1)[0]), ["SEAT: codex", "SEAT: claude-opus"]);
  for (const answer of round.answers) {
    assert.match(answer, /^SEAT_STATUS: UNAVAILABLE The pool route is unusable: /mu);
    assert.match(answer, /^BILLING_PATH: none$/mu);
  }
});

void test("Windows saved defaults only count gateway reviewers with a handoff", () => {
  const document = defaultReviewModelSettings();
  const roster = resolveReviewRoster(document.full, document.conventions);
  const caller = parseReviewCallerOptions(["--request-id", "windows-saved", "--timeout-ms", "7200000"]);
  assert.ok(caller !== "help");
  const omitted: string[] = [];
  const without = { platform: "win32" as const, gatewayHandoff: false, onGatewaySkipped: (id: string) => omitted.push(id) };
  const configured = selectReviewPanel(caller, roster, without);
  const ids = (panel: ReturnType<typeof selectReviewPanel>) => panel.seats.map(seat => seat.id).sort();
  const withoutOwnerIds = ["codex-gpt-6.2-sol", "conventions", "neon-agy", "sonnet"];
  assert.deepEqual(ids(selectReviewPanel(caller, undefined, without)), withoutOwnerIds);
  assert.deepEqual(ids(configured), withoutOwnerIds);
  assert.equal(configured.seats.filter(seat => seat.voteWeight !== 0).length, 4);
  assert.ok(omitted.includes("glm-gw"));
  assert.throws(() => selectReviewPanel({ ...caller, timeoutMs: 7_200_001 }, roster, without), /between 1 and 7200000/u);
  const withOwner = { platform: "win32" as const, gatewayHandoff: true };
  assert.throws(() => selectReviewPanel(caller, roster, withOwner), /between 1 and 1200000/u);
  const owned = selectReviewPanel({ ...caller, timeoutMs: 1_200_000 }, roster, withOwner);
  const withOwnerIds = ["codex-gpt-6.2-sol", "conventions", "deepseek-v4.1-flash-1214-gw", "glm-gw", "kimi-k3.1-pro-gw", "neon-agy", "qwen3.8-gw", "sonnet"];
  assert.deepEqual(ids(selectReviewPanel({ ...caller, timeoutMs: 1_200_000 }, undefined, withOwner)), withOwnerIds);
  assert.deepEqual(ids(owned), withOwnerIds);
  assert.equal(owned.seats.filter(seat => seat.voteWeight !== 0).length, 8);
  const included = selectReviewPanel({ ...caller, timeoutMs: 1_200_000, includeIds: ["glm-gw"] }, roster, without);
  assert.deepEqual(included.seats.map(seat => seat.id), ["glm-gw"]);
});
