import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { pausedSeatIds, receiptWatch, resolveWindowsReviewGit, ReviewAdmission, reviewPanelProfile, reviewPanelRoster, runReviewPreparation } from "@cairn/critic-harness";
import { activateReviewAdmission } from "../src/review-panel/activate.ts";
import { runCalibrationCommand } from "../src/review-panel/calibration.ts";
import { launchSeat, panelPreparationGate, panelSeatGate, runCalibrationPanel, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions } from "../src/review-panel/options.ts";
import { openSeatLogins, readSeatLogin } from "../src/review-panel/seat-login.ts";
import { roundStopReason, seatReceipt, sharedStep, stoppedSeatOutcome } from "../src/review-panel/round-stop.ts";
import { gitIn } from "./support/backup-sandbox.mts";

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
  assert.deepEqual(parse(), ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra", ...neon, "sonnet", "conventions"]);
  assert.deepEqual(parse("--exclude", "sonnet"), ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra", ...neon, "conventions"]);
  assert.deepEqual(parse("--include", "musewonder-1.0"), ["musewonder-1.0"]);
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

void test("Windows opens admission for a CLI panel and refuses approach before admission", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-cli-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const prompt = join(scratch, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const openAdmission = context.mock.fn(() => Promise.reject(new Error("Admission fixture reached")));
  const output: string[] = [];
  const args = ["--prompt-file", prompt, "--request-id", "fixture-round"];
  assert.equal(await runReviewPanelCommand([...args, "--include", "codex-gpt-6.2-sol"], line => output.push(line),
    { openAdmission, artifactRoot: scratch }), 2);
  assert.equal(openAdmission.mock.callCount(), 1);
  const approach = ["--mode", "approach", ...args, "--ticket", "CAI-6182", "--round", "R1", "--include", "muse-wonder"];
  assert.equal(await runReviewPanelCommand(approach, line => output.push(line), { openAdmission, artifactRoot: scratch }), 2);
  assert.deepEqual(messages, ["cairn review-panel: Admission fixture reached\n",
    "cairn review-panel: Approach rounds are unavailable on Windows\n"]);
  assert.equal(openAdmission.mock.callCount(), 1);
  assert.deepEqual(output, []);
  assert.deepEqual(readdirSync(scratch), ["prompt.md"]);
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
async function lostReceiptRound(context: TestContext, lose: (root: string) => { version?: string; review?: string }) {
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
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "The fixture reviewed the committed change.\\nAPPROVE" }));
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
  { openAdmission, artifactRoot: join(root, "runs") });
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
