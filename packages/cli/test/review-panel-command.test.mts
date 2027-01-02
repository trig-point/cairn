import { defaultReviewModelSettings, reviewSeatIdentity, REVIEW_MODEL_SETTINGS_UNSET, type ReviewModelSettingsAnswer } from "@cairn/contract";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import assert from "node:assert/strict";
import { glmReviewModelId, qwenReviewModelId } from "@cairn/contract/review-panel";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { type CairnConfig } from "@cairn/contract/config";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import test, { type TestContext } from "node:test";
import { classifyCompletedReview, fallbackReviewRoster, optInReviewSeatIds, pausedSeatIds, provisionReviewAdmission, ReviewAdmission, reviewPanelProfile, refusePausedSeats, createCredentialDirectory, writeOwnerCredential, reviewSeatScratchRoot, REVIEW_SEAT_SCRATCH_PREFIX, reviewPanelRoster, resolveReviewRoster, type ReviewAdmissionService, type ReviewProfileInput } from "@cairn/critic-harness";
import { activateReviewAdmission, verifyReviewAdmissionCutover } from "../src/review-panel/activate.ts";
import { parseApproachOptions } from "../src/review-panel/approach.ts";
import { superviseReviewCalibration } from "../src/review-panel/calibration-supervisor.ts";
import { calibrationPanelIdentity, joinAloneSeats, launchSeat, missingCredentialHandoff, panelProfile, panelSeatGate, requestFingerprint, runCalibrationPanel, runReviewPanelCommand as runPanelCommand, type ReviewExecution } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions, REVIEW_PANEL_USAGE } from "../src/review-panel/options.ts";
import { seatNotSetUp } from "@cairn/connector/review-seat-login";
import { runShipReviewCommand } from "../src/review-panel/ship-review.ts";
import { resolveSettings } from "../src/review-panel/settings.ts";
import { STANDARD_REVIEW_BRIEF } from "../src/review-panel/standard-brief.ts";
import { roundExitWords, roundStop, roundStopReason, seatExit, stoppedSeatOutcome } from "../src/review-panel/round-stop.ts";
import { type PanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { readReviewRunManifest, resolveReviewRunsRoot } from "../src/review-panel/run-state.ts";
import { admissionFixture, echoingCodex, fixtureBirth, fixtureHost, gitIn, poolClaude, posix, repoAnswer, requestSandbox, storedRunFixture } from "./support/review-panel-fixtures.mts";
import { approachArgs, writeGatewayHeader, emptyCommitCheckout, reviewStream } from "./support/review-panel-fixtures.mts";

const unsetSettings = (): Promise<ReviewModelSettingsAnswer> =>
  Promise.resolve({ status: "not-set", revision: "unset", readAt: new Date().toISOString(), previous: null });
const runReviewPanelCommand = (args: string[], output?: (line: string) => void, execution?: ReviewExecution) =>
  runPanelCommand(args, output, { readSettings: unsetSettings, ...execution });

function calibrationHost(now: () => number, inspect?: () => string, wall = now) {
  return { ...fixtureHost(now, inspect), wall, observeLaunches: () => ({ complete: true, live: [],
    baseline: { identities: new Set<string>(), groups: new Set<number>() } }) };
}

function snapshotService(directory: string): ReviewAdmissionService {
  return { directory, nodeId: "review-fixture", uid: process.geteuid!() };
}

function approvalFixture(
  profile: ReviewProfileInput = { seatIds: ["qwen3.8-gw"], gatewayUrl: "http://127.0.0.1:8123/v1" },
  limits = { maxConcurrentPanels: 2, minStartSpacingMs: 10, expiresAt: 200 },
) {
  const resolved = reviewPanelProfile(profile);
  const evidence = Buffer.from("approved fixture measurement");
  const measurement = { workloadVersion: resolved.workloadVersion, rosterVersion: resolved.rosterVersion,
    maxConcurrentPanels: limits.maxConcurrentPanels, minStartSpacingMs: limits.minStartSpacingMs,
    measuredAt: 99, expiresAt: limits.expiresAt, evidenceRef: createHash("sha256").update(evidence).digest("hex") };
  const measurementDigest = createHash("sha256").update(JSON.stringify(measurement)).digest("hex");
  return { key: resolved.key, approval: { nodeId: "review-fixture", profile, measurement, measurementDigest }, evidence };
}

void test("a run records each seat that finished a review, also one whose result a moved checkout discarded", posix, async context => {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = () => gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "change"]);
  gitIn(repo, ["init", "-q"]);
  commit();
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", "HEAD"]);
  let moveHead = false;
  let answer = "";
  const server = createHttpServer((request, response) => {
    if (request.method === "GET") return void response.writeHead(404).end();
    void text(request).then(body => {
      const { model } = JSON.parse(body) as { model: string };
      if (moveHead) commit();
      response.setHeader("content-type", "text/event-stream");
      response.end([
        { model, choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] },
        { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const prior = { url: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, file: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE };
  context.after(() => {
    if (prior.url === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL; else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = prior.url;
    if (prior.file === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE; else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prior.file;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  const review = "The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP";
  const panel = (id: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "fixture", "--include", "qwen3.8"];
  const approach = (id: string) => [...approachArgs(prompt, id).slice(0, -1), "qwen3.8"];
  const rows = [
    { id: "panel-kept", args: panel, reply: review, moved: false },
    { id: "panel-discarded", args: panel, reply: review, moved: true },
    { id: "approach-kept", args: approach, reply: "APPROVE", moved: false },
  ];
  const recorded: unknown[] = [];
  for (const row of rows) {
    moveHead = row.moved;
    answer = row.reply;
    process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = writeGatewayHeader(scratch, baseUrl);
    const output: string[] = [];
    await runReviewPanelCommand(row.args(row.id), line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
    const manifest = readReviewRunManifest(join(resolveReviewRunsRoot(), row.id));
    assert.equal(manifest.kind, "ok");
    const { seats } = JSON.parse(output[0]!) as { seats: { outcome?: { status: string }; exitCode?: number }[] };
    recorded.push([row.id, seats[0]!.outcome?.status ?? seats[0]!.exitCode, manifest.manifest.completedReviews]);
  }
  assert.deepEqual(recorded, [["panel-kept", "reviewed", 1], ["panel-discarded", "config_error", 1], ["approach-kept", 0, 1]]);
});

void test("a patch too large for a signed-in seat starts no seat and leaves the request ID free", posix, async context => {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = (message: string) => {
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message]);
  };
  const lines = (count: number) => Array.from({ length: count }, (_, line) => `const line${line} = "0123456789012345678901234567890123456789";`).join("\n") + "\n";
  gitIn(repo, ["init", "-q"]);
  writeFileSync(join(repo, "removed.ts"), lines(1_500));
  writeFileSync(join(repo, "large.ts"), lines(2_500));
  commit("base");
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", "HEAD"]);
  // Stand-ins, so no seat can reach a signed-in CLI of this machine.
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  // Deleting a file puts its bytes in the patch and leaves no post-image to drop.
  rmSync(join(repo, "removed.ts"));
  commit("remove");
  let requests = 0;
  const server = createHttpServer((request, response) => {
    if (request.method === "GET") return void response.writeHead(404).end();
    requests += 1;
    void text(request).then(() => response.writeHead(400).end());
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const prior = { url: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, file: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE };
  context.after(() => {
    if (prior.url === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL; else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = prior.url;
    if (prior.file === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE; else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prior.file;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  const errors: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; });
  const header = writeGatewayHeader(scratch, baseUrl);
  const run = async (id: string, promptBytes: number, include = "sonnet,qwen3.8", ...flags: string[]) => {
    writeFileSync(prompt, "x".repeat(promptBytes));
    process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = header;
    errors.length = 0;
    requests = 0;
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "fixture",
      ...(include ? ["--include", include] : []), ...flags], line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
    const sizes = /no seat started\. (?:sonnet|conventions): Committed patch is (\d+) bytes and the prompt has room for (\d+)\n/u.exec(errors.join(""));
    const seats = output[0] ? (JSON.parse(output[0]) as { seats: unknown[] }).seats.length : 0;
    return { exitCode, sizes, seats, requests, words: errors.join("") };
  };
  const far = 100_000;
  const over = await run("patch-fit", far);
  assert.ok(over.sizes, "the refusal names both sizes");
  assert.deepEqual([over.exitCode, over.seats, over.requests], [2, 0, 0]);
  assert.match(errors.join(""), /Its largest files, before and after together: "removed\.ts" \(\d+ bytes\)\.\nLeave generated files out with --leave-out <path>/u);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "patch-fit")), false);
  const printed: string[] = [];
  await runShipReviewCommand(["run", "--expected-head", gitIn(repo, ["rev-parse", "HEAD"]).trim(), "--request-id", "patch-ship-1", "--prompt-file", prompt,
    "--repo", repo, "--base-remote", "fixture", "--include", "sonnet,qwen3.8"], line => printed.push(line),
  { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
  assert.match((JSON.parse(printed[0]!) as { reason: string }).reason, /no seat started\. sonnet: Committed patch is /u);
  // One prompt byte takes one byte of room, so this prompt leaves exactly the patch's size.
  const fitting = far - (Number(over.sizes[1]) - Number(over.sizes[2]));
  const byOne = await run("patch-fit", fitting + 1);
  assert.equal(Number(byOne.sizes?.[1]) - Number(byOne.sizes?.[2]), 1);
  assert.deepEqual([byOne.exitCode, byOne.seats, byOne.requests], [2, 0, 0]);
  const fits = await run("patch-fit", fitting);
  assert.deepEqual([fits.sizes, fits.seats], [null, 2]);
  assert.ok(fits.requests > 0, "the gateway seat started");
  // Codex is installed and nobody ever signed in to it, so its patch limit refuses nothing.
  const neverSignedIn = await run("patch-never-signed-in", far, "codex-gpt-6.2-sol,qwen3.8");
  assert.deepEqual([neverSignedIn.sizes, neverSignedIn.seats], [null, 2]);

  // Codex holds this prompt and conventions, with its longer focus, does not.
  process.env.PATH = [bin, "/usr/bin", "/bin"].join(delimiter);
  rmSync(join(bin, "claude"));
  const uninstalled = await run("patch-no-claude", fitting, "codex-gpt-6.2-sol,conventions,qwen3.8");
  assert.deepEqual([uninstalled.sizes, uninstalled.seats], [null, 3]);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const replayed = await run("patch-no-claude", fitting, "codex-gpt-6.2-sol,conventions,qwen3.8");
  assert.deepEqual([replayed.sizes, replayed.seats, replayed.requests], [null, 3, 0]);
  const installed = await run("patch-claude", fitting, "codex-gpt-6.2-sol,conventions,qwen3.8");
  assert.deepEqual([installed.exitCode, installed.seats, installed.requests], [2, 0, 0]);
  assert.ok(installed.sizes, "conventions does not fit once it can run");

  writeFileSync(join(repo, "large.ts"), lines(2_500) + "const added = 1;\n");
  commit("touch a large file");
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", "HEAD~1"]);
  const leftOut = await run("patch-left-out", 100);
  assert.deepEqual([leftOut.sizes, leftOut.seats], [null, 2]);
  writeFileSync(join(repo, "large.ts"), lines(5_000));
  writeFileSync(join(repo, "small.ts"), "export const kept = true;\n");
  commit("expand the large file");
  const automatic = await run("automatic-patch-fit", far, "", "--panel", "auto");
  assert.deepEqual([automatic.exitCode, automatic.seats, automatic.requests], [2, 0, 0]);
  assert.ok(automatic.sizes);
  const retried = await run("automatic-patch-fit", far, "", "--panel", "auto", "--leave-out", "large.ts");
  assert.ok(retried.seats > 0, retried.words);

});

function codexAdmissionFixture(context: TestContext, base: string) {
  const repo = join(base, "checkout");
  const authority = join(base, "codex-home");
  const codex = join(base, process.platform === "win32" ? "codex.exe" : "codex");
  mkdirSync(repo);
  mkdirSync(authority);
  writeFileSync(join(authority, "auth.json"), "{}");
  writeFileSync(codex, "fixture", { mode: 0o700 });
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: authority, XDG_CONFIG_HOME: base });
  return ["--repo", repo, "--codex-command", codex];
}

void test("a start that admission refuses has still removed an ended panel's seat folder", async context => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cairn-ended-panel-")));
  const profile = process.env.USERPROFILE;
  if (process.platform === "win32") process.env.USERPROFILE = base;
  const root = reviewSeatScratchRoot();
  mkdirSync(root, { recursive: true });
  const ended = mkdtempSync(join(root, "cairn-cli-seat-2147483646-"));
  context.after(() => {
    if (profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = profile;
    for (const path of [ended, base]) rmSync(path, { recursive: true, force: true });
  });
  const prompt = join(base, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const args = [...codexAdmissionFixture(context, base), "--prompt-file", prompt, "--request-id", "fixture-round", "--include", "codex-gpt-6.2-sol"];
  assert.equal(await runReviewPanelCommand(args, () => {},
    { admissionDirectory: join(base, "admission"), openAdmission: () => Promise.reject(new Error("Review ownership unknown")) }), 2);
  assert.deepEqual(messages, ["cairn review-panel: Review ownership unknown\n"]);
  assert.equal(existsSync(ended), false);
});

void test("a panel on a machine never activated prints the command that sets it up", posix, async context => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cairn-panel-unset-")));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const prompt = join(base, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const args = [...codexAdmissionFixture(context, base), "--prompt-file", prompt, "--request-id", "unset-round", "--include", "codex-gpt-6.2-sol"];
  assert.equal(await runReviewPanelCommand(args, () => {}, { admissionDirectory: join(base, "admission") }), 2);
  assert.deepEqual(messages, ["cairn review-panel: Review admission is not set up on this machine; run cairn review-panel activate\n"]);
});

void test("rejects an API stage outside the credential budget and invalid seat IDs", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "options-check", "--include", "qwen3.8,musewonder-1.0"];
  const options = parseReviewPanelOptions(args);
  if (options === "help") assert.fail("Expected review options");
  assert.deepEqual(options.seats.map(seat => seat.id), ["musewonder-1.0", "qwen3.8-gw"]);
  assert.equal(options.timeoutMs, 1_200_000);
  assert.throws(() => parseReviewPanelOptions([...args, "--timeout-ms", "1200001"]), /--timeout-ms/u);
  const withoutQwen = parseReviewPanelOptions([...args, "--exclude", "qwen3.8-gw"]);
  assert.ok(withoutQwen !== "help");
  assert.deepEqual(withoutQwen.seats.map(seat => seat.id), ["musewonder-1.0"]);
  assert.throws(() => parseReviewPanelOptions([...args, "--exclude", "qwen3.8,musewonder-1.0"]), /selection is empty/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--disposition", "needs-rewrite"]), /surviving requirements/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--base-remote", " "]), /base remote/u);
  assert.throws(() => parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "Options-Check"]), /--request-id/u);
});

void test("a supplied review list selects derived IDs and blocks disabled and retired rows", () => {
  const args = ["--request-id", "resolved-roster"];
  const roster = resolveReviewRoster([
    { provider: "codex", model: "gpt-6.3-astra", effort: "max", on: true },
    { provider: "gateway", model: "glm-5.3", effort: "high", on: false },
    { provider: "gemini", model: "gemini-4-neon", effort: "xhigh", on: true },
  ], { model: "claude-sonnet-5-7", effort: "high" });
  const id = "review.codex.max.gpt-6.3-astra";
  const opts = parseReviewPanelOptions([...args, "--include", id], roster);
  assert.ok(opts !== "help");
  assert.deepEqual(opts.seats.map(seat => seat.id), [id]);
  assert.throws(() => parseReviewPanelOptions([...args, "--include", "review.gateway.high.glm-5.3"], roster), /off/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--include", "gemini-4-neon"], roster), /paused/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--include", "codex-exec-review"], roster), /Unknown or retired/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--include", "review.claude.high.claude-sonnet-5-7"], roster), /Unknown or retired/u);
  assert.equal(roster.find(row => row.seat.kind === "conventions")?.selection, "default");
  const defaults = parseReviewPanelOptions(args, roster);
  assert.ok(defaults !== "help");
  assert.deepEqual(defaults.seats.map(seat => seat.id), [id, "conventions"]);
});

void test("Ember remains selectable by its caller ID", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "default-seats"];
  const ember = parseReviewPanelOptions([...args, "--include", "ember1"]);
  if (ember === "help") assert.fail("Expected review options");
  assert.deepEqual(ember.seats.map(seat => seat.id), ["ember1-gw"]);
});

void test("minimax-m3.1-flash is omitted from default options and selectable with --include", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "minimax-opt-in"];
  const defaults = parseReviewPanelOptions(args);
  if (defaults === "help") assert.fail("Expected review options");
  assert.ok(!defaults.seats.some(seat => seat.id === "minimax-m3.1-flash-gw"));
  const included = parseReviewPanelOptions([...args, "--include", "minimax-m3.1-flash"]);
  if (included === "help") assert.fail("Expected review options");
  assert.deepEqual(included.seats.map(seat => seat.id), ["minimax-m3.1-flash-gw"]);
});

void test("the help text explains Windows gateway selection with and without a handoff", async () => {
  const printed: string[] = [];
  assert.equal(await runReviewPanelCommand(["--help"], line => printed.push(line)), 0);
  const help = printed.join("\n");
  assert.equal(help, REVIEW_PANEL_USAGE);
  assert.ok(help.includes("cairn-review-credential-owner --gateway [--google <approved-google-base-url>] -- cairn review-panel ..."));
  assert.ok(help.includes("cairn-review-credential-owner.cmd --gateway [--google <approved-google-base-url>] -- <absolute-path-to-cairn.mjs> review-panel ..."));
  assert.ok(help.includes("With the handoff, enabled gateway seats run by default and --include is optional."));
  assert.ok(help.includes("Without the handoff, use --include to select a gateway seat explicitly. It still needs a handoff to run."));
  assert.ok(help.includes("With saved Settings, turn on Muse reviewers there before using --include."));
  assert.ok(help.includes("--include replaces the default selection."));
  assert.ok(help.includes("To pin a Windows CLI-only round without the gateway, pass --include codex-gpt-6.2-sol,sonnet,conventions,neon-agy with --timeout-ms up to 7200000"));
  assert.ok(!help.includes("GLM-5.4"));
  const args = ["--prompt-file", "focus.md", "--request-id", "help-seat-check"];
  for (const seat of ["glm-5.4", "glm-5.3", "qwen3.8", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "minimax-m3.1-flash", "ember1"]) {
    assert.ok(help.includes(seat), `help names gateway seat ${seat}`);
    const parsed = parseReviewPanelOptions([...args, "--include", seat]);
    assert.ok(parsed !== "help", seat);
    assert.equal(parsed.seats.length, 1, seat);
  }
  const advertised = /gateway seats \(([^)]*)\)/u.exec(help)?.[1];
  assert.ok(advertised !== undefined, "help names the gateway seat list");
  const advertisedTokens = advertised.split(/[,\s/]+/u).filter(token => token !== "" && token !== "and" && token !== "opt-in");
  const parsedGatewayIds = new Set<string>();
  for (const token of advertisedTokens) {
    const parsed = parseReviewPanelOptions([...args, "--include", token]);
    assert.ok(parsed !== "help", token);
    for (const seat of parsed.seats) parsedGatewayIds.add(seat.id);
  }
  assert.deepEqual([...parsedGatewayIds].sort(), reviewPanelRoster.filter(seat => seat.kind === "gateway").map(seat => seat.id).sort());
  const cliOnly = parseReviewPanelOptions([...args, "--include", "codex-gpt-6.2-sol,sonnet,conventions,neon-agy"]);
  assert.ok(cliOnly !== "help");
  assert.equal(cliOnly.seats.length, 4);
  assert.throws(() => parseReviewPanelOptions([...args, "--include", "GLM-5.4"]), /Unknown or retired seat/u);
});

void test("the default panel and a named include carry both Codex seats", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "codex-seats"];
  const selected = (...extra: string[]) => {
    const options = parseReviewPanelOptions([...args, ...extra]);
    if (options === "help") assert.fail("Expected review options");
    return options.seats.map(seat => [seat.id, seat.model, seat.pool, seat.metered]).filter(([id]) => String(id).startsWith("codex-"));
  };
  const both = [["codex-gpt-6.2-sol", "gpt-6.2-sol", "codex-cap", false], ["codex-gpt-6.1-terra", "gpt-6.1-terra", "codex-cap", false]];
  assert.deepEqual(selected(), both.slice(0, 1));
  assert.deepEqual(selected("--include", "codex-gpt-6.2-sol,codex-gpt-6.1-terra"), both);
});

// Echoes the model and effort it was started with, from the catalog a case chooses.
function codexFixture(root: string, models: readonly string[]): string {
  const executable = join(root, "codex");
  writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("codex-cli 0.179.0");
else if (args.includes("login")) console.log("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(${JSON.stringify(JSON.stringify({ models: models.map(slug => ({ slug })) }))});
else process.stdin.resume().on("end", () => {
  const started = args[args.indexOf("--model") + 1] + " " + args.find(arg => arg.startsWith("model_reasoning_effort="));
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "The fixture reviewed the committed change as " + started + " and found nothing to hold.\\nAPPROVE" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }));
});
`, { mode: 0o700 });
  return executable;
}

async function codexSeatOutcomes(context: TestContext, models: readonly string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-codex-seats-")));
  const codexHome = process.env.CODEX_HOME;
  context.after(() => {
    if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome;
    rmSync(root, { recursive: true, force: true });
  });
  const authority = join(root, "authority");
  mkdirSync(authority);
  process.env.CODEX_HOME = authority;
  writeFileSync(join(authority, "auth.json"), "fixture", { mode: 0o600 });
  const repo = join(root, "repo");
  gitIn(root, ["init", "-q", repo]);
  emptyCommitCheckout(repo);
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "codex-models", "--include", "codex-gpt-6.2-sol,codex-gpt-6.1-terra"]);
  if (options === "help") assert.fail("Expected review options");
  const codexCommand = codexFixture(root, models);
  const profile = reviewPanelProfile({ seatIds: options.seats.map(seat => seat.id), codex: codexCommand });
  const seatContext = { repo, head, baseRef: head, prompt: "Review fixture", timeoutMs: 600_000, signal: context.signal,
    processGate: <TProcess,>(start: (record: (pid: number | undefined) => void) => TProcess) => Promise.resolve(start(() => undefined)) };
  const outcomes = [];
  for (const seat of options.seats) {
    outcomes.push((await launchSeat(seat, seatContext, { ...options, codexCommand }, { direct: undefined, gateway: undefined }, profile)).outcome);
  }
  return outcomes;
}

void test("a panel given --leave-out passes the size check and its reviewer reads no left-out file", posix, async context => {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = () => {
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change"]);
  };
  gitIn(repo, ["init", "-q"]);
  writeFileSync(join(repo, "kept.txt"), "kept row\n");
  commit();
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", "HEAD"]);
  writeFileSync(join(repo, "kept.txt"), "changed row\n");
  writeFileSync(join(repo, "large.txt"), "large row\n".repeat(20_000));
  commit();
  const codexHome = process.env.CODEX_HOME;
  context.after(() => { if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome; });
  process.env.CODEX_HOME = join(scratch, "authority");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "fixture", { mode: 0o600 });
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const output: string[] = [];
  const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", "leave-out-seat", "--repo", repo,
    "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol", "--leave-out", "large.txt"], line => output.push(line),
  { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
  assert.equal(exitCode, 0);
  const review = reviewText((JSON.parse(output[0]!) as PanelEnvelope).seats[0]!.outcome);
  assert.match(review, /changed row/u);
  assert.doesNotMatch(review, /large row/u);
});

const reviewText = (outcome: object | undefined) => (outcome as { text?: string }).text ?? JSON.stringify(outcome);

void test("a Codex seat whose model the CLI does not offer is unavailable by name while Sol runs", posix, async context => {
  const [sol, terra] = await codexSeatOutcomes(context, ["gpt-6.2-sol"]);
  assert.match(reviewText(sol), /as gpt-6\.2-sol model_reasoning_effort="xhigh"/u);
  assert.deepEqual(terra, { status: "unavailable", reason: "Codex CLI bundled model catalog for gpt-6.1-terra check failed (0.179.0)" });
});

void test("the Terra seat starts its own model at Sol's effort", posix, async context => {
  const [, terra] = await codexSeatOutcomes(context, ["gpt-6.2-sol", "gpt-6.1-terra"]);
  assert.match(reviewText(terra), /as gpt-6\.1-terra model_reasoning_effort="xhigh"/u);
});

void test("a paused seat is refused by name in review mode and stays excludable", { skip: pausedSeatIds.length === 0 && "No seat is paused" }, () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "paused-seats"];
  for (const include of ["gemini-4-neon", "sonnet, gemini-4-neon"]) {
    assert.throws(() => parseReviewPanelOptions([...args, "--include", include]), /^Error: Seat gemini-4-neon is paused; remove it from --include$/u);
  }
  const options = parseReviewPanelOptions([...args, "--exclude", "gemini-4-neon"]);
  if (options === "help") assert.fail("Expected review options");
  assert.ok(options.seats.every(seat => seat.id !== "gemini-4-neon"));
  assert.doesNotThrow(() => refusePausedSeats(["gemini-4-neon"], []));
});

void test("the old and the new GLM name both mean the one GLM seat", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "glm-names"];
  const seatsOf = (...more: string[]) => {
    const options = parseReviewPanelOptions([...args, ...more]);
    return options === "help" ? assert.fail("Expected review options") : options.seats.map(seat => seat.id);
  };
  assert.deepEqual(seatsOf("--include", "glm-5.3,glm-5.4"), ["glm-gw"]);
  for (const name of ["glm-5.3", "glm-5.4"]) {
    assert.deepEqual(seatsOf("--include", name), ["glm-gw"]);
    assert.deepEqual(seatsOf("--include", "qwen3.8,glm-5.3", "--exclude", name), ["qwen3.8-gw"]);
    assert.ok(!seatsOf("--exclude", `${name},qwen3.8,kimi-k3.1-pro`).includes("glm-gw"), name);
  }
  assert.deepEqual(reviewPanelRoster.filter(seat => seat.id === "glm-gw").map(seat => [seat.model, seat.displayName]), [[glmReviewModelId, `${glmReviewModelId} (high, gateway)`]]);
});

void test("retired gateway IDs remain accepted only as exclusions", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "retired-seats"];
  for (const id of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "kimi-k3", "kimik3", "kimik3-gw", "minimax-m3", "ergo-1.0"]) {
    assert.throws(() => parseReviewPanelOptions([...args, "--include", id]), /Unknown or retired seat/u);
    assert.doesNotThrow(() => parseReviewPanelOptions([...args, "--exclude", id]));
  }
});

void test("counts a substantive review and excludes a verdict-only reply", () => {
  assert.equal(classifyCompletedReview("VERDICT: SHIP", null).status, "under_delivered");
  assert.equal(classifyCompletedReview("The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP", null).status, "reviewed");
});

void test("writes a complete failed census under private run and sidecar parents", posix, async (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-command-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const priorState = process.env.XDG_STATE_HOME;
  const priorBilling = process.env.CRITIC_BILLING;
  process.env.XDG_STATE_HOME = scratch;
  delete process.env.CRITIC_BILLING;
  context.after(() => {
    if (priorState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = priorState;
    if (priorBilling === undefined) delete process.env.CRITIC_BILLING; else process.env.CRITIC_BILLING = priorBilling;
  });
  // Both reviewers are set up, so the missing checkout is what each of them reports.
  const setUp = ["MUSE_AUTH_PATH", "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE"]
    .map(name => [name, process.env[name]] as const);
  const gatewayHeader = join(scratch, "gateway.header");
  writeFileSync(gatewayHeader, "Authorization: Bearer fixture-only\n", { mode: 0o600 });
  process.env.MUSE_AUTH_PATH = join(scratch, "muse-auth");
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:9/v1";
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = gatewayHeader;
  context.after(() => { for (const [name, value] of setUp) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const directory = await admissionFixture(context);
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) };
  const root = resolveReviewRunsRoot();
  const sidecarRoot = join(scratch, "sidecars");
  for (const path of [root, sidecarRoot]) {
    mkdirSync(path, { recursive: true });
    if (process.platform !== "win32") chmodSync(path, 0o755);
  }
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const output: string[] = [];
  const args = ["--prompt-file", prompt, "--request-id", "census-request", "--repo", scratch, "--base-remote", "fixture",
    "--include", "qwen3.8,musewonder-1.0", "--sidecar-dir", sidecarRoot];
  process.env.CRITIC_BILLING = "wrok";
  assert.equal(await runReviewPanelCommand(args, line => output.push(line), execution), 2);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(output.length, 0);
  delete process.env.CRITIC_BILLING;
  assert.equal(await runReviewPanelCommand(args, line => output.push(line), execution), 2);
  assert.equal(output.length, 1);
  const envelope = JSON.parse(output[0]!) as PanelEnvelope;
  assert.equal(envelope.panelStatus, "failed");
  assert.equal(envelope.headSha, null);
  assert.equal(envelope.baseRef, "refs/remotes/fixture/main");
  assert.deepEqual(envelope.selectedSeatIds, ["musewonder-1.0", "qwen3.8-gw"]);
  assert.deepEqual(envelope.seats.map(seat => [seat.id, seat.outcome.status, seat.outcome.routeKind]),
    [["musewonder-1.0", "config_error", "host"], ["qwen3.8-gw", "config_error", "gateway"]]);
  const [runId] = readdirSync(root);
  const manifest = readReviewRunManifest(join(root, runId!));
  assert.equal(manifest.kind, "ok");
  assert.equal(manifest.manifest.status, "failed");
  assert.equal(manifest.manifest.completedReviews, 0);
  assert.deepEqual(manifest.manifest.selectedSeatIds, envelope.selectedSeatIds);
  assert.equal(envelope.sidecarRunDir, join(sidecarRoot, runId!));
  for (const seat of envelope.seats) {
    assert.deepEqual(JSON.parse(readFileSync(join(envelope.sidecarRunDir, `${seat.id}.json`), "utf8")), seat);
  }
  if (process.platform !== "win32") {
    for (const path of [root, sidecarRoot]) assert.equal(statSync(path).mode & 0o777, 0o700);
  }
});

async function configuredFixtureGateway(context: TestContext) {
  const credentials = realpathSync(mkdtempSync(join(tmpdir(), "cairn-fixture-credentials-")));
  const server = createHttpServer((_request, response) => { response.end(JSON.stringify({ data: [{ id: glmReviewModelId }] })); }).listen(0, "127.0.0.1");
  context.after(() => { server.close(); rmSync(credentials, { recursive: true, force: true }); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  const names = ["CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE"] as const;
  const prior = names.map(name => [name, process.env[name]] as const);
  context.after(() => { for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = writeOwnerCredential(createCredentialDirectory(credentials), "gateway",
    new URL(baseUrl + "/chat/completions"), "fixture-only");
}

void test("a host that never answers the risk question holds up no command", posix, async context => {
  const { args, scratch } = requestSandbox(context);
  await configuredFixtureGateway(context);
  emptyCommitCheckout(scratch);
  const head = readFileSync(join(scratch, ".git", "HEAD"), "utf8").trim();
  mkdirSync(join(scratch, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(scratch, ".git", "refs", "remotes", "origin", "main"), `${head}\n`);
  writeFileSync(join(scratch, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git\n`);
  const directory = await admissionFixture(context);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const asked: { question: unknown; signal: AbortSignal }[] = [];
  const output: string[] = [];
  await runReviewPanelCommand(args("risk-unanswered").map(value => value === "fixture" ? "origin" : value), line => output.push(line), {
    openAdmission: () => ReviewAdmission.open(directory, fixtureHost()),
    askRisk: (question, signal) => {
      asked.push({ question, signal });
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
    },
  });
  assert.deepEqual(asked.map(call => [call.question, call.signal.aborted]), [[{ repo: "owner/repo", commit: head, base: "main", baseCommit: head }, true]], stderr.join(""));
  assert.doesNotMatch(stderr.join(""), /risk question/u);
  assert.equal(output.length, 1);
});

void test("a panel with files left out asks no risk question", posix, async context => {
  const { args, scratch } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const git = (...arguments_: string[]) => gitIn(scratch, arguments_);
  git("init", "-q");
  git("remote", "add", "origin", `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`);
  writeFileSync(join(scratch, "left-out.md"), "one\n");
  writeFileSync(join(scratch, "kept.md"), "one\n");
  git("add", "left-out.md", "kept.md");
  git("-c", "user.name=Seat", "-c", "user.email=seat@example.invalid", "commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(scratch, "left-out.md"), "two\n");
  writeFileSync(join(scratch, "kept.md"), "two\n");
  git("-c", "user.name=Seat", "-c", "user.email=seat@example.invalid", "commit", "-qam", "change");
  const directory = await admissionFixture(context);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const asked: unknown[] = [];
  const run = (id: string, extra: string[]) => runReviewPanelCommand([...args(id).map(value => value === "fixture" ? "origin" : value), ...extra], () => {},
    { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), askRisk: question => { asked.push(question); return Promise.resolve(); } });
  await run("risk-whole", []);
  assert.equal(asked.length, 1, stderr.join(""));
  await run("risk-left-out", ["--leave-out", "left-out.md"]);
  assert.equal(asked.length, 1, stderr.join(""));
});

async function rulesRound(context: TestContext, rules: string | undefined) {
  const { args, scratch } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const home = join(scratch, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const rulesFile = join(home, ".claude", "AGENTS.md");
  if (rules !== undefined) writeFileSync(rulesFile, rules);
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  context.after(() => { if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome; });
  const directory = await admissionFixture(context);
  const output: string[] = [];
  const run = (id: string) => runReviewPanelCommand(args(id), line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
  return { rulesFile, output, run, warnings: async (id: string) => { await run(id); return (JSON.parse(output[0]!) as PanelEnvelope).billing.warnings; } };
}

void test("a missing installed shared rules file is named once in the round's billing warnings", posix, async context => {
  const round = await rulesRound(context, undefined);
  assert.deepEqual(await round.warnings("shared-rules-missing"),
    [`Shared agent rules not offered: ${round.rulesFile} is missing, empty, too large or unreadable`]);
});

void test("an ordinary panel records the digest of the installed shared rules", posix, async context => {
  const rules = "Never duplicate a constant.\n";
  const round = await rulesRound(context, rules);
  assert.deepEqual(await round.warnings("shared-rules-present"), [`Shared agent rules read, sha256 ${createHash("sha256").update(rules).digest("hex")}`]);
});

void test("a rules update does not change the request fingerprint of a same-request retry", posix, async context => {
  const round = await rulesRound(context, "Never duplicate a constant.\n");
  const exitCode = await round.run("shared-rules-retry");
  writeFileSync(round.rulesFile, "Never duplicate a constant, and never inline the rules.\n");
  assert.equal(await round.run("shared-rules-retry"), exitCode);
  assert.equal(round.output[1], round.output[0]);
});

void test("refuses a replacement admission database even when its contents match", posix, async context => {
  const directory = await admissionFixture(context);
  await provisionReviewAdmission("review-fixture", directory);
  const database = join(directory, "admission.sqlite");
  renameSync(database, join(directory, "original.sqlite"));
  writeFileSync(database, readFileSync(join(directory, "original.sqlite")), { mode: 0o600 });
  await assert.rejects(ReviewAdmission.open(directory, fixtureHost()), /ownership unknown/u);
});

void test("refuses an orphaned launch intent in installed state", posix, async context => {
  const directory = await admissionFixture(context);
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { enableForeignKeyConstraints: false });
  try { database.prepare("INSERT INTO launches (run) VALUES ('missing')").run(); }
  finally { database.close(); }
  await assert.rejects(ReviewAdmission.open(directory, fixtureHost()), /ownership unknown/u);
});

void test("matches a stepped reservation model for caps and start spacing", posix, async context => {
  const directory = await admissionFixture(context);
  let now = 100;
  const admission = await ReviewAdmission.open(directory, fixtureHost(() => now));
  const reader = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  context.after(() => { reader.close(); admission.close(); });
  const phase = (id: string) => reader.prepare("SELECT phase FROM panels WHERE id=?").get(id)?.phase;
  const { key, approval, evidence } = approvalFixture();
  admission.activateCalibration({ ...snapshotService(directory), profile: approval.profile }, approval, evidence);
  const signal = new AbortController().signal;
  await admission.reserve("first", key, signal);
  await admission.launch("first", signal, record => record(process.pid));
  admission.endBurst("first");
  for (const elapsed of [0, 9, 10]) {
    now = 100 + elapsed;
    const contender = new AbortController();
    const waiting = admission.reserve("second", key, contender.signal);
    assert.equal(phase("second"), elapsed < 10 ? "queued" : "reserved");
    if (elapsed < 10) {
      contender.abort();
      await assert.rejects(waiting, { name: "AbortError" });
    } else await waiting;
  }
  await admission.launch("second", signal, record => record(process.pid));
  admission.endBurst("second");
  now += 10;
  const contender = new AbortController();
  const waiting = admission.reserve("third", key, contender.signal);
  assert.equal(phase("third"), "queued");
  contender.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

void test("retains calibration exclusivity through stop and recovery", posix, async context => {
  const directory = await admissionFixture(context);
  let now = 100;
  let owner = fixtureBirth;
  const admission = await ReviewAdmission.open(directory, calibrationHost(() => now, () => owner));
  context.after(() => admission.close());
  const signal = new AbortController().signal;
  const step = await admission.reserveCalibration({ approval: "one", maxConcurrentPanels: 2, totalStarts: 1,
    spacingMs: 0, durationMs: 50, recoveryMs: 10 }, signal);
  assert.throws(() => admission.finishCalibration(step, []), /recovery pending/u);
  await admission.reserve("calibration", "unknown", signal, step);
  await admission.launch("calibration", signal, record => record(process.pid));
  await admission.finish("calibration", false);
  const { stoppedBy, drainedAt } = await superviseReviewCalibration(admission, step, signal, () => false);
  assert.equal(stoppedBy, "safety");
  await assert.rejects(admission.launch("calibration", signal, () => assert.fail("spawned after stop")), /calibration stopped/u);
  const regular = new AbortController();
  const waiting = admission.reserve("waiting", "unknown", regular.signal);
  regular.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  now += 10;
  const healthy = [{ at: drainedAt, healthy: true }, { at: now, healthy: true }];
  assert.throws(() => admission.finishCalibration(step, [{ ...healthy[0]!, healthy: false }, healthy[1]!]), /recovery pending/u);
  owner = "different-owner";
  assert.throws(() => admission.finishCalibration(step, healthy), /owner changed/u);
  owner = fixtureBirth;
  const digest = admission.finishCalibration(step, healthy);
  const receipt = JSON.parse(readFileSync(join(directory, `recovery-${step}.json`), "utf8")) as
    { launches: { pid: number }[]; drainedAt: number };
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.equal(receipt.launches[0]?.pid, process.pid);
  assert.equal(receipt.drainedAt, drainedAt);
  await admission.reserve("regular", "unknown", signal);
});

void test("closes the calibration launch gate on lease loss or wall expiry", posix, async context => {
  const directory = await admissionFixture(context);
  let now = 100;
  let wall = 100;
  let finalCheck = false;
  let clockReads = 0;
  const admission = await ReviewAdmission.open(directory, calibrationHost(
    () => finalCheck && ++clockReads > 2 ? now + 3_000 : now, undefined, () => wall));
  context.after(() => admission.close());
  const signal = new AbortController().signal;
  for (const expiry of ["lease", "wall"] as const) {
    const step = await admission.reserveCalibration({ approval: "one", maxConcurrentPanels: 1, totalStarts: 1,
      spacingMs: 0, durationMs: 10_000, recoveryMs: 1 }, signal);
    await admission.reserve(expiry, "unknown", signal, step);
    if (expiry === "lease") {
      finalCheck = true;
      await assert.rejects(admission.launch(expiry, signal, () => assert.fail("preparation started after intent"), "preparation"),
        /calibration stopped/u);
      finalCheck = false;
      assert.equal(admission.calibrationLaunches(step)[0]?.pid, 0);
      now += 3_000;
    } else wall += 10_000;
    assert.equal(admission.renewCalibration(step), false);
    await assert.rejects(admission.launch(expiry, signal, () => assert.fail("preparation started"), "preparation"), /calibration stopped/u);
    assert.throws(() => admission.assertCalibrationRunning(expiry), /calibration stopped/u);
    await admission.finish(expiry, true);
    const drainedAt = admission.markCalibrationDrained(step);
    now += 1;
    admission.finishCalibration(step, [{ at: drainedAt, healthy: true }, { at: now, healthy: true }]);
  }
  const interrupted = await admission.reserveCalibration({ approval: "interrupted", maxConcurrentPanels: 1,
    totalStarts: 1, spacingMs: 0, durationMs: 100, recoveryMs: 1 }, signal);
  await admission.reserve("interrupted", "unknown", signal, interrupted);
  await admission.launch("interrupted", signal, record => record(process.pid), "preparation");
  const successor = await ReviewAdmission.open(directory, calibrationHost(() => now, () => "new-owner"));
  context.after(() => successor.close());
  const contender = new AbortController();
  const waiting = successor.reserve("regular", "unknown", contender.signal);
  contender.abort();
  await assert.rejects(waiting, /ownership unknown/u);
  assert.equal(admission.calibrationLaunches(interrupted)[0]?.pid, process.pid);
});

void test("keeps preparation and calibration spacing out of regular admission", posix, async context => {
  const directory = await admissionFixture(context);
  let now = 100;
  const admission = await ReviewAdmission.open(directory, calibrationHost(() => now));
  const reader = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  context.after(() => { reader.close(); admission.close(); });
  const signal = new AbortController().signal;
  const { key, approval, evidence } = approvalFixture(undefined,
    { maxConcurrentPanels: 1, minStartSpacingMs: 200, expiresAt: 1_000 });
  admission.activateCalibration({ ...snapshotService(directory), profile: approval.profile }, approval, evidence);
  await admission.reserve("regular", key, signal);
  await admission.launch("regular", signal, record => record(process.pid));
  await admission.finish("regular", true);
  const step = await admission.reserveCalibration({ approval: "step", maxConcurrentPanels: 2, totalStarts: 2,
    spacingMs: 10, durationMs: 60, recoveryMs: 1 }, signal);
  await admission.reserve("first", "unknown", signal, step);
  await admission.launch("first", signal, record => record(process.pid), "preparation");
  assert.equal(reader.prepare("SELECT budget FROM steps WHERE id=?").get(step)?.budget, 2);
  await admission.launch("first", signal, record => record(process.pid));
  admission.endBurst("first");
  now += 9;
  const early = new AbortController();
  const waiting = admission.reserve("early", "unknown", early.signal, step);
  early.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  now += 1;
  await admission.reserve("second", "unknown", signal, step);
  await admission.launch("second", signal, record => record(process.pid));
  assert.equal(reader.prepare("SELECT budget FROM steps WHERE id=?").get(step)?.budget, 0);
  await assert.rejects(admission.reserve("past-budget", "unknown", signal, step), /calibration stopped/u);
  assert.equal(reader.prepare("SELECT stamp FROM authority").get()?.stamp, 100);
  assert.equal(reader.prepare("SELECT stamp FROM steps WHERE id=?").get(step)?.stamp, now);
});

/** Whether the panel is still waiting after its first try for a slot. */
async function stillWaits(admission: ReviewAdmission, id: string): Promise<boolean> {
  const stop = new AbortController();
  const waiting = admission.grant(id, stop.signal);
  stop.abort();
  return waiting.then(() => false, (error: unknown) => {
    assert.equal((error as Error).name, "AbortError");
    return true;
  });
}

async function slotFixture(context: TestContext, panelSlots: number) {
  const directory = await admissionFixture(context);
  const clock = { now: 100 };
  const admission = await ReviewAdmission.open(directory, fixtureHost(() => clock.now));
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => { database.close(); admission.close(); });
  admission.panelSlots = panelSlots;
  const signal = new AbortController().signal;
  const launch = (id: string) => admission.launch(id, signal, record => record(process.pid));
  const run = async (id: string, profile: string) => {
    await admission.reserve(id, profile, signal);
    await launch(id);
    admission.endBurst(id);
  };
  const phases = () => Object.fromEntries(database.prepare("SELECT id, phase FROM panels").all().map(row => [String(row.id), String(row.phase)]));
  return { directory, clock, admission, database, signal, launch, run, phases };
}

void test("at setting 2 two panels with different seats run together and a third waits", posix, async context => {
  const { clock, admission, run, phases } = await slotFixture(context, 2);
  await run("first", "seats-one");
  clock.now += 29_999;
  admission.enqueue("early", "seats-two");
  assert.equal(await stillWaits(admission, "early"), true);
  clock.now += 1;
  await run("second", "seats-two");
  clock.now += 30_000;
  admission.enqueue("third", "seats-three");
  assert.equal(await stillWaits(admission, "third"), true);
  assert.deepEqual(phases(), { first: "running", second: "running" });
});

void test("without the setting a second panel waits for the first", posix, async context => {
  const { clock, admission, run, phases } = await slotFixture(context, 1);
  await run("first", "seats-one");
  clock.now += 30_000;
  admission.enqueue("second", "seats-two");
  assert.equal(await stillWaits(admission, "second"), true);
  assert.deepEqual(phases(), { first: "running" });
});

void test("a running panel's measured limit binds a newcomer above the setting", posix, async context => {
  const { directory, clock, admission, run, phases } = await slotFixture(context, 4);
  const { key, approval, evidence } = approvalFixture();
  admission.activateCalibration({ ...snapshotService(directory), profile: approval.profile }, approval, evidence);
  await run("measured", key);
  clock.now += 30_000;
  await run("second", "seats-two");
  clock.now += 30_000;
  admission.enqueue("third", "seats-three");
  assert.equal(await stillWaits(admission, "third"), true);
  assert.deepEqual(phases(), { measured: "running", second: "running" });
});

void test("a granted panel whose start is refused is released and never queued again", posix, async context => {
  const { clock, admission, signal, launch, run, phases } = await slotFixture(context, 2);
  await run("first", "seats-one");
  clock.now += 30_000;
  await admission.reserve("second", "seats-two", signal);
  admission.panelSlots = 1;
  await assert.rejects(launch("second"), { message: "Review start refused: no slot is free" });
  assert.equal(phases().second, "reserved");
  await admission.finish("second", true);
  assert.deepEqual(phases(), { first: "running" });
});

void test("an unaccounted calibration member stops new starts and leaves a panel under way", posix, async context => {
  const { clock, admission, database, signal, launch, run, phases } = await slotFixture(context, 4);
  await run("under-way", "seats-one");
  clock.now += 30_000;
  await admission.reserve("granted", "seats-two", signal);
  database.exec("INSERT INTO panels (id,boot,pid,birth,profile,step,phase) SELECT 'uncertain',boot,pid,birth,profile,'measured','unresolved' FROM panels WHERE id='under-way'");
  await launch("under-way");
  await assert.rejects(launch("granted"), { message: "Review ownership unknown" });
  admission.enqueue("new", "seats-three");
  await assert.rejects(admission.grant("new", signal), { message: "Review ownership unknown" });
  assert.deepEqual(phases(), { "under-way": "running", granted: "reserved", uncertain: "unresolved" });
});

void test("the config's slot setting reaches admission, and an unreadable config gives one slot with a line", posix, async context => {
  const { scratch, args } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const directory = await admissionFixture(context);
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.reviewPanelSlots = 3;
  mkdirSync(join(scratch, "cairn"));
  const file = join(scratch, "cairn", "config.json");
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const read = async (id: string, content: string | undefined) => {
    if (content === undefined) rmSync(file, { force: true }); else writeFileSync(file, content);
    stderr.length = 0;
    const admission = await ReviewAdmission.open(directory, fixtureHost());
    await runReviewPanelCommand([...args(id)], () => {}, { openAdmission: () => Promise.resolve(admission) });
    return [admission.panelSlots, stderr.filter(line => line.includes("one review panel runs at a time")).length];
  };
  assert.deepEqual(await read("slots-set", JSON.stringify(config)), [3, 0]);
  assert.deepEqual(await read("slots-missing", undefined), [1, 0]);
  assert.deepEqual(await read("slots-invalid", "{"), [1, 1]);
});

void test("a pool run with a Codex seat never replays a run recorded while that seat used the machine's own login", () => {
  const commits = { head: "a".repeat(40), base: "b".repeat(40) };
  const routes = { gateway: undefined, direct: undefined };
  const pool = { kind: "pool" as const, connector: undefined as never };
  const parsed = (seats: string) => {
    const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fingerprint-fixture", "--repo", "/fixture/repo", "--include", seats]);
    assert.ok(options !== "help");
    return options;
  };
  // The record format of the releases whose Codex seat always used the machine's own login.
  const earlier = (seats: string, login: string[]) => {
    const options = parsed(seats);
    return createHash("sha256").update(JSON.stringify(["review-panel-request-v1", "drydock", options.repo, options.targetBranch,
      options.baseRemote, options.seats.map(seat => [seat.id, seat.model]), options.timeoutMs, "undetermined",
      null, null, null, null, null, null, process.env.CODEX_HOME ?? null, commits.head, commits.base,
      createHash("sha256").update("Focus").digest("hex"), ...login])).digest("hex");
  };
  const now = (seats: string, login: Parameters<typeof requestFingerprint>[5]) =>
    requestFingerprint(parsed(seats), "Focus", undefined, routes, commits, login);
  assert.notEqual(now("codex-gpt-6.2-sol", pool), earlier("codex-gpt-6.2-sol", ["pool"]));
  assert.equal(now("sonnet", pool), earlier("sonnet", ["pool"]));
  assert.equal(now("codex-gpt-6.2-sol", { kind: "own" }), earlier("codex-gpt-6.2-sol", []));
});

void test("a request without --leave-out keeps the fingerprint of earlier releases, and each set of left-out paths has its own", posix, context => {
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: undefined });
  const fingerprint = (...more: string[]) => {
    const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fingerprint-fixture", "--repo", "/fixture/repo",
      "--include", "sonnet", ...more]);
    assert.ok(options !== "help");
    return requestFingerprint(options, "Focus", undefined, { gateway: undefined, direct: undefined },
      { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" });
  };
  // Printed by commit a201c5ee's command, which had no --leave-out.
  const earlier = "1efdbc23ff139962c53b0f55be9afc992b21ad1f048d16d18d1a775d224bcee9";
  assert.equal(fingerprint(), earlier);
  const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fingerprint-fixture", "--repo", "/fixture/repo",
    "--include", "sonnet"]);
  assert.ok(options !== "help");
  const legacyDegraded = createHash("sha256").update(JSON.stringify(["review-panel-request-v1", "drydock", options.repo, "main",
    "origin", options.seats.map(seat => [seat.id, seat.model]), options.timeoutMs, "degraded",
    null, null, null, null, null, null, null, "a".repeat(40), "b".repeat(40), createHash("sha256").update("Focus").digest("hex")])).digest("hex");
  assert.equal(fingerprint("--tool-capability", "degraded"), legacyDegraded);
  const both = fingerprint("--leave-out", "b.txt", "--leave-out", "a.txt");
  assert.equal(both, fingerprint("--leave-out", "a.txt", "--leave-out", "b.txt", "--leave-out", "a.txt"));
  assert.equal(new Set([earlier, both, fingerprint("--leave-out", "a.txt")]).size, 3);
  assert.throws(() => fingerprint("--leave-out="), /--leave-out is empty/u);
  for (const path of ["/fixture/repo/a.txt", "./a.txt", "folder/../a.txt", ".."]) {
    assert.throws(() => fingerprint("--leave-out", path), /--leave-out takes a path from the repository root/u, path);
  }
  assert.throws(() => parseApproachOptions([...approachArgs("brief.md", "approach-leave-out"), "--leave-out", "a.txt"]), /--leave-out/u);
  assert.throws(() => calibrationPanelIdentity(["--prompt-file", "focus.md", "--request-id", "fingerprint-fixture", "--leave-out", "a.txt"]),
    /Calibration does not take --leave-out/u);
});

void test("returns the accepted run for a repeated request ID and starts a new run for a new ID", posix, async context => {
  const { scratch, prompt, args } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const directory = join(scratch, "admission");
  const outputs: string[] = [];
  const run = (id: string) => runReviewPanelCommand(args(id), line => outputs.push(line),
    { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
  assert.equal(await run("first-request"), 2);
  assert.equal(outputs.length, 0);
  assert.equal(existsSync(resolveReviewRunsRoot()), false);
  await provisionReviewAdmission("review-fixture", directory);
  assert.equal(await run("first-request"), 2);
  assert.equal(await run("first-request"), 2);
  assert.equal(outputs.length, 2);
  assert.equal(outputs[1], outputs[0]);
  assert.deepEqual(readdirSync(resolveReviewRunsRoot()), ["first-request"]);
  writeFileSync(prompt, "Check a different change.");
  assert.equal(await run("first-request"), 2);
  assert.equal(outputs.length, 2);
  assert.equal(await run("second-request"), 2);
  assert.deepEqual(readdirSync(resolveReviewRunsRoot()).sort(), ["first-request", "second-request"]);
});

void test("keeps calibration runs and sidecars out of production history", posix, async context => {
  const { scratch, args } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const directory = join(scratch, "admission");
  await provisionReviewAdmission("review-fixture", directory);
  const host = calibrationHost(() => 100);
  const openAdmission = () => ReviewAdmission.open(directory, host);
  const admission = await openAdmission();
  context.after(() => admission.close());
  const production = "production-run";
  assert.equal(await runReviewPanelCommand(args(production), () => {}, { openAdmission }), 2);
  const prodManifest = join(resolveReviewRunsRoot(), production, "run.json");
  const before = readFileSync(prodManifest);
  const step = await admission.reserveCalibration({ approval: "fixture", maxConcurrentPanels: 1, totalStarts: 1,
    spacingMs: 0, durationMs: 1_000, recoveryMs: 1 }, new AbortController().signal);
  const artifactRoot = join(directory, "results");
  const calibration = [...args("calibration-run"), "--sidecar-dir", resolveReviewRunsRoot()];
  assert.equal(await runCalibrationPanel(calibration, calibrationPanelIdentity(calibration).identity, {
    openAdmission, artifactRoot, calibration: step, commits: { head: "pinned-head", base: "pinned-base" },
  }, () => {}), 2);
  assert.deepEqual(readdirSync(resolveReviewRunsRoot()), [production]);
  assert.deepEqual(readFileSync(prodManifest), before);
  assert.equal(readReviewRunManifest(join(artifactRoot, "calibration-run")).kind, "ok");
  assert.equal(existsSync(join(artifactRoot, "calibration-run", "qwen3.8-gw.json")), true);
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  try { assert.deepEqual(database.prepare("SELECT id FROM requests").all().map(row => row.id), [production]); }
  finally { database.close(); }
});

void test("finalizes a dead holder's accepted request and replays it to the waiter", posix, async context => {
  const directory = await admissionFixture(context);
  const admission = await ReviewAdmission.open(directory, fixtureHost());
  const waiter = await ReviewAdmission.open(directory, fixtureHost());
  context.after(() => waiter.close());
  assert.deepEqual(admission.admit("held-request", "unknown", "print-a"), { kind: "queued" });
  await admission.grant("held-request", new AbortController().signal);
  assert.deepEqual(admission.admit("held-request", "unknown", "print-a"), { kind: "wait" });
  assert.throws(() => admission.admit("held-request", "unknown", "print-b"), /different review/u);
  assert.deepEqual(waiter.lookup("held-request", "print-a"), { kind: "wait" });
  // Closing gives up the lock, as the holder's end does.
  admission.close();
  const ended = { kind: "finished", result: { exitCode: 2, stdout: "", stderr: "Review run held-request ended without a result" } };
  assert.deepEqual(waiter.lookup("held-request", "print-a"), ended);
  assert.deepEqual(waiter.admit("held-request", "unknown", "print-a"), ended);
});

void test("activates only when no review run outside admission is still running", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-activate-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const legacy = join(root, "runs", "legacy-run");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "run.json"), JSON.stringify({ runId: "legacy-run", repo: root, targetBranch: "main", baseRemote: "origin",
    selectedSeatIds: [], expectedSeats: 0, startedAt: new Date().toISOString(), pid: process.pid }));
  const inputs = { directory: join(root, "state", "admission"), roots: [join(root, "runs")], node: () => "review-fixture" };
  const lines: string[] = [];
  await assert.rejects(activateReviewAdmission([], line => lines.push(line), inputs), /legacy-run/u);
  assert.equal(existsSync(inputs.directory), false);
  rmSync(legacy, { recursive: true });
  assert.equal(await activateReviewAdmission([], line => lines.push(line), inputs), 0);
  assert.deepEqual(lines, ["Review admission active for node review-fixture"]);
  await assert.rejects(activateReviewAdmission([], () => {}, { ...inputs, node: () => "other-node" }), /belongs to node review-fixture, not other-node/u);
});

void test("the cutover scan passes finished runs and stops on a run with no status, naming its folder", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-cutover-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const writeRun = (name: string, extra: object) => {
    mkdirSync(join(runs, name), { recursive: true });
    writeFileSync(join(runs, name, "run.json"), JSON.stringify({ runId: name, repo: root, targetBranch: "main", baseRemote: "origin",
      selectedSeatIds: [], expectedSeats: 0, startedAt: new Date().toISOString(), pid: process.pid, ...extra }));
  };
  const inputs = { directory: join(root, "state", "admission"), roots: [runs], node: () => "review-fixture" };
  for (const status of ["completed", "failed", "refused"]) {
    writeRun(`finished-${status}`, { status, endedAt: new Date().toISOString() });
  }
  await verifyReviewAdmissionCutover(inputs);
  writeRun("active-run", {});
  mkdirSync(join(runs, "interrupted-run"));
  writeFileSync(join(runs, "interrupted-run", ".run.json.abc.tmp"), "{}");
  await assert.rejects(verifyReviewAdmissionCutover(inputs), error => error instanceof Error
    && error.message.includes(join(runs, "active-run"))
    && error.message.includes(join(runs, "interrupted-run")) && !error.message.includes("finished-"));
});

void test("capacity snapshot reads committed WAL and leaves dead reservations for admission", posix, async context => {
  const directory = await admissionFixture(context);
  const path = join(directory, "admission.sqlite");
  const service = snapshotService(directory);
  const zero = { activity: { activePanelCount: 0, observedAt: 100 }, calibration: null };
  assert.equal(existsSync(path + "-wal"), false);
  assert.deepEqual(await ReviewAdmission.readCapacity(service, fixtureHost()), zero);
  // A judge reads the real clock, so the round beside it must be written on it.
  const host = () => fixtureHost(() => Number(process.hrtime.bigint() / 1_000_000n));
  const writer = await ReviewAdmission.open(directory, host());
  const pending = new DatabaseSync(path);
  const signal = new AbortController().signal;
  try {
    await writer.reserve("reserved", "profile", signal);
    assert.ok(statSync(path + "-wal").size > 32);
    pending.exec("BEGIN IMMEDIATE; UPDATE panels SET phase='queued'");
    assert.equal((await ReviewAdmission.readCapacity(service, host())).activity?.activePanelCount, 1);
    pending.exec("ROLLBACK");
    const window = { now: () => 0, executeUntil: 60_000, drainUntil: 120_000 };
    await ReviewAdmission.runPaid(service, "judge", "judge", window, signal, async () => {
      assert.equal((await ReviewAdmission.readCapacity(service, host())).activity?.activePanelCount, 1);
    });
    pending.exec("UPDATE panels SET lock='review-gone.lock'");
    assert.deepEqual(await ReviewAdmission.readCapacity(service, host()), zero);
    assert.equal(pending.prepare("SELECT phase FROM panels").get()?.phase, "reserved");
  } finally { pending.close(); writer.close(); }
});

void test("capacity snapshot refuses missing or foreign authority without recreating it", posix, async context => {
  const directory = await admissionFixture(context);
  const path = join(directory, "admission.sqlite");
  const service = snapshotService(directory);
  const unknown = { activity: null, calibration: null };
  assert.deepEqual(await ReviewAdmission.readCapacity({ ...service, nodeId: "other" }, fixtureHost()), unknown);
  assert.deepEqual(await ReviewAdmission.readCapacity({ ...service, uid: service.uid + 1 }, fixtureHost()), unknown);
  const reading = ReviewAdmission.readCapacity(service, fixtureHost());
  renameSync(path, join(directory, "detached.sqlite"));
  assert.deepEqual(await reading, unknown);
  assert.deepEqual(await ReviewAdmission.readCapacity(service, fixtureHost()), unknown);
  assert.equal(existsSync(path), false);
});

void test("calibration activation rolls back when the approval write fails", posix, async context => {
  const directory = await admissionFixture(context);
  const writer = await ReviewAdmission.open(directory, fixtureHost());
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => { database.close(); writer.close(); });
  const { approval, evidence } = approvalFixture();
  const service = { ...snapshotService(directory), profile: approval.profile };
  assert.throws(() => writer.activateCalibration(service, approval, Buffer.from("other evidence")), /approval is invalid/u);
  assert.throws(() => writer.activateCalibration(service, { ...approval, measurement: { ...approval.measurement, maxConcurrentPanels: 99 } }, evidence),
    /approval is invalid/u);
  database.exec(`CREATE TRIGGER reject_approval BEFORE INSERT ON calibration WHEN new.profile LIKE '@approval:%'
    BEGIN SELECT RAISE(ABORT, 'fixture rejects approval'); END`);
  assert.throws(() => writer.activateCalibration(service, approval, evidence), /fixture rejects approval/u);
  assert.deepEqual(database.prepare("SELECT profile FROM calibration").all(), []);
  database.exec("DROP TRIGGER reject_approval");
  writer.activateCalibration(service, approval, evidence);
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
  database.prepare("UPDATE calibration SET value=? WHERE profile NOT LIKE '@%'")
    .run(JSON.stringify({ ...approval.measurement, maxConcurrentPanels: 99 }));
  assert.deepEqual(await ReviewAdmission.readCapacity(service, fixtureHost()),
    { calibration: null, activity: { activePanelCount: 0, observedAt: 100 } });
});

void test("reuses a selected pre-upgrade calibration while its approval and time window are valid", posix, async context => {
  const directory = await admissionFixture(context);
  const { key, approval } = approvalFixture();
  const service = { ...snapshotService(directory), profile: approval.profile };
  // This is the exact roster hash from origin/main before PR #1672 changed displayName.
  const legacyRosterVersion = "75be6c0b9274788ee8934189977aeb2b9ac4a0226f40ac1a818bcd1d0ef239aa";
  const measurement = { ...approval.measurement, rosterVersion: legacyRosterVersion };
  const legacyKey = `${measurement.workloadVersion}:${legacyRosterVersion}`;
  const value = JSON.stringify(measurement);
  const binding = JSON.stringify({ nodeId: service.nodeId, profileKey: legacyKey,
    measurementDigest: createHash("sha256").update(value).digest("hex") });
  let now = 100;
  const host = calibrationHost(() => now);
  const admission = await ReviewAdmission.open(directory, host);
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => { database.close(); admission.close(); });
  const save = database.prepare("INSERT OR REPLACE INTO calibration (profile, value) VALUES (?, ?)");
  save.run(legacyKey, value);
  save.run(`@approval:${legacyKey}`, binding);
  save.run("@review-capacity", legacyKey);

  const readCalibration = async () => (await ReviewAdmission.readCapacity(service, host)).calibration;
  assert.notEqual(key, legacyKey);
  assert.deepEqual(await readCalibration(), measurement);

  save.run(legacyKey, JSON.stringify({ ...measurement, maxConcurrentPanels: 99 }));
  assert.equal(await readCalibration(), null);
  save.run(legacyKey, value);
  now = measurement.expiresAt;
  assert.equal(await readCalibration(), null);

  now = 100;
  const signal = new AbortController().signal;
  await admission.reserve("legacy-first", key, signal);
  await admission.launch("legacy-first", signal, record => record(process.pid));
  admission.endBurst("legacy-first");
  now += measurement.minStartSpacingMs;
  const contender = new AbortController();
  const waiting = admission.reserve("legacy-second", key, contender.signal);
  try {
    assert.equal(database.prepare("SELECT phase FROM panels WHERE id=?").get("legacy-second")?.phase, "reserved");
    await waiting;
  } finally {
    contender.abort();
    await waiting.catch(error => { if (!(error instanceof Error) || error.name !== "AbortError") throw error; });
  }
});

void test("launcher replacement withdraws calibration independently of zero activity", posix, async context => {
  const directory = await admissionFixture(context);
  const script = join(directory, "codex-fixture");
  writeFileSync(script, "fixture version one", { mode: 0o700 });
  const { approval, evidence } = approvalFixture({ seatIds: ["codex-gpt-6.2-sol"], codex: script });
  const service = { ...snapshotService(directory), profile: approval.profile };
  const writer = await ReviewAdmission.open(directory, fixtureHost());
  context.after(() => writer.close());
  writer.activateCalibration(service, approval, evidence);
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
  writeFileSync(script, "fixture version two");
  assert.deepEqual(await ReviewAdmission.readCapacity(service, fixtureHost()),
    { calibration: null, activity: { activePanelCount: 0, observedAt: 100 } });
});

void test("Muse contributor changes withdraw calibration until the setting is restored", posix, async context => {
  const directory = await admissionFixture(context);
  const settings = join(dirname(directory), "muse", "settings.json");
  mkdirSync(dirname(settings));
  context.mock.property(process, "env", { ...process.env, XDG_CONFIG_HOME: dirname(directory) });
  const script = join(directory, "muse-bin-fixture");
  writeFileSync(script, "fixture version", { mode: 0o700 });
  const { approval, evidence } = approvalFixture({ seatIds: ["musewonder-1.0"], muse: script });
  const service = { ...snapshotService(directory), profile: approval.profile };
  const writer = await ReviewAdmission.open(directory, fixtureHost());
  context.after(() => writer.close());
  writer.activateCalibration(service, approval, evidence);
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
  writeFileSync(settings, '{"contributor_mode_enabled":true}', { mode: 0o600 });
  assert.deepEqual(await ReviewAdmission.readCapacity(service, fixtureHost()),
    { calibration: null, activity: { activePanelCount: 0, observedAt: 100 } });
  writeFileSync(settings, '{"contributor_mode_enabled":"true"}');
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
  writeFileSync(settings, 'malformed JSON');
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
  rmSync(settings);
  assert.deepEqual((await ReviewAdmission.readCapacity(service, fixtureHost())).calibration, approval.measurement);
});

/** The curl that reads the list. With `lose`, its exit never reaches the panel. */
function watchListProcess(context: TestContext, lose?: (child: EventEmitter) => void, path = "/v1/models") {
  const seen = { args: [] as string[] };
  const registerOnce = Reflect.get(EventEmitter.prototype, "once");
  context.mock.method(EventEmitter.prototype, "once", function (this: EventEmitter & { spawnargs?: string[] },
    event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event !== "close" || !this.spawnargs?.some(arg => arg.endsWith(path))) return registerOnce.call(this, event, listener);
    seen.args = this.spawnargs;
    if (!lose) return registerOnce.call(this, event, listener);
    lose(this);
    return this;
  });
  return seen;
}

type Listing = { status: number; body: unknown; held?: (response: ServerResponse, sidecars: string) => void };

type Launch = ReviewAdmission["launch"];

/** What a test does to a round: a model request it holds open, or its own answer to a seat's launch. */
type Disturbance = { heldModel?: (response: ServerResponse, model: string) => void; seatLaunch?: (launch: Launch) => Launch;
  opened?: (admission: ReviewAdmission, directory: string) => Promise<void>;
  prepare?: (scratch: string, repo: string, bin: string) => void };

async function gatewayRound(context: TestContext, listing: Listing, include = "qwen3.8,glm-5.3",
  aroundListLaunch = <Result,>(start: () => Result): Result => start(), disturbance: Disturbance = {}) {
  const { scratch, prompt } = requestSandbox(context);
  const repo = join(scratch, "repo");
  emptyCommitCheckout(repo);
  // A seat outside the gateway must never reach an installed Claude.
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  disturbance.prepare?.(scratch, repo, bin);
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      const models = request.url === "/v1/models";
      const listed = request.method === "GET" && /^Bearer \S/u.test(request.headers.authorization ?? "");
      requests.push(models ? listed ? "list" : "bad list request" : (JSON.parse(body) as { model: string }).model);
      if (!models && disturbance.heldModel) return void disturbance.heldModel(response, requests.at(-1)!);
      response.writeHead(models ? listing.status : 400, { "content-type": "application/json" });
      const answer = () => response.end(JSON.stringify(models ? listing.body : { error: "request-refused" }));
      if (!models || !listing.held) return void answer();
      response.once("release", answer);
      listing.held(response, join(scratch, "sidecars", "gateway-round"));
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/v1`;
  const header = writeOwnerCredential(createCredentialDirectory(scratch), "gateway", new URL(`${base}/chat/completions`), "fixture-only");
  const prior = { url: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, header: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE };
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = base;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = header;
  context.after(() => {
    if (prior.url === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL; else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = prior.url;
    if (prior.header === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE; else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prior.header;
  });
  const directory = await admissionFixture(context);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const output: string[] = [];
  let listLaunches = 0;
  const openAdmission = async () => {
    const admission = await ReviewAdmission.open(directory, fixtureHost());
    await disturbance.opened?.(admission, directory);
    const launch = admission.launch.bind(admission);
    admission.launch = (id, signal, action, role, seat) => {
      if (role === "seat" && disturbance.seatLaunch) return disturbance.seatLaunch(launch)(id, signal, action, role, seat);
      if (role !== "preparation" || seat !== undefined) return launch(id, signal, action, role, seat);
      listLaunches += 1;
      return launch(id, signal, record => aroundListLaunch(() => action(record)), role, seat);
    };
    return admission;
  };
  const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", "gateway-round", "--repo", repo, "--base-remote", "fixture",
    "--include", include,
    "--sidecar-dir", join(scratch, "sidecars")], line => output.push(line), { openAdmission });
  assert.equal(output.length, 1, stderr.join(""));
  const envelope = JSON.parse(output[0]!) as PanelEnvelope;
  const seats = new Map(envelope.seats.map(seat => [seat.id, [seat.outcome.status, "reason" in seat.outcome ? seat.outcome.reason : ""]]));
  const stopped = stderr.join("").split("\n").filter(line => line.startsWith("Review round stopped: "));
  return { requests, seats, envelope, listLaunches, stderr: stderr.join(""), exitCode, stopReason: envelope.stopReason, stopped, panelStatus: envelope.panelStatus };
}

void test("a Neon seat that ran and failed counts like any failed seat", posix, async context => {
  const gemini = createHttpServer((_request, response) => response.end("{}"));
  context.after(() => gemini.close());
  gemini.listen(0, "127.0.0.1");
  await once(gemini, "listening");
  const round = await gatewayRound(context, { status: 200, body: { object: "list", data: [{ id: glmReviewModelId }] } }, "glm-5.3,neon-agy", undefined, {
    heldModel: (response, model) => { response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model)); },
    prepare: (scratch, _repo, bin) => {
      writeFileSync(join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      mkdirSync(join(scratch, "cairn"), { recursive: true });
      const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
        environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
      const clientKeyPath = join(scratch, "cairn", "client-key");
      writeFileSync(clientKeyPath, "fixture-gateway-key\n", { mode: 0o600 });
      config.connector!.modelGateway = { mode: "gateway", relayUrl: "wss://127.0.0.1", clientKeyPath,
        gemini: { port: (gemini.address() as { port: number }).port } };
      writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
    },
  });
  assert.deepEqual(round.seats.get("neon-agy"), ["no_output", "agy exit 1 without an answer, 0 unreadable lines"], round.stderr);
  assert.equal(round.panelStatus, "failed", round.stderr);
});

void test("a Neon seat on a machine with no Gemini gateway is named and raises no bar", posix, async context => {
  const round = await gatewayRound(context, { status: 200, body: { object: "list", data: [{ id: glmReviewModelId }] } }, "glm-5.3,neon-agy", undefined, {
    heldModel: (response, model) => { response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model)); },
  });
  assert.equal(round.seats.get("neon-agy")?.[0], "unavailable", round.stderr);
  assert.match(String(round.seats.get("neon-agy")?.[1]), /no Gemini gateway route/u);
  assert.equal(round.panelStatus, "passed", round.stderr);
});

const refused = (model: string) => ["config_error", `Gateway answered HTTP 400 for model ${model}: request-refused`];

void test("a gateway seat whose model is not on the list is named and makes no call", posix, async context => {
  const data = [glmReviewModelId, "ember-1", "qwen3.8-2.4t-a95b"].map(id => ({ id, object: "model" }));
  const listCurl = watchListProcess(context);
  const round = await gatewayRound(context, { status: 200, body: { object: "list", data } }, "qwen3.8,kimi-k3.1-pro");
  assert.deepEqual(round.seats.get("kimi-k3.1-pro-gw"), ["unavailable", "Gateway model list has no model kimi-k3.1-pro"]);
  assert.deepEqual(round.seats.get("qwen3.8-gw"), refused("qwen3.8-2.4t-a95b"));
  const omitted = round.envelope.seats.find(seat => seat.id === "kimi-k3.1-pro-gw");
  assert.ok(omitted);
  assert.deepEqual([omitted.notSetUp, omitted.voteWeight], [undefined, undefined]);
  assert.deepEqual(round.requests, ["list", "qwen3.8-2.4t-a95b"]);
  assert.equal(round.listLaunches, 1);
  assert.match(listCurl.args.join(" "), / --max-time 10 /u);
});

void test("a model list process whose end is unverified stops the round before any gateway seat", posix, async context => {
  watchListProcess(context, child => {
    child.emit("error", new Error("fixture"));
    context.mock.timers.tick(3000);
  });
  // The clock is stepped only while the launch runs, so it sets and clears its timers on one clock.
  const round = await gatewayRound(context, { status: 200, body: { object: "list", data: [] } }, undefined, start => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try { return start(); }
    finally { context.mock.timers.reset(); }
  });
  const stop = "Gateway model list exit unverified";
  for (const id of ["qwen3.8-gw", "glm-gw"]) assert.deepEqual(round.seats.get(id), ["harness_error", `Round stopped: ${stop}`]);
  assert.deepEqual([round.exitCode, round.stopReason, round.stopped], [2, stop, [`Review round stopped: ${stop}`]]);
  assert.deepEqual(round.requests.filter(request => request !== "list"), []);
});

const emptyList = { status: 200, body: { object: "list", data: [] } };

function assertStopped(round: Awaited<ReturnType<typeof gatewayRound>>, stop: string, seats: Record<string, string>) {
  assert.deepEqual([round.exitCode, round.stopReason, round.stopped], [2, stop, [`Review round stopped: ${stop}`]]);
  assert.deepEqual(Object.fromEntries([...round.seats].map(([id, outcome]) => [id, outcome[1]])), seats);
}

/** Runs `stop` once both seats' model requests are held open, or once a seat has ended without that. */
function whenBothSeatsAsk(context: TestContext, stop: () => void) {
  let asked = 0;
  let early: string | undefined;
  let sidecars = "";
  // Stopping before the seat's result is written would replace its own reason with the stop's.
  const stopOnceRecorded = () => {
    if (existsSync(join(sidecars, `${early}.json`))) stop();
    else if (!context.signal.aborted) setImmediate(stopOnceRecorded);
  };
  return {
    early: () => early,
    prepare: (scratch: string) => { sidecars = join(scratch, "sidecars", "gateway-round"); },
    heldModel: () => { asked += 1; if (asked === 2) stop(); },
    // A seat that ends before both asked leaves the other request held for ever. A preparation launch is no seat's end.
    seatLaunch: (launch: Launch): Launch => (id, signal, action, role, seat) => launch(id, signal, action, role, seat).finally(() => {
      if (asked === 2 || early !== undefined) return;
      early = seat;
      stopOnceRecorded();
    }),
  } satisfies Disturbance & { early: () => string | undefined };
}

async function assertBothStopped(context: TestContext, stop: () => void, reason: string) {
  const disturbance = whenBothSeatsAsk(context, stop);
  const round = await gatewayRound(context, emptyList, undefined, undefined, disturbance);
  const early = disturbance.early();
  assert.equal(early, undefined, `${early} ended before both seats asked: ${round.seats.get(early!)?.join(": ")}`);
  assertStopped(round, reason, { "qwen3.8-gw": `Round stopped: ${reason}`, "glm-gw": `Round stopped: ${reason}` });
}

void test("a process signal that stops a round is named in the result and on each seat", posix, async context => {
  await assertBothStopped(context, () => process.emit("SIGTERM", "SIGTERM"), "Review panel received SIGTERM");
});

void test("a spent time budget that stops a round is named in the result and on each seat", posix, async context => {
  const budget = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  // The round's own budget is the default 20 minutes; every other timer stays real.
  context.mock.method(AbortSignal, "timeout", (ms: number) => ms === 1_200_000 ? budget.signal : timeout(ms));
  await assertBothStopped(context, () => budget.abort(new DOMException("fixture", "TimeoutError")), "Review budget expired");
});

/** Holds the only slot, so the round under test queues; `waited` runs once it is queued. */
async function holdSlot(context: TestContext, admission: ReviewAdmission, directory: string,
  waited: (release: () => Promise<void>) => Promise<void>, now: () => number) {
  const holder = await ReviewAdmission.open(directory, fixtureHost(now));
  context.after(() => holder.close());
  await holder.reserve("holder", "unknown", new AbortController().signal);
  const grant = admission.grant.bind(admission);
  context.mock.method(admission, "grant", async (...parameters: Parameters<typeof grant>) => {
    const waiting = grant(...parameters);
    await waited(() => holder.finish("holder", true));
    return waiting;
  });
}

void test("a round that waited longer than its seats' limit still gives them their full time", posix, async context => {
  const budgets: AbortController[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  context.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 1_200_000) return timeout(ms);
    const budget = new AbortController();
    budgets.push(budget);
    return budget.signal;
  });
  const round = await gatewayRound(context, emptyList, undefined, undefined, {
    opened: (admission, directory) => holdSlot(context, admission, directory, async release => {
      // Every budget that started before the slot is now spent.
      for (const budget of budgets) budget.abort(new DOMException("fixture", "TimeoutError"));
      await release();
    }, () => 100),
  });
  assert.equal(round.stopReason, undefined, round.stderr);
  assert.deepEqual(round.requests.filter(request => request !== "list").sort(), [glmReviewModelId, "qwen3.8-2.4t-a95b"].sort());
});

void test("a slot that comes free after the wait limit starts no seat and leaves the request ID free", posix, async context => {
  const { args } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const directory = await admissionFixture(context);
  let now = 100;
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  // The monotonic clock stands still, as it does while a machine sleeps.
  const blocked = await ReviewAdmission.open(directory, { ...fixtureHost(), wall: () => now });
  await holdSlot(context, blocked, directory, async release => {
    now += 60 * 60_000;
    await release();
  }, () => 100);
  assert.equal(await runReviewPanelCommand(args("starved-round"), () => assert.fail("A seat ran"),
    { openAdmission: () => Promise.resolve(blocked) }), 2);
  assert.match(stderr.join(""), /^cairn review-panel: No review slot came free in 60 minutes; no seat was started$/mu);
  assert.doesNotMatch(stderr.join(""), /Review budget expired/u);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "starved-round")), false);
  const output: string[] = [];
  await runReviewPanelCommand(args("starved-round"), line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
  assert.equal(output.length, 1, stderr.join(""));
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "starved-round")), true);
});

void test("a second caller that takes over gives up 60 minutes after its own start", posix, async context => {
  const { args } = requestSandbox(context);
  await configuredFixtureGateway(context);
  const directory = await admissionFixture(context);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const holder = await ReviewAdmission.open(directory, fixtureHost());
  context.after(() => holder.close());
  await holder.reserve("holder", "unknown", new AbortController().signal);
  let firstNow = 100;
  let secondNow = 100;
  const first = await ReviewAdmission.open(directory, { ...fixtureHost(), wall: () => firstNow });
  // A takeover that outlives its limit gets the slot after some polls, so it fails here instead of hanging.
  let polls: number | undefined;
  const second = await ReviewAdmission.open(directory, { ...fixtureHost(() => {
    if (polls !== undefined && ++polls === 20) void holder.finish("holder", true);
    return 100;
  }), wall: () => secondNow });
  const firstQueued = Promise.withResolvers<void>();
  const firstGrant = first.grant.bind(first);
  context.mock.method(first, "grant", (...parameters: Parameters<typeof firstGrant>) => {
    const waiting = firstGrant(...parameters);
    firstQueued.resolve();
    return waiting;
  });
  const secondSaw = Promise.withResolvers<void>();
  const lookup = second.lookup.bind(second);
  context.mock.method(second, "lookup", (...parameters: Parameters<typeof lookup>) => {
    const state = lookup(...parameters);
    if (state?.kind === "wait") secondSaw.resolve();
    return state;
  });
  const secondGrant = second.grant.bind(second);
  context.mock.method(second, "grant", (...parameters: Parameters<typeof secondGrant>) => {
    const waiting = secondGrant(...parameters);
    // Two more minutes pass, for a caller that had already waited 59.
    secondNow += 2 * 60_000;
    polls = 0;
    return waiting;
  });
  const run = (admission: ReviewAdmission) => runReviewPanelCommand(args("taken-over"), () => assert.fail("A seat ran"),
    { openAdmission: () => Promise.resolve(admission) });
  const firstExit = run(first);
  await firstQueued.promise;
  const secondExit = run(second);
  await secondSaw.promise;
  secondNow += 59 * 60_000;
  firstNow += 60 * 60_000;
  assert.deepEqual(await Promise.all([firstExit, secondExit]), [2, 2]);
  assert.equal(stderr.filter(line => line === "cairn review-panel: No review slot came free in 60 minutes; no seat was started\n").length, 2, stderr.join(""));
});

void test("a refused seat launch is named on its seat and as the stop of the others", posix, async context => {
  const asked = Promise.withResolvers<void>();
  const data = [glmReviewModelId, "qwen3.8-2.4t-a95b"].map(id => ({ id, object: "model" }));
  const round = await gatewayRound(context, { status: 200, body: { object: "list", data } }, "qwen3.8,glm-5.3,kimi-k3.1-pro", undefined, {
    heldModel: () => asked.resolve(),
    seatLaunch: launch => (...parameters) => parameters[4] !== "glm-gw" ? launch(...parameters)
      : asked.promise.then(() => { throw new Error("Review ownership unknown"); }),
  });
  const stop = "Launch refused for seat glm-gw: Review ownership unknown";
  assertStopped(round, stop, { "qwen3.8-gw": `Round stopped: ${stop}`, "glm-gw": stop,
    "kimi-k3.1-pro-gw": "Gateway model list has no model kimi-k3.1-pro" });
});

/** Refuses every seat's start, as admission does once no slot is free. */
function refusingSeatStarts(admission: ReviewAdmission): void {
  const launch = admission.launch.bind(admission);
  admission.launch = (id, signal, action, role, seat) => role === "preparation"
    ? launch(id, signal, action, role, seat) : Promise.reject(new Error("Review start refused: no slot is free"));
}

function panelRows(directory: string): unknown[] {
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT phase FROM panels").all().map(row => row.phase); }
  finally { database.close(); }
}

void test("a gateway seat refused before anything started releases its panel row", posix, async context => {
  let directory = "";
  const round = await gatewayRound(context, emptyList, "qwen3.8", undefined, { opened: (admission, opened) => {
    directory = opened;
    refusingSeatStarts(admission);
    return Promise.resolve();
  } });
  assert.match(round.stopReason ?? "", /^Launch refused for seat qwen3\.8-gw: Review start refused/u);
  assert.deepEqual(panelRows(directory), []);
});

void test("a CLI seat refused before anything started releases its panel row", posix, async context => {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "repo");
  const bin = join(scratch, "bin");
  emptyCommitCheckout(repo);
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), poolClaude, { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const output: string[] = [];
  await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", "refused-cli", "--repo", repo, "--base-remote", "fixture",
    "--include", "sonnet"], line => output.push(line), { openAdmission: async () => {
    const admission = await ReviewAdmission.open(directory, fixtureHost());
    refusingSeatStarts(admission);
    return admission;
  } });
  assert.match((JSON.parse(output[0]!) as PanelEnvelope).stopReason ?? "", /^Launch refused for seat sonnet: Review start refused/u);
  assert.deepEqual(panelRows(directory), []);
});

void test("a seat process that fails unverified is named as the stop and keeps its own reason", posix, async context => {
  const asked = Promise.withResolvers<void>();
  let roundSignal: AbortSignal | undefined;
  let stoppedAtExit: boolean | undefined;
  watchListProcess(context, child => {
    void asked.promise.then(() => {
      child.emit("error", new Error("fixture"));
      context.mock.timers.tick(3000);
      stoppedAtExit = roundSignal?.aborted;
      context.mock.timers.reset();
    });
  }, "/chat/completions");
  const round = await gatewayRound(context, emptyList, "qwen3.8", undefined, {
    heldModel: () => asked.resolve(),
    seatLaunch: launch => (id, signal, action, role, seat) => launch(id, signal, record => {
      roundSignal = signal;
      context.mock.timers.enable({ apis: ["setTimeout"] });
      return action(record);
    }, role, seat),
  });
  const stop = "Seat exit unverified for seat qwen3.8-gw";
  assertStopped(round, stop, { "qwen3.8-gw": "Seat exit unverified" });
  // Admission checks the round's signal, so no request starts once it is aborted.
  assert.equal(stoppedAtExit, true);
});

void test("a seat whose request fails ends alone and the other seat still reviews", posix, async context => {
  const round = await gatewayRound(context, emptyList, undefined, undefined, {
    heldModel: (response, model) => {
      if (model === glmReviewModelId) return void response.writeHead(403).end();
      response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model));
    },
  });
  assert.deepEqual(Object.fromEntries(round.seats), { "qwen3.8-gw": ["reviewed", ""], "glm-gw": ["unavailable", "Seat route unavailable"] });
  assert.deepEqual([round.exitCode, round.stopReason, round.stopped], [0, undefined, []]);
});

void test("a seat launch that cannot be recorded stops the round", posix, async context => {
  const round = await gatewayRound(context, emptyList, "qwen3.8", undefined, {
    seatLaunch: launch => (id, signal, action, role, seat) => launch(id, signal,
      () => action(() => { throw new Error("Review ownership unknown"); }), role, seat),
  });
  const stop = "Launch refused for seat qwen3.8-gw: Review ownership unknown";
  assertStopped(round, stop, { "qwen3.8-gw": stop });
});

void test("a launch refused by a round past its end stops the round with that reason", posix, async context => {
  const round = await gatewayRound(context, emptyList, "qwen3.8", undefined, {
    seatLaunch: launch => (id, signal, action, role, seat) => launch(id, signal,
      () => action(() => { throw new Error("Review ran past its end time"); }), role, seat),
  });
  const stop = "Launch refused for seat qwen3.8-gw: Review ran past its end time";
  assertStopped(round, stop, { "qwen3.8-gw": stop });
});

void test("a seat that stalls for the idle limit is retried and the round goes on", posix, async context => {
  let launches = 0;
  let asked = 0;
  const round = await gatewayRound(context, emptyList, "qwen3.8", undefined, {
    heldModel: (response, model) => {
      if (asked++ > 0) return void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model));
      context.mock.timers.tick(5 * 60 * 1000);
      context.mock.timers.reset();
    },
    seatLaunch: launch => (id, signal, action, role, seat) => launch(id, signal, record => {
      if (launches++ === 0) context.mock.timers.enable({ apis: ["setTimeout"] });
      return action(record);
    }, role, seat),
  });
  assert.deepEqual(Object.fromEntries(round.seats), { "qwen3.8-gw": ["reviewed", ""] });
  assert.deepEqual([launches, round.exitCode, round.stopped], [2, 0, []]);
});

void test("a Muse seat that another seat's stop ended names the stop", () => {
  const signal = AbortSignal.abort(roundStop("Launch refused", { seat: "glm-gw", refused: true }));
  for (const probe of ["version", "config"]) {
    const outcome = { status: "unavailable", reason: `Muse ${probe} probe could not be admitted`, providerFinishReason: null } as const;
    assert.equal(stoppedSeatOutcome(outcome, signal, "musewonder-1.0").status, "unavailable");
    assert.deepEqual(stoppedSeatOutcome(outcome, signal, "musewonder-1.0"), { ...outcome, reason: "Round stopped: Launch refused for seat glm-gw" });
  }
});

void test("a stop reason repeats Cairn's own error text and no other", () => {
  const reason = (message: string) => roundStopReason(AbortSignal.abort(roundStop("Launch refused", { error: new Error(message) })));
  assert.deepEqual([reason("Review launch lock unavailable"), reason("ENOENT: /srv/fixture/authorization.header")],
    ["Launch refused: Review launch lock unavailable", "Launch refused"]);
  const kind = (error?: Error) => roundStop("Launch refused", { error }).name;
  const named = Object.assign(new Error("fixture"), { name: "AbortError" });
  assert.deepEqual([kind(), kind(new DOMException("fixture", "TimeoutError")), kind(new Error("fixture")), kind(named)],
    ["AbortError", "TimeoutError", "Error", "Error"]);
});

void test("a stop reason retains only known listener failure reasons", () => {
  const prefix = "Seat route listener could not be confirmed";
  assert.equal(roundStop("Launch refused", { error: new Error(prefix) }).message, "Launch refused");
  for (const detail of ["owner reading unavailable", "owner reading failed", "wrong owner", "owner not visible before deadline",
    "ambiguous socket rows", "malformed socket row", "socket holder unreadable", "account unavailable",
    "invalid owner deadline", "invalid connection"]) {
    const message = `${prefix}: ${detail}`;
    assert.equal(roundStop("Launch refused", { error: new Error(message) }).message, `Launch refused: ${message}`);
  }
  assert.equal(roundStop("Launch refused", { error: new Error(`${prefix}: /private/socket`) }).message, "Launch refused");
});

async function assertSeatsStart(context: TestContext, listing: { status: number; body: unknown }) {
  const round = await gatewayRound(context, listing);
  assert.deepEqual(round.seats.get("qwen3.8-gw"), refused("qwen3.8-2.4t-a95b"));
  assert.deepEqual(round.seats.get("glm-gw"), refused(glmReviewModelId));
  assert.deepEqual(round.requests.sort(), [glmReviewModelId, "list", "qwen3.8-2.4t-a95b"].sort());
  assert.match(round.stderr, /^Yo adapter model list could not be read; gateway seats start unchecked$/mu);
}

void test("a refused model list lets the gateway seats start", posix, async context => {
  await assertSeatsStart(context, { status: 503, body: { error: "models-unavailable" } });
});

void test("an unparsable model list lets the gateway seats start", posix, async context => {
  await assertSeatsStart(context, { status: 200, body: { object: "list", data: [{}] } });
});

void test("an empty model list lets the gateway seats start", posix, async context => {
  await assertSeatsStart(context, { status: 200, body: { object: "list", data: [] } });
});

void test("a seat outside the gateway starts while the model list is unanswered", posix, async context => {
  let startedWhileHeld = false;
  await gatewayRound(context, { status: 200, body: { object: "list", data: [] }, held(response, sidecars) {
    const seat = join(sidecars, "sonnet.json");
    const release = () => {
      if (!existsSync(seat)) return;
      watcher.close();
      startedWhileHeld = !response.destroyed;
      response.emit("release");
    };
    const watcher = watch(sidecars, release);
    context.after(() => watcher.close());
    release();
  } }, "qwen3.8,sonnet");
  assert.equal(startedWhileHeld, true);
});

void test("a review names whether the checkout or base could not be read", posix, async context => {
  const fixture = await storedRunFixture(context);
  const base = await fixture.run("unreadable-base", "--base-remote", "missing");
  assert.equal(base.exitCode, 2);
  const baseOutcome = (JSON.parse(base.output[0]!) as PanelEnvelope).seats[0]?.outcome;
  assert.equal(baseOutcome?.status, "config_error");

  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: process.env.HOME! }, repositoryRoot: fixture.repo, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: join(process.env.XDG_CONFIG_HOME!, "fixture-key"),
    gemini: { port: 9 } };
  writeFileSync(config.connector!.modelGateway.clientKeyPath, "fixture-gateway-key", { mode: 0o600 });
  const configPath = join(process.env.XDG_CONFIG_HOME!, "cairn", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(fixture.repo, ".git", "index"), "not an index");
  const checkout = await fixture.run("unreadable-checkout", "--include", "codex-gpt-6.2-sol,neon-agy");
  assert.equal(checkout.exitCode, 2);
  const [codex, agy] = (JSON.parse(checkout.output[0]!) as PanelEnvelope).seats;
  const checkoutOutcome = codex?.outcome;
  assert.equal(checkoutOutcome?.status, "config_error");
  assert.ok(agy);
  assert.deepEqual([agy.outcome.status, "reason" in agy.outcome ? agy.outcome.reason : "", agy.notSetUp, agy.voteWeight],
    ["config_error", "Review checkout could not be read", undefined, undefined]);
  assert.deepEqual([baseOutcome.reason, checkoutOutcome.reason], ["Review base could not be read", "Review checkout could not be read"]);
});

void test("a checkout made with CRLF line endings is clean until its content changes", async context => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-crlf-")));
  const names = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
  const prior = names.map(name => [name, process.env[name]] as const);
  for (const name of names) process.env[name] = scratch;
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(scratch, { recursive: true, force: true });
  });
  await configuredFixtureGateway(context);
  const source = join(scratch, "source");
  mkdirSync(source);
  gitIn(source, ["init", "-q"]);
  writeFileSync(join(source, "notes.txt"), "first\nsecond\n");
  gitIn(source, ["add", "notes.txt"]);
  gitIn(source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change"]);
  writeFileSync(join(scratch, ".gitconfig"), "[core]\n\tautocrlf = true\n");
  const repo = join(scratch, "checkout");
  gitIn(scratch, ["-c", "core.autocrlf=true", "clone", "-q", source, repo]);
  const file = join(repo, "notes.txt");
  assert.equal(readFileSync(file, "utf8"), "first\r\nsecond\r\n");
  // A file time unlike the index's makes Git compare the content.
  const touch = () => utimesSync(file, new Date(0), new Date(0));
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const directory = await admissionFixture(context);
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const review = async (id: string) => {
    messages.length = 0;
    const output: string[] = [];
    await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "origin",
      "--target-branch", gitIn(repo, ["branch", "--show-current"]).trim(), "--expected-head", head, "--include", "qwen3.8"],
    line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
    return output[0] === undefined ? messages.join("") : (JSON.parse(output[0]) as PanelEnvelope).headSha;
  };
  const refused = "cairn review-panel: Expected a clean review checkout\n";
  touch();
  assert.equal(await review("crlf-clean"), head);
  writeFileSync(file, "first\r\nchanged\r\n");
  touch();
  assert.equal(await review("crlf-changed"), refused);
  writeFileSync(file, "first\r\nsecond\r\n");
  writeFileSync(join(repo, "extra.txt"), "untracked\r\n");
  assert.equal(await review("crlf-untracked"), refused);
});

void test("a default panel has the Neon seat with a vote, and --exclude takes it out", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "default-seats"];
  const full = parseReviewPanelOptions(args);
  const without = parseReviewPanelOptions([...args, "--exclude", "neon-agy"]);
  if (full === "help" || without === "help") assert.fail("Expected review options");
  assert.deepEqual(full.seats.filter(seat => seat.id === "neon-agy").map(seat => [seat.voteWeight, seat.pool]), [[undefined, null]]);
  assert.equal(without.seats.some(seat => seat.id === "neon-agy"), false);
});

void test("a transport's words reach the seat's reason and the round's", () => {
  const panel = new AbortController();
  let drains = 0;
  const exit = seatExit("glm-gw", panel, () => { drains += 1; });
  exit.stop("outcome deadline");
  exit.stop();
  assert.deepEqual([drains, roundStopReason(panel.signal), exit.stopped({ status: "harness_error", reason: exit.reason() }, panel.signal)],
    [2, "Seat exit unverified: outcome deadline for seat glm-gw",
      { status: "harness_error", reason: "Seat exit unverified: outcome deadline" }]);
});

void test("a record failure through the seat gate keeps its words after the refusal", async () => {
  const panel = new AbortController();
  const failure = new Error("database is locked");
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch: (_request, _signal, start) => Promise.resolve().then(() => Promise.resolve(start(() => { throw failure; }))),
  };
  const gate = panelSeatGate(admission, "fixture", panel.signal, panel, "gemini-4-neon", () => {});
  await assert.rejects(gate(record => record(42)), error => error === failure);
  const round = roundExitWords();
  const exit = seatExit("gemini-4-neon", panel, words => round.note(words));
  exit.stop("outcome record failed");
  exit.stop("outcome no receipt");
  assert.equal(round.reason(panel.signal), "Launch refused for seat gemini-4-neon: outcome record failed");
  assert.deepEqual(exit.stopped({ status: "harness_error", reason: exit.reason() }, panel.signal),
    { status: "harness_error", reason: "Launch refused for seat gemini-4-neon: outcome record failed" });
});

// A checkout of a GitHub repository with one committed change, and stand-ins whose seats answer or are unavailable.
void test("a pull request panel stores each answer for the exact commit without a call from an agent", posix, async context => {
  const fixture = await storedRunFixture(context);
  assert.equal((await fixture.run("stored-run-1", "--leave-out", "generated.txt", "--include", "neon-agy")).exitCode, 0);
  const [{ arguments: write }] = fixture.sent as [typeof fixture.sent[number]];
  assert.deepEqual([write.repository, write.commit, write.targetBranch, write.targetCommit, write.mergeBase],
    ["owner/repo", fixture.head, "main", fixture.base, fixture.base]);
  assert.equal(write.tree, gitIn(fixture.repo, ["rev-parse", `${fixture.head}^{tree}`]).trim());
  assert.deepEqual([write.changedFiles, write.filesNotInPatch], [["generated.txt", "kept.txt"], ["generated.txt"]]);
  assert.deepEqual([write.complete, write.stopCode, write.cleanBefore, write.cleanAfter], [true, null, true, true]);
  assert.equal(write.brief.text, "Check the committed change.");
  // The Gemini reviewer is not set up here, so it is stored without a vote.
  assert.deepEqual(write.seats.map(seat => [seat.seatId, seat.status, seat.text.endsWith("VERDICT: SHIP"), seat.cannotRunHere, seat.votes]).sort(),
    [["codex-gpt-6.2-sol", "reviewed", true, false, true], ["neon-agy", "unavailable", false, true, false]]);
  assert.deepEqual(write.seats.map(seat => [seat.seatId, seat.askedEffort]).sort(),
    [["codex-gpt-6.2-sol", "xhigh"], ["neon-agy", "medium"]]);
  const defaultEffort = await fixture.run("provider-default-effort", "--include", "qwen3.8");
  assert.equal(defaultEffort.exitCode, 0, fixture.errors.join(""));
  const defaultRun = fixture.sent.find(({ arguments: run }) => run.runId === "provider-default-effort");
  assert.ok(defaultRun, fixture.errors.join(""));
  const qwen = defaultRun.arguments.seats.find(seat => seat.seatId === "qwen3.8-gw");
  assert.ok(qwen);
  assert.equal(qwen.askedEffort, "default");
  assert.deepEqual(write.setUp!.map(entry => entry.seatId),
    reviewPanelRoster.filter(seat => !optInReviewSeatIds.has(seat.id) && !pausedSeatIds.includes(seat.id)).map(seat => seat.id));
  assert.equal(write.enabledOnly, true);
  assert.deepEqual(write.fastSeatIds, ["codex-gpt-6.2-sol", "sonnet", "conventions"]);
  assert.equal(write.modelSettings?.source, "default");
  assert.equal(write.modelSettings.revision, REVIEW_MODEL_SETTINGS_UNSET);
  assert.deepEqual(write.setUp!.filter(entry => ["codex-gpt-6.2-sol", "neon-agy"].includes(entry.seatId)).map(entry => entry.state), ["set-up", "not-set-up"]);
  assert.deepEqual(fixture.unsent(), []);
  // With Claude gone, Codex is alone here, so Terra joins the default choice and its stored seat has a vote.
  rmSync(join(process.env.HOME!, ".claude"), { recursive: true });
  const output: string[] = [];
  await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "one-company-run", "--repo", fixture.repo, "--base-remote", "fixture"],
    line => output.push(line), fixture.execution);
  assert.deepEqual(fixture.sent.at(-1)!.arguments.seats.filter(seat => seat.seatId.startsWith("codex-")).map(seat => [seat.seatId, seat.status, seat.votes]).sort(),
    [["codex-gpt-6.1-terra", "reviewed", true], ["codex-gpt-6.2-sol", "reviewed", true]]);
});

void test("a review without a brief gets the standard one, and an empty brief is refused instead", posix, async context => {
  const fixture = await storedRunFixture(context);
  const start = (id: string, ...brief: string[]) => runReviewPanelCommand([...brief, "--request-id", id, "--repo", fixture.repo, "--base-remote", "fixture",
    "--include", "codex-gpt-6.2-sol"], () => {}, fixture.execution);
  assert.equal(await start("standard-run"), 0);
  const { brief, seats } = fixture.sent[0]!.arguments;
  assert.equal(brief.text, STANDARD_REVIEW_BRIEF);
  assert.ok(seats[0]!.text.includes(STANDARD_REVIEW_BRIEF.trim()), "the reviewer read it");
  assert.match(seats[0]!.text, /Commit messages between base and head.*\nchange\n/u);
  assert.equal(await start("own-brief-run", "--prompt-file", fixture.prompt), 0);
  assert.doesNotMatch(fixture.sent[1]!.arguments.seats[0]!.text, /Commit messages between/u);
  const manifest = readReviewRunManifest(join(resolveReviewRunsRoot(), "standard-run"));
  assert.ok(manifest.kind === "ok" && !("promptFile" in manifest.manifest));
  writeFileSync(fixture.prompt, " \n");
  assert.equal(await start("empty-file", "--prompt-file", fixture.prompt), 2);
  assert.equal(await start("empty-name", "--prompt-file", ""), 2);
  assert.match(fixture.errors.join(""), /Review prompt is empty or too large\n[^]*--prompt-file is empty\n/u);
  assert.equal(fixture.sent.length, 2);
});

void test("calibrate and ship refuse to start without a brief of the caller's own", async context => {
  const args = ["--request-id", "no-brief-run", "--include", "codex-gpt-6.2-sol"];
  assert.throws(() => calibrationPanelIdentity(args), /--prompt-file is required/u);
  let opened = 0;
  const printed: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { printed.push(line); return true; });
  const exitCode = await runShipReviewCommand(["run", ...args, "--expected-head", "a".repeat(40)], line => printed.push(line),
    { openAdmission: () => { opened += 1; return Promise.reject(new Error("opened")); } });
  assert.notEqual(exitCode, 0);
  assert.match(printed.join(""), /--prompt-file is required/u);
  assert.equal(opened, 0);
});

void test("a round nobody works on starts no seat, and its request ID starts after an agent is named and keeps that first answer", posix, async context => {
  const fixture = await storedRunFixture(context);
  const answer = (state: "nobody" | "worker", agent?: string) => () => Promise.resolve({ kind: "answer" as const, repository: "owner/repo", number: 5,
    state, agents: agent === undefined ? [] : [{ name: agent, node: "m1" }],
    authorship: agent === "builder" ? { kind: "complete" as const, companies: ["openai", "xai"] as ("openai" | "xai")[] }
      : { kind: "not-known" as const, reason: "No author companies were recorded" } });
  const printed: string[] = [];
  const ship = (askWhoWorks: ReturnType<typeof answer>) => runShipReviewCommand(["run", "--expected-head", fixture.head, "--request-id", "who-works-1",
    "--prompt-file", fixture.prompt, "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"],
  line => printed.push(line), { ...fixture.execution, askWhoWorks });
  assert.equal(await ship(answer("nobody")), 2);
  assert.match(fixture.errors.join(""), /Review panel: no seat started\. Nobody works on owner\/repo#5\.\nName an agent: cairn lane pull-request 5 /u);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "who-works-1")), false);
  assert.match((JSON.parse(printed[0]!) as { reason: string }).reason, /^Review panel: no seat started\. Nobody works on owner\/repo#5\./u);
  printed.length = 0;
  assert.equal(await ship(answer("worker", "builder")), 0);
  assert.equal(fixture.sent[0]?.arguments.pullRequestAgent?.agent, "builder");
  assert.deepEqual(fixture.sent[0]?.arguments.pullRequestAgent?.authorship, { kind: "complete", companies: ["openai", "xai"] });
  const replay = async () => {
    const output: string[] = [];
    await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "who-works-1", "--repo", fixture.repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol", "--expected-head", fixture.head], line => output.push(line), { ...fixture.execution, askWhoWorks: answer("worker", "successor") });
    return (JSON.parse(output[0]!) as PanelEnvelope).pullRequestAgent;
  };
  assert.partialDeepStrictEqual(await replay(), { agent: "builder", authorship: { kind: "complete", companies: ["openai", "xai"] } });
});

void test("a caller stopped while asking keeps no answer, and the same request ID asks again", posix, async context => {
  const fixture = await storedRunFixture(context);
  const stopped = new AbortController();
  let asks = 0;
  const run = (signal?: AbortSignal) => runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "who-stopped", "--repo", fixture.repo,
    "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"], () => {}, { ...fixture.execution, ...signal && { signal }, askWhoWorks: () => {
    asks += 1;
    if (signal === undefined) return Promise.resolve(repoAnswer("worker"));
    stopped.abort();
    return Promise.reject(new Error("aborted"));
  } });
  assert.equal(await run(stopped.signal), 2);
  assert.equal(await run(), 0);
  assert.equal(asks, 2);
});

void test("a cancelled start cannot leave its worker answer on a later head", posix, async context => {
  const fixture = await storedRunFixture(context);
  const args = ["--request-id", "worker-head", "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"];
  let asks = 0;
  const execution = { ...fixture.execution, askWhoWorks: () => {
    asks += 1;
    return Promise.resolve({ ...repoAnswer("worker"), agents: [{ name: asks === 1 ? "old-builder" : "new-builder", node: "fixture" }] });
  } };
  const openAdmission = async () => {
    const admission = await fixture.execution.openAdmission();
    admission.admit = () => { throw new Error("cancelled before admission"); };
    return admission;
  };
  assert.equal(await runReviewPanelCommand(args, () => assert.fail("Review started"), { ...execution, openAdmission }), 2);
  writeFileSync(join(fixture.repo, "later.txt"), "new head");
  fixture.commit();
  assert.equal(await runReviewPanelCommand(args, () => {}, execution), 0);
  assert.equal(asks, 2);
  assert.equal(fixture.sent[0]?.arguments.pullRequestAgent?.agent, "new-builder");
});

void test("a nobody answer yields to the answer another caller of the same request ID has kept", posix, async context => {
  const fixture = await storedRunFixture(context);
  const run = (askWhoWorks: () => Promise<ReturnType<typeof repoAnswer>>) => runReviewPanelCommand(["--prompt-file", fixture.prompt,
    "--request-id", "who-twice", "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"], () => {},
  { ...fixture.execution, askWhoWorks });
  const late = await run(async () => {
    assert.equal(await run(() => Promise.resolve(repoAnswer("worker"))), 0);
    return repoAnswer("nobody");
  });
  assert.equal(late, 0);
});

void test("a slow ask shows its step and seconds, and a kept unknown answer says its reason when the round starts", posix, async context => {
  const fixture = await storedRunFixture(context);
  context.mock.timers.enable({ apis: ["setInterval"] });
  const stopAfterKeeping = async () => {
    const admission = await fixture.execution.openAdmission();
    admission.admit = () => { throw new Error("stopped before the round"); };
    return admission;
  };
  const run = (openAdmission: typeof stopAfterKeeping) => runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "who-slow",
    "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"], () => {}, { ...fixture.execution, openAdmission, askWhoWorks: () => {
    context.mock.timers.tick(2_000);
    return Promise.resolve(repoAnswer("not-known", "m5 is not connected"));
  } });
  assert.equal(await run(stopAfterKeeping), 2);
  assert.match(fixture.errors.join(""), /asking who works on the pull request, 2s elapsed/u);
  fixture.errors.length = 0;
  assert.equal(await run(fixture.execution.openAdmission), 0);
  assert.match(fixture.errors.join(""), /who works on the pull request is not known: m5 is not connected/u);
});

void test("a damaged kept answer ends the run without leaving its place taken", posix, async context => {
  const fixture = await storedRunFixture(context);
  let admitted: ReviewAdmission | undefined;
  let finished = 0;
  const openAdmission = async () => {
    admitted = await fixture.execution.openAdmission();
    const keep = admitted.keepNote.bind(admitted);
    admitted.keepNote = (id, fingerprint) => keep(id, fingerprint, "damaged");
    const finish = admitted.finish.bind(admitted);
    admitted.finish = (...args) => { finished += 1; return finish(...args); };
    return admitted;
  };
  assert.equal(await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "who-damaged", "--repo", fixture.repo, "--base-remote", "fixture",
    "--include", "codex-gpt-6.2-sol"], () => {}, { ...fixture.execution, openAdmission, askWhoWorks: () => Promise.resolve(repoAnswer("worker")) }), 2);
  assert.equal(finished, 1);
});

/** An empty home and the settings that point at it, so that nothing this machine has set up is seen. */
function emptyMachine(context: TestContext, scratch: string) {
  const names = ["HOME", "CODEX_HOME", "XDG_DATA_HOME", "MUSE_AUTH_PATH", "CLAUDE_CONFIG_DIR", "YO_PROXY_URL", "YO_PROXY_SECRET",
    "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE", "CAIRN_REVIEW_GOOGLE_BASE_URL", "CAIRN_REVIEW_GOOGLE_HEADER_FILE"];
  const prior = names.map(name => [name, process.env[name]] as const);
  context.after(() => { for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const name of names) delete process.env[name];
  process.env.HOME = join(scratch, "home");
  mkdirSync(process.env.HOME, { recursive: true });
}

void test("a reviewer never set up here is named and raises no bar, and with none at all the round fails", posix, async context => {
  const { scratch, prompt } = requestSandbox(context);
  emptyMachine(context, scratch);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "repo");
  const bin = join(scratch, "bin");
  emptyCommitCheckout(repo);
  mkdirSync(bin);
  // The stand-in's Opus answers as an approach check does; here it reviews like the others.
  writeFileSync(join(bin, "claude"), poolClaude.replace('model.includes("opus") ? "APPROVE" : ', "").replace("at run time.", "at run time.\\nVERDICT: SHIP"), { mode: 0o700 });
  mkdirSync(join(process.env.HOME!, ".claude", "projects"), { recursive: true });
  process.env.PATH = [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  const round = async (id: string, base = "fixture") => {
    const output: string[] = [];
    await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", base],
      line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) });
    const envelope = JSON.parse(output[0]!) as PanelEnvelope;
    const absent = envelope.seats.filter(seat => seat.notSetUp);
    assert.ok(absent.every(seat => seat.voteWeight === 0 && seat.outcome.status === "unavailable"));
    return { status: envelope.panelStatus, verdicts: envelope.verdictSeatCount,
      counted: envelope.seats.filter(seat => !seat.notSetUp).map(seat => seat.id), absent: absent.length, seats: envelope.seats.length };
  };
  const claude = await round("only-claude");
  assert.deepEqual([claude.status, claude.verdicts, claude.counted], ["passed", 3, ["sonnet", "conventions", "opus"]]);
  assert.equal(claude.absent, claude.seats - 3);
  // Codex is set up between the two calls, so the second choice would leave Opus out.
  mkdirSync(join(process.env.HOME!, ".codex"));
  writeFileSync(join(process.env.HOME!, ".codex", "auth.json"), "{}");
  assert.deepEqual(await round("only-claude"), claude);
  rmSync(join(process.env.HOME!, ".codex"), { recursive: true });
  // A round that cannot verify its base still says why each of these seats was never asked.
  assert.equal((await round("missing-base", "missing")).absent, claude.absent);
  rmSync(join(bin, "claude"));
  rmSync(join(process.env.HOME!, ".claude"), { recursive: true });
  process.env.PATH = [bin, "/usr/bin", "/bin"].join(delimiter);
  const refusal: string[] = [];
  assert.equal(await runReviewPanelCommand(["--request-id", "no-reviewer", "--repo", repo], () => assert.fail("Unexpected result"),
    { openAdmission: () => assert.fail("Unavailable panel entered admission"), onRefusal: line => refusal.push(line) }), 2);
  assert.match(refusal.join(""), /No review seat can run/u);
});

void test("a second model joins only where its company is the one set up", posix, context => {
  const { scratch } = requestSandbox(context);
  emptyMachine(context, scratch);
  const home = process.env.HOME!;
  const claude = { ".claude/projects/one": "" };
  const codex = { ".codex/auth.json": "{}" };
  const gemini = { connector: { modelGateway: { gemini: { port: 1 } } } as NonNullable<CairnConfig["connector"]> };
  const namedCodex = ["--include", "codex-gpt-6.2-sol,codex-gpt-6.1-terra"];
  type Row = { name: string; files?: Record<string, string>; config?: Parameters<typeof joinAloneSeats>[1]; args?: string[]; joined: string[] };
  const rows: Row[] = [
    { name: "only Claude", files: claude, joined: ["opus:1"] },
    { name: "only Claude, Opus excluded", files: claude, args: ["--exclude", "opus"], joined: [] },
    { name: "Claude and Codex", files: { ...claude, ...codex }, joined: [] },
    { name: "Claude and a Codex that cannot be judged", files: { ...claude, ".codex": "" }, joined: [] },
    { name: "Claude, config unreadable", files: claude, config: { unreadable: "fixture" }, joined: [] },
    { name: "Claude and Codex, Opus named", files: { ...claude, ...codex }, args: ["--include", "opus"], joined: ["opus:1"] },
    { name: "only Codex", files: codex, joined: ["codex-gpt-6.1-terra:1"] },
    { name: "only Codex, Terra named", files: codex, args: namedCodex, joined: ["codex-gpt-6.1-terra:1"] },
    { name: "Claude and Codex, Terra named", files: { ...claude, ...codex }, args: namedCodex, joined: ["codex-gpt-6.1-terra:0"] },
    { name: "only Gemini", config: gemini, joined: ["hydrogen-agy:1"] },
    { name: "Gemini and Claude", files: claude, config: gemini, joined: [] },
    { name: "Gemini and Codex", files: codex, config: gemini, joined: [] },
  ];
  for (const row of rows) {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home);
    for (const [file, body] of Object.entries(row.files ?? {})) {
      mkdirSync(dirname(join(home, file)), { recursive: true });
      writeFileSync(join(home, file), body);
    }
    const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "alone-seats", ...row.args ?? []]);
    assert.ok(options !== "help");
    const joined = joinAloneSeats(options, row.config ?? {}).seats.filter(seat => seat.whenAlone);
    assert.deepEqual(joined.map(seat => `${seat.id}:${seat.voteWeight ?? 1}`), row.joined, row.name);
  }
});

void test("joined and reordered quick reviewers keep the calibrated roster key", posix, context => {
  const { scratch } = requestSandbox(context);
  emptyMachine(context, scratch);
  mkdirSync(join(process.env.HOME!, ".codex"));
  writeFileSync(join(process.env.HOME!, ".codex", "auth.json"), "{}");
  const options = parseReviewPanelOptions(["--repo", join(scratch, "absent"), "--request-id", "profile-order"]);
  assert.ok(options !== "help");
  const joined = joinAloneSeats(options, {});
  const terra = joined.seats.find(seat => seat.id === "codex-gpt-6.1-terra");
  assert.ok(terra);
  assert.equal(terra.voteWeight, undefined);
  const routes = { gateway: undefined, direct: undefined };
  const login = { kind: "own" } as const;
  const key = (seats: typeof options.seats) => reviewPanelProfile({ seatIds: seats.map(seat => seat.id) }).key;
  assert.equal(panelProfile(joined, undefined, routes, login).key, key(joined.seats));
  const quick = options.seats.filter(seat => ["codex-gpt-6.2-sol", "conventions", "sonnet"].includes(seat.id)).reverse();
  assert.equal(panelProfile({ ...options, seats: quick }, undefined, routes, login).key, key(quick));
  assert.equal(panelProfile({ ...options, seats: [...quick].reverse() }, undefined, routes, login).key, key(quick));

  const roster = resolveReviewRoster([{ provider: "codex", model: "fixture-codex", effort: "max", on: true }],
    { model: "claude-sonnet-5-7", effort: "high" });
  const supplied = parseReviewPanelOptions(["--repo", options.repo, "--request-id", "supplied-profile"], roster);
  assert.ok(supplied !== "help");
  const expected = reviewPanelProfile({ seatIds: supplied.seats.map(seat => seat.id) }, roster.map(row => row.seat));
  assert.equal(panelProfile(supplied, undefined, routes, login).key, expected.key);
});

void test("with another company set up the request and the profile are named as before", posix, context => {
  const { scratch } = requestSandbox(context);
  emptyMachine(context, scratch);
  mkdirSync(join(process.env.HOME!, ".codex"), { recursive: true });
  writeFileSync(join(process.env.HOME!, ".codex", "auth.json"), "{}");
  mkdirSync(join(process.env.HOME!, ".claude", "projects"), { recursive: true });
  // Both names hash each seat's model; GLM is left out because its model is meant to change.
  const options = parseReviewPanelOptions(["--prompt-file", "/fixture/focus.md", "--request-id", "same-as-before", "--repo", "/fixture", "--exclude", "glm-5.3"]);
  assert.ok(options !== "help");
  const round = joinAloneSeats(options, {});
  assert.equal(requestFingerprint(round, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }),
    "473919d75164620e7bcbb49ddbb70cfa8fe25699efe2ba79384da34477c495ee");
  const excluding = parseReviewPanelOptions(["--prompt-file", "/fixture/focus.md", "--request-id", "same-as-before", "--repo", "/fixture", "--exclude", "glm-5.3,opus"]);
  assert.ok(excluding !== "help");
  assert.notEqual(requestFingerprint(excluding, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }),
    requestFingerprint(options, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }));
  const changedEffort = { ...round, seats: round.seats.map(seat => seat.id === "sonnet" && "effort" in seat ? { ...seat, effort: "low" } : seat) };
  assert.notEqual(requestFingerprint(changedEffort, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }),
    requestFingerprint(round, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }));
  const { key: profileName } = reviewPanelProfile({ seatIds: round.seats.map(seat => seat.id), billing: "work" });
  assert.equal(profileName, "review-panel-v1:81ba978f95b7ece6c4088d9f118c99d758328d708a462225612b97802e33c2d7");
});

function installStandInMuse(bin: string, body: string): void {
  const version = "1.6.0-R2.1";
  writeFileSync(join(bin, "muse"), "", { mode: 0o700 });
  writeFileSync(join(bin, ".muse-version"), `${version}\n`);
  writeFileSync(join(bin, `muse-bin-${version}`), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("Muse Code 1.6.0 (${version})"); process.exit(0); }
const model = args[args.indexOf("--model") + 1];
const effort = args[args.indexOf("--reasoning-effort") + 1];
${body}
`, { mode: 0o700 });
}

void test("two Muse reviewers launch and store their own models and efforts", posix, async context => {
  const fixture = await storedRunFixture(context);
  const bin = process.env.PATH!.split(delimiter)[0]!;
  installStandInMuse(bin, `
const emit = (payload_type, payload) => console.log(JSON.stringify({ payload_type, payload }));
emit("run.model.configured", { model_id: model });
emit("task.lifecycle.side_effect_intent", { event: { operation: "model.meta.response" } });
emit("task.lifecycle.status", { event: { details: { phase: "stream_succeeded", facets: [{ kind: "producer", detail: { kind: "provider", model, stream: { last_wire_event_type: "response.completed" } } }] } } });
emit("run.terminal.completed", { terminal: "completed", reason: null, text: "Checked the committed change thoroughly with " + model + " at effort " + effort + ".\\nVERDICT: SHIP" });
`);
  const museDir = join(process.env.XDG_CONFIG_HOME!, "muse");
  mkdirSync(museDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(museDir, "auth.json"), JSON.stringify({ providers: { meta: { mechanism: "oauth", storage: "file" } } }), { mode: 0o600 });
  const output: string[] = [];
  const exitCode = await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "two-muse-efforts",
    "--repo", fixture.repo, "--base-remote", "fixture", "--include", "musewonder-1.0,muse-ember-1.1"],
    line => output.push(line), fixture.execution);
  assert.equal(exitCode, 0, fixture.errors.join("") + output.join(""));
  const envelope = JSON.parse(output[0]!) as PanelEnvelope;
  assert.equal(envelope.panelStatus, "passed");
  const byId = new Map(fixture.sent[0]!.arguments.seats.map(seat => [seat.seatId, seat]));
  assert.deepEqual(
    [byId.get("musewonder-1.0")?.askedModel, byId.get("musewonder-1.0")?.askedEffort, byId.get("musewonder-1.0")?.observedModel],
    ["muse-wonder-1.0", "high", "muse-wonder-1.0"],
  );
  assert.deepEqual(
    [byId.get("muse-ember-1.1")?.askedModel, byId.get("muse-ember-1.1")?.askedEffort, byId.get("muse-ember-1.1")?.observedModel],
    ["muse-ember-1.1", "max", "muse-ember-1.1"],
  );
  assert.match(byId.get("musewonder-1.0")!.text, /with muse-wonder-1\.0 at effort high\./u);
  assert.match(byId.get("muse-ember-1.1")!.text, /with muse-ember-1\.1 at effort max\./u);
});

void test("Muse Ember is not set up when absent or signed out, while a used-up limit still votes", posix, async context => {
  const fixture = await storedRunFixture(context);
  const emberSeat = reviewPanelRoster.find(seat => seat.id === "muse-ember-1.1")!;
  assert.ok(seatNotSetUp(emberSeat, { kind: "own" }) !== undefined);
  const absentRun = await fixture.run("muse-absent", "--include", "muse-ember-1.1");
  assert.equal(absentRun.exitCode, 0, fixture.errors.join(""));
  const absentEnvelope = JSON.parse(absentRun.output[0]!) as PanelEnvelope;
  const absentEmber = absentEnvelope.seats.find(seat => seat.id === "muse-ember-1.1")!;
  assert.deepEqual([absentEnvelope.panelStatus, absentEnvelope.verdictSeatCount, absentEmber.notSetUp, absentEmber.voteWeight],
    ["passed", 1, true, 0]);

  const bin = process.env.PATH!.split(delimiter)[0]!;
  const museDir = join(process.env.XDG_CONFIG_HOME!, "muse");
  mkdirSync(museDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(museDir, "auth.json"), JSON.stringify({ providers: { meta: { mechanism: "oauth", storage: "file" } } }), { mode: 0o600 });
  installStandInMuse(bin, `console.error("missing meta credentials: run muse login"); process.exit(1);`);
  for (const seatId of ["muse-ember-1.1", "musewonder-1.0"] as const) {
    const signedOut = await fixture.run(`muse-out-${seatId}`, "--include", seatId);
    assert.equal(signedOut.exitCode, 0, fixture.errors.join(""));
    const envelope = JSON.parse(signedOut.output[0]!) as PanelEnvelope;
    const seat = envelope.seats.find(entry => entry.id === seatId)!;
    assert.deepEqual([envelope.panelStatus, envelope.verdictSeatCount, seat.notSetUp, seat.voteWeight, seat.outcome.status],
      ["passed", 1, true, 0, "signed_out"], seatId);
    const stored = fixture.sent.find(({ arguments: run }) => run.runId === `muse-out-${seatId}`)!.arguments;
    const storedSeat = stored.seats.find(entry => entry.seatId === seatId)!;
    assert.deepEqual([storedSeat.cannotRunHere, storedSeat.votes, storedSeat.status], [true, false, "signed_out"], seatId);
    assert.deepEqual(stored.setUp!.filter(entry => entry.seatId === "musewonder-1.0" || entry.seatId === "muse-ember-1.1"),
      [], seatId);
  }

  installStandInMuse(bin, `console.error("usage limit reached"); process.exit(1);`);
  const quota = await fixture.run("muse-quota-ember", "--include", "muse-ember-1.1");
  assert.equal(quota.exitCode, 0, fixture.errors.join(""));
  const quotaEnvelope = JSON.parse(quota.output[0]!) as PanelEnvelope;
  const quotaSeat = quotaEnvelope.seats.find(entry => entry.id === "muse-ember-1.1")!;
  assert.deepEqual([quotaEnvelope.panelStatus, quotaEnvelope.verdictSeatCount, quotaSeat.notSetUp, quotaSeat.voteWeight, quotaSeat.outcome.status],
    ["failed", 1, undefined, undefined, "quota_exhausted"]);
  const storedQuota = fixture.sent.find(({ arguments: run }) => run.runId === "muse-quota-ember")!.arguments;
  const storedQuotaSeat = storedQuota.seats.find(entry => entry.seatId === "muse-ember-1.1")!;
  assert.deepEqual([storedQuotaSeat.cannotRunHere, storedQuotaSeat.votes, storedQuotaSeat.status], [false, true, "quota_exhausted"]);
});

void test("unselected opt-in Muse seats do not block alone-company joining or enter default setUp, and signed_out affects only that vote", posix, async context => {
  const fixture = await storedRunFixture(context);
  const home = process.env.HOME!;
  const museDir = join(process.env.XDG_CONFIG_HOME!, "muse");
  mkdirSync(museDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(museDir, "auth.json"), JSON.stringify({ providers: { meta: { mechanism: "oauth", storage: "file" } } }), { mode: 0o600 });

  const savedCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    for (const [name, files, args, expected] of [
      ["Codex with Muse config present", { ".codex/auth.json": "{}" }, [], ["codex-gpt-6.1-terra:1"]],
      ["Claude with Muse config present", { ".claude/projects/one": "" }, [], ["opus:1"]],
      ["Codex with Muse explicitly included", { ".codex/auth.json": "{}" },
        ["--include", "codex-gpt-6.2-sol,codex-gpt-6.1-terra,muse-ember-1.1"], ["codex-gpt-6.1-terra:0"]],
    ] as const) {
      rmSync(join(home, ".codex"), { recursive: true, force: true });
      rmSync(join(home, ".claude"), { recursive: true, force: true });
      for (const [file, body] of Object.entries(files)) {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), body);
      }
      const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "opt-in-alone", ...args]);
      assert.ok(options !== "help");
      const joined = joinAloneSeats(options, {}).seats.filter(seat => seat.whenAlone);
      assert.deepEqual(joined.map(seat => `${seat.id}:${seat.voteWeight ?? 1}`), expected, name);
    }
  } finally {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
  }

  // Default run with Muse config present must not include unselected opt-in seats in stored setUp.
  rmSync(join(home, ".claude"), { recursive: true, force: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), "{}");
  const defaultRun = await fixture.run("default-omits-opt-in");
  assert.equal(defaultRun.exitCode, 0, fixture.errors.join(""));
  const defaultStored = fixture.sent.find(({ arguments: run }) => run.runId === "default-omits-opt-in")!.arguments;
  assert.deepEqual(defaultStored.setUp!.filter(entry => ["musewonder-1.0", "muse-ember-1.1", "ember1-gw", "minimax-m3.1-flash-gw"].includes(entry.seatId)), []);

  // Only the seat that returned signed_out loses its vote.
  const bin = process.env.PATH!.split(delimiter)[0]!;
  installStandInMuse(bin, `
if (model === "muse-wonder-1.0") { console.error("missing meta credentials: run muse login"); process.exit(1); }
const emit = (payload_type, payload) => console.log(JSON.stringify({ payload_type, payload }));
emit("run.model.configured", { model_id: model });
emit("task.lifecycle.side_effect_intent", { event: { operation: "model.meta.response" } });
emit("task.lifecycle.status", { event: { details: { phase: "stream_succeeded", facets: [{ kind: "producer", detail: { kind: "provider", model, stream: { last_wire_event_type: "response.completed" } } }] } } });
emit("run.terminal.completed", { terminal: "completed", reason: null, text: "Checked the committed change thoroughly with " + model + " at effort " + effort + ".\\nVERDICT: SHIP" });
`);
  const mixed = await fixture.run("mixed-two-muse", "--include", "musewonder-1.0,muse-ember-1.1");
  assert.equal(mixed.exitCode, 0, fixture.errors.join(""));
  const mixedStored = fixture.sent.find(({ arguments: run }) => run.runId === "mixed-two-muse")!.arguments;
  const museIds = ["musewonder-1.0", "muse-ember-1.1"];
  assert.deepEqual(mixedStored.setUp!.filter(entry => museIds.includes(entry.seatId)), []);
  assert.deepEqual(mixedStored.seats.filter(entry => museIds.includes(entry.seatId))
    .map(entry => [entry.seatId, entry.status, entry.votes]),
    [["musewonder-1.0", "signed_out", false], ["muse-ember-1.1", "reviewed", true]]);
});

void test("a signed-out enabled reviewer keeps its unknown setup answer in the stored run", posix, async context => {
  const fixture = await storedRunFixture(context);
  const signedOut = "musewonder-1.0";
  const index = fallbackReviewRoster.findIndex(row => row.seat.id === signedOut);
  const original = fallbackReviewRoster[index];
  assert.ok(original);
  fallbackReviewRoster[index] = { ...original, selection: "default" };
  context.after(() => { fallbackReviewRoster[index] = original; });
  const museDir = join(process.env.XDG_CONFIG_HOME!, "muse");
  mkdirSync(museDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(museDir, "auth.json"), JSON.stringify({ providers: { meta: { mechanism: "oauth", storage: "file" } } }), { mode: 0o600 });
  installStandInMuse(process.env.PATH!.split(delimiter)[0]!, `
console.error("missing meta credentials: run muse login");
process.exit(1);
`);
  const badConfig = join(process.env.XDG_CONFIG_HOME!, "cairn", "config.json");
  mkdirSync(dirname(badConfig), { recursive: true });
  writeFileSync(badConfig, "{not valid json");
  const runId = "unreadable-muse-out";
  assert.equal((await fixture.run(runId, "--include", signedOut)).exitCode, 2, fixture.errors.join(""));
  const stored = fixture.sent.find(({ arguments: run }) => run.runId === runId)?.arguments;
  const seat = stored?.seats.find(seat => seat.seatId === signedOut);
  assert.deepEqual([seat?.cannotRunHere, seat?.status], [true, "signed_out"]);
  assert.equal(stored?.setUp?.find(entry => entry.seatId === signedOut)?.state, "unknown");
  assert.ok(stored?.setUp?.every(entry => entry.state === "unknown"));
});

void test("refuses configured API seats before admission when credential handoff is missing, while allowing CLI-only rounds", async context => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-handoff-")));
  const envNames = [
    "XDG_CONFIG_HOME", "XDG_STATE_HOME", "USERPROFILE", "CRITIC_BILLING", "PATH", "YO_PROXY_URL", "YO_PROXY_SECRET",
    "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE",
    "CAIRN_REVIEW_GOOGLE_BASE_URL", "CAIRN_REVIEW_GOOGLE_HEADER_FILE",
  ] as const;
  const prior = envNames.map(name => [name, process.env[name]] as const);
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(scratch, { recursive: true, force: true });
  });
  for (const name of envNames) delete process.env[name];
  process.env.XDG_CONFIG_HOME = scratch;
  process.env.XDG_STATE_HOME = scratch;
  process.env.USERPROFILE = scratch;
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  const codex = join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(codex, "fixture", { mode: 0o700 });
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.yoAdapter = { role: "provider", relayUrl: "wss://127.0.0.1", adapterPort: 8123 };
  const configPath = join(scratch, "cairn", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config));
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const artifactRoot = join(scratch, "runs");
  mkdirSync(artifactRoot);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
  const openAdmission = context.mock.fn(() => Promise.reject(new Error("Admission fixture reached")));
  const baseArgs = (id: string, ...extra: string[]) => ["--prompt-file", prompt, "--request-id", id, "--repo", join(scratch, "checkout"), ...extra];
  mkdirSync(join(scratch, "checkout"));

  // Explicit gateway seat without credential handoff env vars exits 2 before openAdmission.
  emptyMachine(context, scratch);
  const explicitRefusals: string[] = [];
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-glm", "--include", "glm-5.3,sonnet"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot, onRefusal: line => explicitRefusals.push(line) }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.deepEqual(readdirSync(artifactRoot), []);
  assert.match(stderr.join(""), /cairn-review-credential-owner(?:\.cmd)? --gateway -- /u);
  assert.match(stderr.join(""), /glm-gw/u);
  assert.match(stderr.join(""), /--include \/ --exclude/u);
  assert.equal(explicitRefusals.length, 1);
  assert.match(explicitRefusals[0]!, /sonnet: (?:Nobody has signed in to claude|claude is not installed)/u);

  for (const [name, reason] of [["absent-admission", /Review admission is not set up/u], ["prompt-as-admission", /Review ownership unknown/u]] as const) {
    stderr.length = 0;
    const admissionDirectory = name === "absent-admission" ? join(scratch, name) : prompt;
    assert.equal(await runReviewPanelCommand(baseArgs(name, "--include", "glm-5.3,sonnet"), () => assert.fail("Unexpected stdout"),
      { admissionDirectory, openAdmission, artifactRoot }), 2);
    assert.equal(openAdmission.mock.callCount(), 0);
    assert.match(stderr[0] ?? "", reason);
    assert.match(stderr[1] ?? "", /No review seat can run.*glm-gw:.*credential handoff.*sonnet:/su);
  }
  process.env.CODEX_HOME = join(scratch, "codex-fixture");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "{}");

  // A sign-in establishes setup, but the checkout cannot supply its missing launcher.
  process.env.PATH = join(scratch, "missing-bin");
  const codexRefusals: string[] = [];
  assert.equal(await runReviewPanelCommand(baseArgs("launcher-missing", "--include", "codex-gpt-6.2-sol"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot, onRefusal: line => codexRefusals.push(line) }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(codexRefusals.join(""), /codex launcher is unavailable/u);
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("muse-launcher-missing", "--include", "musewonder-1.0"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /run `muse` once/u);

  // Non-existent header file path is refused before admission.
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:4142/v1";
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = join(scratch, "does-not-exist.header");
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-missing-file", "--include", "glm-5.3"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.deepEqual(readdirSync(artifactRoot), []);
  delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE;

  // Owner-failed empty-string marker explains that the owner could not prepare the route.
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "";
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-owner-failed", "--include", "glm-5.3"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /cairn-review-credential-owner could not prepare the route \(check yo llm proxy secret \/ YO_PROXY_SECRET\)/u);
  assert.doesNotMatch(stderr.join(""), /Launch through/u);
  delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;

  process.env.PATH = bin;
  config.connector!.reviewSeatsUsePool = true;
  writeFileSync(configPath, JSON.stringify(config));
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("pool-route-missing", "--include", "codex-gpt-6.2-sol"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /no Codex gateway route/u);
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1/relay",
    clientKeyPath: join(scratch, "missing-pool-key"), codex: { port: 9 } };
  writeFileSync(configPath, JSON.stringify(config));
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("pool-key-missing", "--include", "codex-gpt-6.2-sol"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /gateway-key-missing/u);
  config.connector!.modelGateway.gemini = { port: 10 };
  const agy = join(bin, process.platform === "win32" ? "agy.exe" : "agy");
  writeFileSync(agy, "fixture", { mode: 0o700 });
  delete config.connector!.reviewSeatsUsePool;
  writeFileSync(configPath, JSON.stringify(config));
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:4142/v1";
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prompt;
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("gemini-key-missing", "--include", "neon-agy,glm-5.3"),
    () => assert.fail("Unexpected stdout"), { openAdmission, artifactRoot }), 2);
  assert.match(stderr.join(""), /gateway-key-missing/u);
  assert.equal(openAdmission.mock.callCount(), 0);
  config.connector!.modelGateway.clientKeyPath = scratch;
  writeFileSync(configPath, JSON.stringify(config));
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("gemini-key-unsafe", "--include", "neon-agy,glm-5.3"),
    () => assert.fail("Unexpected stdout"), { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /gateway-key-unsafe/u);
  rmSync(agy);
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("agy-missing"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.match(stderr.join(""), /Admission fixture reached/u);
  openAdmission.mock.resetCalls();
  delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
  delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE;
  delete config.connector!.modelGateway;
  writeFileSync(configPath, JSON.stringify(config));

  // A mixed panel reaches admission even though its gateway seats lack a handoff.
  if (process.platform !== "win32") {
    stderr.length = 0;
    assert.equal(await runReviewPanelCommand(baseArgs("handoff-default"), () => assert.fail("Unexpected stdout"),
      { openAdmission, artifactRoot }), 2);
    assert.equal(openAdmission.mock.callCount(), 1);
    assert.deepEqual(readdirSync(artifactRoot), []);
    assert.match(stderr.join(""), /Admission fixture reached/u);
    openAdmission.mock.resetCalls();
  }

  // Unreadable config with a selected gateway seat is also refused before admission, naming the broken config.
  writeFileSync(configPath, "{");
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-unreadable", "--include", "glm-5.3,codex-gpt-6.2-sol"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /The Cairn config could not be read/u);
  assert.match(stderr.join(""), /glm-gw/u);
  assert.match(stderr.join(""), /codex-gpt-6\.2-sol: The Cairn config could not be read/u);

  // Direct helper checks: direct API seat, Windows consumer form, and genuinely unconfigured machine.
  const directSeat = reviewPanelRoster.find(seat => seat.kind === "direct")!;
  const gatewaySeat = reviewPanelRoster.find(seat => seat.id === "glm-gw")!;
  const directReason = missingCredentialHandoff([directSeat], { gateway: undefined, direct: undefined }, { kind: "own" },
    { platform: "darwin", env: { CAIRN_REVIEW_GOOGLE_BASE_URL: "http://127.0.0.1:4142/v1beta" } });
  assert.match(directReason ?? "", /cairn-review-credential-owner --google <approved-google-base-url> -- cairn review-panel \.\.\./u);
  assert.match(directReason ?? "", /gemini-4-neon/u);
  const windowsReason = missingCredentialHandoff([gatewaySeat], { gateway: undefined, direct: undefined },
    { kind: "own", reviewGateway: true }, { platform: "win32", env: {} });
  assert.match(windowsReason ?? "", /cairn-review-credential-owner\.cmd --gateway -- <absolute-path-to-cairn\.mjs> review-panel \.\.\./u);
  assert.equal(missingCredentialHandoff([gatewaySeat], { gateway: undefined, direct: undefined }, { kind: "own" }, { env: {} }), undefined);

  // A machine with no gateway setting still refuses before admission.
  rmSync(configPath, { force: true });
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-unconfigured", "--include", "glm-5.3"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 0);
  assert.match(stderr.join(""), /glm-gw: This machine has no review gateway setting/u);

  // CLI-only selection on a gateway-configured machine proceeds to openAdmission normally.
  writeFileSync(configPath, JSON.stringify(config));
  stderr.length = 0;
  assert.equal(await runReviewPanelCommand(baseArgs("handoff-cli-only", "--include", "codex-gpt-6.2-sol"), () => assert.fail("Unexpected stdout"),
    { openAdmission, artifactRoot }), 2);
  assert.equal(openAdmission.mock.callCount(), 1);
  assert.deepEqual(stderr, ["cairn review-panel: Admission fixture reached\n"]);
  assert.deepEqual(readdirSync(artifactRoot), []);
});

void test("--panel auto without credential handoff allows none, quick, and replay, and runs a full panel with the gateway seats marked unavailable", posix, async context => {
  const fixture = await storedRunFixture(context);
  const envNames = ["YO_PROXY_URL", "YO_PROXY_SECRET", "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE"] as const;
  const prior = envNames.map(name => [name, process.env[name]] as const);
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  for (const name of envNames) delete process.env[name];
  const { repo, base } = fixture;
  gitIn(repo, ["config", "remote.origin.url", `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`]);
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", base]);
  const bin = process.env.PATH!.split(delimiter)[0]!;
  writeFileSync(join(bin, "claude"), poolClaude.replace("at run time.", "at run time.\\nVERDICT: SHIP"), { mode: 0o700 });
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: process.env.HOME! }, repositoryRoot: repo, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.yoAdapter = { role: "provider", relayUrl: "wss://127.0.0.1", adapterPort: 8123 };
  mkdirSync(join(process.env.XDG_CONFIG_HOME!, "cairn"), { recursive: true });
  writeFileSync(join(process.env.XDG_CONFIG_HOME!, "cairn", "config.json"), JSON.stringify(config));
  let riskReply: object = { state: "answered", picksPanel: true, level: "none", reasons: ["harmless-text"], mergeBase: base,
    quickSeats: ["codex-gpt-6.2-sol", "sonnet", "conventions"], scoreVersion: 1, rulesVersion: 2, pr: 7 };
  let granted = 0;
  const runAuto = async (id: string) => {
    const output: string[] = [];
    fixture.errors.length = 0;
    const exitCode = await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", id, "--repo", repo, "--panel", "auto"],
      line => output.push(line), {
        ...fixture.execution,
        askWhoWorks: () => Promise.resolve(repoAnswer("worker")),
        askRisk: () => Promise.resolve(riskReply),
        openAdmission: async () => {
          const admission = await fixture.execution.openAdmission();
          const grant = admission.grant.bind(admission);
          admission.grant = (...args) => { granted += 1; return grant(...args); };
          return admission;
        },
      });
    return { exitCode, output, stderr: fixture.errors.join("") };
  };

  // panel: "none" succeeds without credential handoff and replays under the same request ID.
  const none = await runAuto("auto-handoff-none");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal((JSON.parse(none.output[0]!) as { panelStatus: string }).panelStatus, "not-needed");
  const replayed = await runAuto("auto-handoff-none");
  assert.deepEqual([replayed.exitCode, replayed.output], [0, none.output]);

  // panel: "quick" (CLI-only) succeeds without credential handoff.
  riskReply = { ...riskReply, level: "quick", reasons: ["production-file"] };
  const quick = await runAuto("auto-handoff-quick");
  assert.equal(quick.exitCode, 0, quick.stderr);
  assert.equal((JSON.parse(quick.output[0]!) as PanelEnvelope).panelStatus, "passed");

  const grantedBefore = granted;
  const codexHome = process.env.CODEX_HOME!;
  const home = process.env.HOME!;
  emptyMachine(context, dirname(repo));
  riskReply = { ...riskReply, level: "quick", quickSeats: ["glm-gw", "sonnet"], reasons: ["production-file"] };
  const refused = await runAuto("auto-handoff-full");
  assert.deepEqual([refused.exitCode, refused.output, granted], [2, [], grantedBefore]);
  assert.match(refused.stderr, /glm-gw: .*credential handoff/u);
  assert.match(refused.stderr, /sonnet: Nobody has signed in to claude/u);
  process.env.HOME = home;
  process.env.CODEX_HOME = codexHome;
  const full = await runAuto("auto-handoff-full");
  assert.equal(full.exitCode, 0, full.stderr);
  const envelope = JSON.parse(full.output[0]!) as PanelEnvelope;
  assert.deepEqual([envelope.panelStatus, envelope.verdictSeatCount], ["failed", 3]);
  assert.ok(granted > grantedBefore);
  const gateways = envelope.seats.filter(seat => seat.outcome.routeKind === "gateway");
  assert.equal(gateways.length, 4);
  const stored = fixture.sent.find(({ arguments: run }) => run.runId === "auto-handoff-full")?.arguments;
  assert.equal(stored?.panelChoice?.panel, "full");
  for (const gateway of gateways) {
    assert.deepEqual([gateway.notSetUp, gateway.voteWeight, gateway.outcome.status], [undefined, undefined, "unavailable"]);
    assert.match("reason" in gateway.outcome ? gateway.outcome.reason : "", /credential-owner --gateway/u);
    assert.equal(stored?.setUp?.find(entry => entry.seatId === gateway.id)?.state, "set-up");
  }
  riskReply = { ...riskReply, quickSeats: ["glm-gw"] };
  const gatewayOnly = await runAuto("auto-handoff-gateway-only");
  assert.equal(gatewayOnly.exitCode, 0, gatewayOnly.stderr);
  assert.match(gatewayOnly.stderr, /quick reviewer glm-gw: .*credential handoff/u);
  assert.equal(fixture.sent.find(({ arguments: run }) => run.runId === "auto-handoff-gateway-only")?.arguments.panelChoice?.panel, "full");
});

void test("an explicit request replays after its only reviewer loses its launcher", posix, async context => {
  const fixture = await storedRunFixture(context);
  const first = await fixture.run("explicit-replay");
  assert.equal(first.exitCode, 0);
  rmSync(join(process.env.PATH!.split(delimiter)[0]!, "codex"));
  assert.deepEqual(await fixture.run("explicit-replay"), first);
  assert.match(fixture.errors.join(""), /Returned recorded run explicit-replay/u);
  assert.equal((await fixture.run("explicit-replay", "--timeout-ms", "5000")).exitCode, 2);
  assert.match(fixture.errors.join(""), /Request ID was used for a different review/u);
});

void test("review replay uses the accepted seats after the roster changes", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "roster-replay";
  const first = await fixture.run(id);
  assert.equal(first.exitCode, 0, fixture.errors.join(""));
  const database = new DatabaseSync(join(fixture.execution.admissionDirectory, "admission.sqlite"), { readOnly: true });
  try {
    const saved = database.prepare(`SELECT note FROM request_notes JOIN requests USING(id)
      WHERE id=? AND request_notes.fingerprint='selection:' || requests.fingerprint`).get(id);
    const { seats, modelSettings } = JSON.parse(String(saved?.note)) as { seats: { id: string; model: string }[]; modelSettings: { source: string } };
    assert.deepEqual(seats.map(({ id, model }) => [id, model]), [["codex-gpt-6.2-sol", "gpt-6.2-sol"]]);
    assert.equal(modelSettings.source, "default");
  } finally { database.close(); }
  const index = fallbackReviewRoster.findIndex(row => row.seat.id === "codex-gpt-6.2-sol");
  const original = fallbackReviewRoster[index];
  assert.ok(original);
  fallbackReviewRoster[index] = { ...original, selection: "off" };
  context.after(() => { fallbackReviewRoster[index] = original; });
  process.env.CRITIC_BILLING = "invalid";
  assert.deepEqual(await fixture.run(id), first);
});

void test("a used review ID refuses changed caller options before resolving seats", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "caller-replay";
  assert.equal((await fixture.run(id)).exitCode, 0, fixture.errors.join(""));
  fixture.errors.length = 0;
  assert.deepEqual(await fixture.run(id, "--exclude", "unknown-reviewer"), { exitCode: 2, output: [] });
  assert.match(fixture.errors.join(""), /Request ID was used for a different review/u);
  assert.equal(fixture.sent.length, 1);
});

void test("an accepted legacy fingerprint still replays through the CLI", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "legacy-review-replay";
  const prompt = readFileSync(fixture.prompt, "utf8");
  const fingerprint = createHash("sha256").update(JSON.stringify(["review-panel-request-v1", "drydock", fixture.repo,
    "main", "fixture", [["codex-gpt-6.2-sol", "gpt-6.2-sol"]], 1_200_000, "undetermined",
    null, null, null, null, null, null, process.env.CODEX_HOME, fixture.head, fixture.base,
    createHash("sha256").update(prompt).digest("hex")])).digest("hex");
  const admission = await fixture.execution.openAdmission();
  try {
    assert.deepEqual(admission.admit(id, "legacy-profile", fingerprint), { kind: "queued" });
    await admission.grant(id, new AbortController().signal);
    await admission.finish(id, true, { exitCode: 0, stdout: "legacy result", stderr: "" });
  } finally { admission.close(); }
  assert.deepEqual(await fixture.run(id), { exitCode: 0, output: ["legacy result"] });
  assert.equal(fixture.sent.length, 0);
});

void test("a gateway-only replay delivers the saved review after losing its credential handoff", posix, async context => {
  const fixture = await storedRunFixture(context);
  let calls = 0;
  const model = qwenReviewModelId;
  const server = createHttpServer((request, response) => {
    calls += 1;
    if (request.method === "GET") response.end(JSON.stringify({ object: "list", data: [{ id: model }] }));
    else response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model));
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/v1`;
  const header = writeGatewayHeader(dirname(fixture.repo), url);
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = url;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = header;
  const id = "gateway-replay";
  const args = ["--request-id", id, "--repo", fixture.repo, "--base-remote", "fixture", "--include", "qwen3.8"];
  let keptBeforeFinish = false;
  const execution = { ...fixture.execution, openAdmission: async () => {
    const admission = await fixture.execution.openAdmission();
    const finish = admission.finish.bind(admission);
    admission.finish = (requestId, drained, result) => {
      if (result !== undefined) keptBeforeFinish = fixture.unsent().includes(`${id}.json`);
      return finish(requestId, drained, result);
    };
    return admission;
  } };
  const run = async () => {
    const output: string[] = [];
    const code = await runReviewPanelCommand(args, line => output.push(line), execution);
    return { code, output };
  };
  fixture.answers({ kind: "unreached", why: "fixture host unavailable" });
  const first = await run();
  assert.equal(first.code, 0, fixture.errors.join(""));
  assert.deepEqual(fixture.unsent(), [`${id}.json`]);
  assert.ok(calls > 0);
  assert.equal(keptBeforeFinish, true);
  const before = calls;
  rmSync(header);
  delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE;
  fixture.answers({ kind: "stored" });
  assert.deepEqual(await run(), first);
  assert.equal(calls, before);
  assert.deepEqual(fixture.sent[1], fixture.sent[0]);
  assert.deepEqual(fixture.unsent(), []);
});

void test("a review ID without an expected head rejects a new commit but accepts a moved base", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "head-replay";
  const first = await fixture.run(id);
  assert.equal(first.exitCode, 0, fixture.errors.join(""));
  gitIn(fixture.repo, ["update-ref", "refs/remotes/fixture/main", fixture.head]);
  assert.deepEqual(await fixture.run(id), first);
  writeFileSync(join(fixture.repo, "new.txt"), "new commit");
  fixture.commit();
  fixture.errors.length = 0;
  const refused = await fixture.run(id);
  assert.equal(refused.exitCode, 2);
  assert.deepEqual(refused.output, []);
  assert.match(fixture.errors.join(""), /Request ID was used for a different review/u);
  assert.equal(fixture.sent.length, 1);
});

void test("early replay removes ended reviewer scratch", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "scratch-replay";
  const first = await fixture.run(id);
  assert.equal(first.exitCode, 0, fixture.errors.join(""));
  const ended = mkdtempSync(join(reviewSeatScratchRoot(), `${REVIEW_SEAT_SCRATCH_PREFIX}2147483646-fixture-`));
  context.after(() => rmSync(ended, { recursive: true, force: true }));
  assert.deepEqual(await fixture.run(id), first);
  assert.equal(existsSync(ended), false);
});

void test("a readiness refusal rechecks for a finished request", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "race-replay";
  const first = await fixture.run(id);
  assert.equal(first.exitCode, 0, fixture.errors.join(""));
  rmSync(join(process.env.PATH!.split(delimiter)[0]!, "codex"));
  const directory = fixture.execution.admissionDirectory;
  const hidden = `${directory}-hidden`;
  renameSync(directory, hidden);
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    const line = String(chunk);
    fixture.errors.push(line);
    if (line.includes("prior request could not be checked")) renameSync(hidden, directory);
    return true;
  });
  assert.deepEqual(await fixture.run(id), first);
  assert.equal(existsSync(hidden), false);
});

void test("a signal stops a retry waiting for its accepted result", posix, async context => {
  const fixture = await storedRunFixture(context);
  assert.equal((await fixture.run("signal-source")).exitCode, 0);
  const admission = await fixture.execution.openAdmission();
  const fingerprint = admission.fingerprintOf("signal-source");
  assert.ok(fingerprint);
  const id = "signal-retry";
  assert.equal(admission.admit(id, "fixture", fingerprint).kind, "queued");
  await admission.grant(id, new AbortController().signal);
  const lookup = admission.lookup.bind(admission);
  context.mock.method(admission, "lookup", (...args: Parameters<typeof lookup>) => {
    const state = lookup(...args);
    if (state?.kind === "wait") assert.ok(process.emit("SIGTERM", "SIGTERM"), "No retry signal handler");
    return state;
  });
  context.mock.method(fixture.execution, "openAdmission", () => Promise.resolve(admission));
  assert.deepEqual(await fixture.run(id), { exitCode: 2, output: [] });
  assert.match(fixture.errors.join(""), /Review panel received SIGTERM/u);
});

void test("retry names an unreadable checkout HEAD", posix, async context => {
  const fixture = await storedRunFixture(context);
  assert.equal((await fixture.run("unreadable-head")).exitCode, 0);
  rmSync(join(fixture.repo, ".git", "HEAD"));
  assert.equal((await fixture.run("unreadable-head")).exitCode, 2);
  assert.match(fixture.errors.join(""), /Review checkout HEAD could not be read: .*rev-parse/u);
});

void test("unset review settings keep the whole built-in roster", () => {
  const readAt = "2027-01-01T00:00:00.000Z";
  for (const answer of [{ status: "no-cairn", revision: "unset", readAt },
    { status: "not-set", revision: "unset", previous: null, readAt },
    { status: "saved-copy", copy: { status: "not-set", revision: "unset", previous: null, readAt } }] satisfies ReviewModelSettingsAnswer[]) {
    const resolved = resolveSettings(answer);
    assert.deepEqual(resolved.roster, fallbackReviewRoster);
    assert.equal(resolved.modelSettings.source, answer.status === "saved-copy" ? "saved-copy" : "default");
  }
});

void test("saved review settings choose enabled reviewers once and replay without another read", posix, async context => {
  const fixture = await storedRunFixture(context);
  const bin = process.env.PATH!.split(delimiter)[0]!;
  writeFileSync(join(bin, "claude"), poolClaude, { mode: 0o700 });
  mkdirSync(join(process.env.HOME!, ".claude", "projects"), { recursive: true });
  const settings = defaultReviewModelSettings();
  const full = [{ provider: "codex", model: "gpt-6.2-sol", effort: "high", on: true },
    { provider: "claude", model: "claude-sonnet-5-6", effort: "high", on: false },
    { provider: "gemini", model: "gemini-4-neon", effort: "xhigh", on: true }] as const;
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "a".repeat(64), readAt, savedAt: readAt, savedBy: "fixture",
    document: { ...settings, full: [...full] }, previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const readSettings = context.mock.fn(() => Promise.resolve<ReviewModelSettingsAnswer>({ status: "saved-copy", copy: reading }));
  const run = async (id: string, ...selection: string[]) => {
    const output: string[] = [];
    const code = await runReviewPanelCommand(["--request-id", id, "--repo", fixture.repo, "--base-remote", "fixture",
      "--prompt-file", fixture.prompt, ...selection], line => output.push(line), { ...fixture.execution, readSettings });
    return { code, output };
  };
  const first = await run("configured-review");
  assert.equal(first.code, 0, fixture.errors.join(""));
  const written = fixture.sent[0]?.arguments;
  assert.ok(written);
  assert.deepEqual(written.modelSettings, { source: "saved-copy", revision: reading.revision, readAt });
  assert.deepEqual(written.seats.map(({ askedModel, askedEffort }) => [askedModel, askedEffort]),
    [[full[0].model, "high"], [settings.conventions.model, settings.conventions.effort]]);
  assert.equal(readSettings.mock.callCount(), 1);
  assert.deepEqual(await run("configured-review"), first);
  assert.equal(readSettings.mock.callCount(), 1);
  const disabled = reviewSeatIdentity("review", full[1].provider, full[1].model, full[1].effort).id;
  assert.deepEqual(await run("excluded-review", "--include", disabled), { code: 2, output: [] });
  assert.ok(fixture.errors.join("").includes(`Review seat ${disabled} is off`));
  assert.equal((await run("derived-review", "--include", written.seats[0]!.seatId)).code, 0);
});

void test("a settings refusal or read error starts no reviewer", posix, async context => {
  const fixture = await storedRunFixture(context);
  for (const answer of [{ status: "refused", code: "denied", error: "Host denied the read" },
    { status: "unreadable", error: "Saved copy is damaged" }] satisfies ReviewModelSettingsAnswer[]) {
    const id = `settings-${answer.status}`;
    const code = await runReviewPanelCommand(["--request-id", id, "--repo", fixture.repo], () => assert.fail("Review started"), {
      ...fixture.execution, readSettings: () => Promise.resolve(answer), openAdmission: () => assert.fail("Admission opened"),
    });
    assert.equal(code, 2);
    assert.ok(fixture.errors.join("").includes(`Review model settings ${answer.status}: ${answer.error}`));
  }
});

void test("a review with 40 selected models and conventions is refused before admission", posix, async context => {
  const fixture = await storedRunFixture(context);
  const full = Array.from({ length: 40 }, (_unused, index) => ({ provider: "codex" as const, effort: "high" as const, model: `fixture-${index}`, on: true }));
  const readAt = "2027-01-01T00:00:00.000Z";
  const code = await runReviewPanelCommand(["--request-id", "oversized-review", "--repo", fixture.repo], () => assert.fail("Review started"), {
    ...fixture.execution, openAdmission: () => assert.fail("Admission opened"),
    readSettings: () => Promise.resolve({ status: "fresh", revision: "a".repeat(64), savedAt: readAt, readAt, savedBy: "fixture", previous: null,
      notOffered: [], document: { ...defaultReviewModelSettings(), full } }),
  });
  assert.equal(code, 2);
  assert.match(fixture.errors.join(""), /at most 40 reviewers \(selected 41\)/u);
});

void test("short reviewer names follow the enabled effort and reject ambiguity", () => {
  const defaults = defaultReviewModelSettings();
  const rows = [
    { provider: "codex", model: "gpt-6.2-sol", effort: "high", on: true },
    { provider: "claude", model: defaults.conventions.model, effort: "low", on: true },
  ] as const;
  const args = ["--request-id", "short-names", "--include", "codex-gpt-6.2-sol,sonnet"];
  const selected = parseReviewPanelOptions(args, resolveReviewRoster([...rows], defaults.conventions));
  assert.ok(selected !== "help");
  assert.deepEqual(selected.seats.map(seat => seat.id), ["review.codex.high.gpt-6.2-sol", `review.claude.low.${defaults.conventions.model}`]);
  const ambiguous = resolveReviewRoster([...rows, { ...rows[0], effort: "xhigh" }], defaults.conventions);
  const explicit = "review.codex.xhigh.gpt-6.2-sol";
  assert.throws(() => parseReviewPanelOptions(args, ambiguous), /Use review\.codex\.high\.gpt-6\.2-sol, review\.codex\.xhigh\.gpt-6\.2-sol/u);
  const glm = defaults.full.find(row => row.provider === "gateway" && row.model.startsWith("glm-"));
  assert.ok(glm);
  const glmArgs = [...args.slice(0, 3), "glm-5.3"];
  const selectedGlm = parseReviewPanelOptions(glmArgs, resolveReviewRoster([{ ...glm, effort: "low" }], defaults.conventions));
  assert.ok(selectedGlm !== "help");
  assert.equal(selectedGlm.seats[0]?.id, reviewSeatIdentity("review", glm.provider, glm.model, "low").id);
  assert.throws(() => parseReviewPanelOptions(glmArgs, resolveReviewRoster([glm, { ...glm, effort: "low" }], defaults.conventions)), /is ambiguous/u);
  const pinned = parseReviewPanelOptions([...args.slice(0, 3), explicit], ambiguous);
  assert.ok(pinned !== "help");
  assert.equal(pinned.seats[0]?.id, "codex-gpt-6.2-sol");
});
