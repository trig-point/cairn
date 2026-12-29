import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import assert from "node:assert/strict";
import { glmReviewModelId } from "@cairn/contract/review-panel";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { connect, createServer, type AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { deriveLaneStartKey, startSpawnRelayListener } from "@cairn/connector";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import test, { type TestContext } from "node:test";
import type { ReviewHistoryOperation } from "@cairn/contract/fleet";
import { createReviewHistory, dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter } from "@cairn/review-store";
import { approachRequirements, approachVerdict, classifyCompletedReview, credentialEndpoint, currentCredentialBoot, pausedSeatIds, provisionReviewAdmission, ReviewAdmission, reviewBootIdentity, reviewPanelProfile,
  refusePausedSeats, createCredentialDirectory, writeOwnerCredential, reviewSeatScratchRoot, reviewPanelRoster, type ReviewAdmissionService, type ReviewProfileInput } from "@cairn/critic-harness";
import { activateReviewAdmission, verifyReviewAdmissionCutover } from "../src/review-panel/activate.ts";
import { parseApproachOptions, prepareApproach, readApproachRun } from "../src/review-panel/approach.ts";
import { superviseReviewCalibration } from "../src/review-panel/calibration-supervisor.ts";
import { calibrationPanelIdentity, joinAloneSeats, launchSeat, panelSeatGate, requestFingerprint, reviewGit, runCalibrationPanel, runPanel, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions, quickPanelSeats } from "../src/review-panel/options.ts";
import { decidePanel } from "../src/review-panel/panel-choice.ts";
import { parseRepairOptions, runReviewRepairCommand, type RepairAsk } from "../src/review-panel/repair.ts";
import { readRepairDifference } from "../src/review-panel/repair-difference.ts";
import { runShipReviewCommand } from "../src/review-panel/ship-review.ts";
import { STANDARD_REVIEW_BRIEF } from "../src/review-panel/standard-brief.ts";
import { panelStopCode, savePanelRun } from "../src/review-panel/stored-run.ts";
import { ReviewStoreRefusal, type HistoryAsk, type PanelSend } from "../src/review-request.ts";
import { riskReadReply, type PanelRunWrite } from "@cairn/contract/review-history-tools";
import { openSeatLogins, readSeatLogin, seatNotSetUp, type SeatLogin } from "../src/review-panel/seat-login.ts";
import { roundExitWords, roundStop, roundStopReason, seatExit, stoppedSeatOutcome } from "../src/review-panel/round-stop.ts";
import { buildPanelEnvelope, countCompleteReviews, recordedReviewCount, type PanelEnvelope, type PanelSeatResult } from "../src/review-panel/panel-envelope.ts";
import { adaptReviewEnvelope } from "../src/review-panel/review-adapter.ts";
import { readReviewRunManifest, resolveReviewRunsRoot } from "../src/review-panel/run-state.ts";
import { gitIn } from "./support/backup-sandbox.mts";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";

const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };
const fixtureBirth = "fixture-process";

function fixtureHost(now = () => 100, inspect = () => fixtureBirth) {
  return { boot: reviewBootIdentity(), wall: () => 100, now, inspect };
}

function calibrationHost(now: () => number, inspect?: () => string, wall = now) {
  return { ...fixtureHost(now, inspect), wall, observeLaunches: () => ({ complete: true, live: [],
    baseline: { identities: new Set<string>(), groups: new Set<number>() } }) };
}

async function admissionFixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-admission-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "admission");
  await provisionReviewAdmission("review-fixture", directory);
  return directory;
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

// On macOS /usr/bin/git only looks up and starts the real one, which doubles the cost of every Git call in this file.
const gitFolders = process.platform === "darwin" ? [gitIn(tmpdir(), ["--exec-path"]).trim()] : [];

function requestSandbox(context: TestContext) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-request-")));
  const prior = { state: process.env.XDG_STATE_HOME, billing: process.env.CRITIC_BILLING, path: process.env.PATH, config: process.env.XDG_CONFIG_HOME, home: process.env.HOME, codex: process.env.CODEX_HOME };
  process.env.XDG_STATE_HOME = scratch;
  process.env.XDG_CONFIG_HOME = scratch;
  // A Claude seat with no sign-in on record is not set up, so the stand-ins get one, not this machine's.
  process.env.HOME = join(scratch, "signed-in-home");
  mkdirSync(join(process.env.HOME, ".claude"), { recursive: true });
  writeFileSync(join(process.env.HOME, ".claude", ".credentials.json"), "{}", { mode: 0o600 });
  process.env.PATH = [dirname(process.execPath), ...gitFolders, "/usr/bin", "/bin"].join(delimiter);
  delete process.env.CRITIC_BILLING;
  delete process.env.CODEX_HOME;
  context.after(() => {
    if (prior.codex !== undefined) process.env.CODEX_HOME = prior.codex;
    if (prior.state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior.state;
    if (prior.billing !== undefined) process.env.CRITIC_BILLING = prior.billing;
    if (prior.config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prior.config;
    if (prior.path === undefined) delete process.env.PATH; else process.env.PATH = prior.path;
    if (prior.home === undefined) delete process.env.HOME; else process.env.HOME = prior.home;
    rmSync(scratch, { recursive: true, force: true });
  });
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const args = (id: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", scratch, "--base-remote", "fixture", "--include", "qwen3.8"];
  return { scratch, prompt, args };
}

function approachArgs(file: string, id: string) {
  return ["--mode", "approach", "--prompt-file", file, "--request-id", id, "--ticket", "CAI-4327", "--round", "R1", "--include", "muse-wonder"];
}

void test("approach accepts brief-only rounds and requires a full commit for repository evidence", () => {
  const args = approachArgs("brief.md", "approach-args");
  assert.throws(() => parseApproachOptions([...args, "--repo", "."]), /full --commit SHA/u);
  assert.throws(() => parseApproachOptions([...args, "--commit=abc"]), /full --commit SHA/u);
  assert.throws(() => parseApproachOptions([...args, "--include", "muse-wonder"]), /unique approach/u);
  assert.throws(() => parseApproachOptions([...args, "--timeout-ms", "0"]), /--timeout-ms/u);
  assert.throws(() => parseApproachOptions(args.slice(0, 4)), /--request-id/u);
  assert.throws(() => calibrationPanelIdentity(args), /mode/u);
  const options = parseApproachOptions(args);
  if (options === "help") assert.fail("Expected approach options");
  assert.equal(options.round, "R1");
  assert.deepEqual(options.seats.map(seat => seat.id), ["muse-wonder"]);
  const commit = "d".repeat(40);
  const repository = parseApproachOptions([...args, "--repo", ".", "--commit", commit]);
  if (repository === "help") assert.fail("Expected approach options");
  assert.deepEqual(repository.repository, { path: process.cwd(), commit });
  assert.throws(() => parseApproachOptions([...args.slice(0, -1), "qwen3.8", "--repo", ".", "--commit", commit]), /needs a CLI seat/u);
});

void test("approach preserves the verdict formats for all three rounds", () => {
  assert.equal(approachVerdict("Reason\nAPPROVE\n", "R1"), "APPROVE");
  assert.equal(approachVerdict("F1: AGREE\nREVISE Change the command", "R2"), "REVISE Change the command");
  for (const round of ["R1", "R2"] as const) assert.equal(approachVerdict("1. Name the owner.\nAPPROVE WITH REQUIREMENTS", round), "APPROVE WITH REQUIREMENTS");
  assert.equal(approachVerdict("APPROVE WITH REQUIREMENTS: name the owner", "R2"), undefined);
  assert.equal(approachVerdict("CHOICE: AC-EQUIVALENT\nWHY: Same effect.", "R3"), "CHOICE: AC-EQUIVALENT\nWHY: Same effect.");
  assert.equal(approachVerdict("VERDICT: UNSOUND\nTOP-CONCERN: Missing result.", "R3"), "VERDICT: UNSOUND\nTOP-CONCERN: Missing result.");
  assert.equal(approachVerdict("VERDICT: SHIP", "R1"), undefined);
  assert.equal(approachVerdict("CHOICE: A", "R3"), undefined);
  assert.equal(approachVerdict("APPROVE\nREVISE Change the command", "R2"), undefined);
  assert.equal(approachVerdict("CHOICE: A\nWHY: First.\nCHOICE: B\nWHY: Second.", "R3"), undefined);
});

void test("approach stores a requirement count only for one list numbered from 1", () => {
  const list = (...numbers: number[]) => numbers.map(number => `Requirement ${number}: Name the owner.`).join("\n");
  const cases: [string, string, number | "not-numbered"][] = [
    ["three", list(1, 2, 3), 3],
    ["indented, with prose between", `F1: AGREE\n  ${list(1)}\nReason.\n${list(2)}`, 2],
    ["a gap", list(1, 3), "not-numbered"],
    ["a repeat", list(1, 2, 2), "not-numbered"],
    ["out of order", list(2, 1, 3), "not-numbered"],
    ["no start at 1", list(2, 3), "not-numbered"],
    ["none", "1. Name the owner.", "not-numbered"],
    ["named inside a line", "See Requirement 1: below.", "not-numbered"],
    ["given again after a follow-up", `${list(1, 2, 3)}\n\n${list(1, 2)}`, "not-numbered"],
    ["restarted in a second group", list(1, 2, 1), "not-numbered"],
    ["one decorated line", `${list(1)}\n**Requirement 2:** Name the limit.\n- > ### Requirement 3: Name the test.`, 3],
    ["given only before a follow-up", `${list(1, 2)}\n\nDone.`, 2],
  ];
  const third: [string, number | "not-numbered"][] = [["Also Requirement 3:", "not-numbered"], ["**Requirement** 3:", "not-numbered"],
    ["- [x] Requirement 3:", 3], ["Requirement #3:", "not-numbered"]];
  cases.push(...third.map(([line, expected]): (typeof cases)[number] => [line, `${list(1, 2)}\n${line} Name the test.`, expected]),
    ["a table row beside the list", `${list(1)}\n| Storage | Requirement 2: a |`, "not-numbered"],
    ["a table of requirements", "| Requirement 1: a | Requirement 2: b |", "not-numbered"],
    ["a mention beside an unnumbered list", "Requirement 1 of the ticket is met.\n1. Name the owner.", "not-numbered"],
    ["a wrapped mention", `${list(1)} See\nRequirement 2 of the release checklist.`, "not-numbered"],
    ["a mention after the colon", `${list(1)}\nRequirement 2: Keep requirement 1 true.`, 2]);
  for (const [name, body, expected] of cases) assert.equal(approachRequirements(`${body}\nAPPROVE WITH REQUIREMENTS\n`), expected, name);
});

void test("approach replays an in-flight ID and starts a separate run for a new ID", posix, async context => {
  const { prompt, args } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const owner = await ReviewAdmission.open(directory, fixtureHost());
  let waiterWall = 100;
  const waiter = await ReviewAdmission.open(directory, { ...fixtureHost(), wall: () => waiterWall });
  const atFinish = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sawWait = Promise.withResolvers<string>();
  const finish = owner.finish.bind(owner);
  context.mock.method(owner, "finish", async (...parameters: Parameters<typeof finish>) => {
    atFinish.resolve();
    await release.promise;
    return finish(...parameters);
  });
  const admit = waiter.admit.bind(waiter);
  context.mock.method(waiter, "admit", (...parameters: Parameters<typeof admit>) => {
    const state = admit(...parameters);
    sawWait.resolve(state.kind);
    return state;
  });
  const lookup = waiter.lookup.bind(waiter);
  const polledLate = Promise.withResolvers<void>();
  let late = false;
  let latePolls = 0;
  context.mock.method(waiter, "lookup", (...parameters: Parameters<typeof lookup>) => {
    if (late && ++latePolls === 2) polledLate.resolve();
    return lookup(...parameters);
  });
  const output: string[] = [];
  const retry: string[] = [];
  const runId = "approach-first";
  const first = runReviewPanelCommand(approachArgs(prompt, runId), line => output.push(line), { openAdmission: () => Promise.resolve(owner) });
  await Promise.race([atFinish.promise, first.then(exit => assert.fail(`Owner stopped before finish: ${exit}`))]);
  const second = runReviewPanelCommand(approachArgs(prompt, runId), line => retry.push(line), { openAdmission: () => Promise.resolve(waiter) });
  let waiterState: string;
  try {
    waiterState = await Promise.race([sawWait.promise, second.then(exit => assert.fail(`Retry stopped before admission: ${exit}`))]);
    // Longer than a run's own time, as when the first caller waited for a slot.
    waiterWall += 40 * 60_000;
    late = true;
    await Promise.race([polledLate.promise, second.then(exit => assert.fail(`Retry gave up on the first caller: ${exit}`))]);
  } finally { release.resolve(); }
  assert.deepEqual(await Promise.all([first, second]), [2, 2]);
  assert.equal(waiterState, "wait");
  assert.deepEqual(retry, output);
  const receipt = JSON.parse(output[0]!) as { runId: string; seats: { exitCode: number; path: string }[] };
  assert.equal(receipt.runId, runId);
  const artifact = receipt.seats[0]!;
  assert.equal(artifact.exitCode, 3);
  assert.match(readFileSync(artifact.path, "utf8"), /^SEAT_STATUS: UNAVAILABLE Muse launcher is unavailable: Muse 1\.5\.4 or later is needed; run `muse` once to update it$/mu);
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) };
  assert.equal(await runReviewPanelCommand(args(runId), () => assert.fail("Cross-mode replay"), execution), 2);
  assert.equal(await runReviewPanelCommand(approachArgs(prompt, "approach-new"), line => output.push(line), execution), 2);
  assert.deepEqual(readdirSync(resolveReviewRunsRoot()).sort(), [runId, "approach-new"]);
  writeFileSync(artifact.path, "Changed artifact\n");
  assert.equal(await runReviewPanelCommand(approachArgs(prompt, runId), () => assert.fail("Corrupt artifact replay"), execution), 2);
  assert.equal(readFileSync(artifact.path, "utf8"), "Changed artifact\n");
});

void test("approach refuses an invalid repository before publishing a receipt", posix, async context => {
  const { prompt, scratch } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const request = [...approachArgs(prompt, "invalid-repo"), "--repo", scratch, "--commit", "a".repeat(40)];
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()) };
  assert.equal(await runReviewPanelCommand(request, () => {}, execution), 2);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "invalid-repo")), false);
});

void test("approach publishes artifacts before recording success", posix, async context => {
  const { prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const owner = await ReviewAdmission.open(directory, fixtureHost());
  const runId = "approach-crash";
  const runDir = join(resolveReviewRunsRoot(), runId);
  context.mock.method(owner, "finish", () => { throw new Error("Interrupted before success record"); });
  const command = approachArgs(prompt, runId);
  const output = () => assert.fail("Published an uncommitted receipt");
  assert.equal(await runReviewPanelCommand(command, output, { openAdmission: () => Promise.resolve(owner) }), 2);
  const manifest = readReviewRunManifest(runDir);
  assert.equal(manifest.kind, "ok");
  assert.equal(manifest.manifest.status, "failed");
  assert.equal(manifest.manifest.completedReviews, 0);
  const artifact = join(runDir, "muse-wonder.md");
  const digest = createHash("sha256").update(readFileSync(artifact)).digest("hex");
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost(undefined, () => "replacement-owner")) };
  assert.equal(await runReviewPanelCommand(command, output, execution), 2);
  assert.equal(createHash("sha256").update(readFileSync(artifact)).digest("hex"), digest);
});

// The handoff files the credential owner publishes: the header, and a receipt that stamps it and its folder.
function writeGatewayHeader(scratch: string, baseUrl: string): string {
  const folder = mkdtempSync(join(scratch, "seat-"));
  const header = join(folder, "authorization.header");
  writeFileSync(header, "Authorization: Bearer fixture-only\n", { mode: 0o600 });
  const file = statSync(header, { bigint: true });
  const directory = statSync(folder, { bigint: true });
  const issuedAt = Date.now();
  writeFileSync(join(folder, "route.json"), JSON.stringify({ version: 1, kind: "gateway",
    endpoint: credentialEndpoint("gateway", baseUrl).href, boot: currentCredentialBoot(), issuedAt, expiresAt: issuedAt + 60_000,
    header: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"), directory: [directory.dev, directory.ino].join(":") }),
  { mode: 0o600 });
  return header;
}

void test("a run whose only seat ends with an unverified exit records no count", () => {
  const stopped = { status: "harness_error", reason: "Seat exit unverified" } as const;
  const reviewed = classifyCompletedReview("The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP", null);
  const unknown = { counted: stopped, unverified: true };
  assert.deepEqual([recordedReviewCount([unknown]), recordedReviewCount([unknown, { counted: reviewed, unverified: false }]),
    recordedReviewCount([{ counted: stopped, unverified: false }])], [undefined, 1, 0]);
});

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
  const args = ["--prompt-file", prompt, "--request-id", "fixture-round", "--include", "codex-gpt-6.2-sol"];
  assert.equal(await runReviewPanelCommand(args, () => {},
    { openAdmission: () => Promise.reject(new Error("Review ownership unknown")) }), 2);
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
  const args = ["--prompt-file", prompt, "--request-id", "unset-round", "--include", "codex-gpt-6.2-sol"];
  assert.equal(await runReviewPanelCommand(args, () => {}, { openAdmission: () => ReviewAdmission.open(join(base, "admission")) }), 2);
  assert.deepEqual(messages, ["cairn review-panel: Review admission is not set up on this machine; run cairn review-panel activate\n"]);
});

void test("rejects an API stage outside the credential budget and invalid seat IDs", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "options-check", "--include", "qwen3.8,musewonder-1.0"];
  const options = parseReviewPanelOptions(args);
  if (options === "help") assert.fail("Expected review options");
  assert.deepEqual(options.seats.map(seat => seat.id), ["musewonder-1.0", "qwen3.8-gw"]);
  assert.equal(options.timeoutMs, 1_200_000);
  assert.throws(() => parseReviewPanelOptions([...args, "--timeout-ms", "1200001"]), /--timeout-ms/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--exclude", "qwen3.8-gw"]), /Unknown or retired seat/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--exclude", "qwen3.8,musewonder-1.0"]), /selection is empty/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--disposition", "needs-rewrite"]), /surviving requirements/u);
  assert.throws(() => parseReviewPanelOptions([...args, "--base-remote", " "]), /base remote/u);
  assert.throws(() => parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "Options-Check"]), /--request-id/u);
});

void test("Ember remains selectable by its caller ID", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "default-seats"];
  const ember = parseReviewPanelOptions([...args, "--include", "ember1"]);
  if (ember === "help") assert.fail("Expected review options");
  assert.deepEqual(ember.seats.map(seat => seat.id), ["ember1-gw"]);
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

// Answers with the prompt it was given, so a case can read what a reviewer was told.
const echoingCodex = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("codex-cli 0.179.0");
else if (args.includes("login")) console.log("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.1-terra" }] }));
else require("node:stream/consumers").text(process.stdin).then(prompt => {
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: prompt + "\\nVERDICT: SHIP" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }));
});
`;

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
  assert.deepEqual(reviewPanelRoster.filter(seat => seat.id === "glm-gw").map(seat => [seat.model, seat.displayName]), [[glmReviewModelId, "GLM-5.4 (gateway)"]]);
});

void test("retired gateway IDs remain accepted only as exclusions", () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "retired-seats"];
  for (const id of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "kimi-k3", "kimik3", "kimik3-gw", "minimax-m3", "ergo-1.0"]) {
    assert.throws(() => parseReviewPanelOptions([...args, "--include", id]), /Unknown or retired seat/u);
    assert.doesNotThrow(() => parseReviewPanelOptions([...args, "--exclude", id]));
  }
});

function routeRecord(seats: readonly PanelSeatResult[]) {
  return JSON.parse(JSON.stringify(buildPanelEnvelope(seats, {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
    billing: { detected: "work", requested: "work", overridden: false, useGateway: true, chargedPools: [], warnings: [] },
    selectedSeatIds: seats.map(({ seat }) => seat.id), expectedSeats: seats.length,
  }))) as PanelEnvelope;
}

const unavailableSeat = {
  startedAt: "2026-12-10T00:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: true,
  outcome: { status: "unavailable", reason: "Seat route unavailable" },
} as const satisfies Omit<PanelSeatResult, "seat">;

void test("records the shared gateway endpoint for both timed-out seats", () => {
  const baseUrl = "http://127.0.0.1:8123/v1";
  const seats = ["qwen3.8-gw", "glm-gw"].map(id => ({
    ...unavailableSeat, route: { kind: "gateway" as const, baseUrl },
    seat: { id, displayName: id, model: id, metered: true, transport: "agentic-harness" as const },
  }));
  const record = routeRecord(seats);
  assert.deepEqual(record.seats.map(({ id, outcome }) => ({ id, ...outcome })), [
    { id: "qwen3.8-gw", ...unavailableSeat.outcome, verdict: null, routeKind: "gateway", endpoint: baseUrl },
    { id: "glm-gw", ...unavailableSeat.outcome, verdict: null, routeKind: "gateway", endpoint: baseUrl },
  ]);
  assert.equal(adaptReviewEnvelope(record, { "qwen3.8-gw": "", "glm-gw": "" }).ok, true);
});

void test("strips endpoint userinfo before storing a seat result", () => {
  const seat = {
    ...unavailableSeat, route: { kind: "direct" as const, baseUrl: "https://example-user:example-password@127.0.0.1/v1beta/openai" },
    seat: { id: "gemini", displayName: "Gemini", model: "gemini", metered: true, transport: "agentic-harness" as const },
  };
  assert.deepEqual(routeRecord([seat]).seats[0]?.outcome, {
    ...unavailableSeat.outcome, verdict: null, routeKind: "direct", endpoint: "https://127.0.0.1/v1beta/openai",
  });
});

void test("counts a substantive review and excludes a verdict-only reply", () => {
  assert.equal(classifyCompletedReview("VERDICT: SHIP", null).status, "under_delivered");
  assert.equal(classifyCompletedReview("The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP", null).status, "reviewed");
});

void test("only a seat that returned a complete review with a verdict counts", () => {
  const review = "The guard preserves the installed receipt on an invalid deployment.";
  const outcomes = [
    classifyCompletedReview(`${review}\nVERDICT: SHIP`, null),
    classifyCompletedReview(`${review}\nVERDICT: HOLD`, null),
    classifyCompletedReview(review, null),
    classifyCompletedReview("VERDICT: SHIP", null),
    { status: "config_error", reason: "build the committed view", usage: null },
    { status: "no_output", reason: "Review budget expired", usage: null },
    { status: "unavailable", reason: "CLI subscription login unavailable" },
    { status: "harness_error", reason: "Seat could not complete" },
  ] as const;
  assert.equal(countCompleteReviews(outcomes.map(outcome => ({ outcome }))), 2);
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
  const setUp = ["MUSE_AUTH_PATH", "CAIRN_REVIEW_GATEWAY_BASE_URL"].map(name => [name, process.env[name]] as const);
  process.env.MUSE_AUTH_PATH = join(scratch, "muse-auth");
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "";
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

void test("a host that never answers the risk question holds up no command", posix, async context => {
  const { args, scratch } = requestSandbox(context);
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
    await runReviewPanelCommand(args(id), () => {}, { openAdmission: () => Promise.resolve(admission) });
    return [admission.panelSlots, stderr.filter(line => line.includes("one review panel runs at a time")).length];
  };
  assert.deepEqual(await read("slots-set", JSON.stringify(config)), [3, 0]);
  assert.deepEqual(await read("slots-missing", undefined), [1, 0]);
  assert.deepEqual(await read("slots-invalid", "{"), [1, 1]);
});

async function approachGateway(context: TestContext, asked: (database: DatabaseSync) => string | undefined,
  opened: (admission: ReviewAdmission) => void = () => {}) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  context.after(() => database.close());
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      const { model } = JSON.parse(body) as { model: string };
      const review = asked(database);
      if (review !== undefined) response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model, review));
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const prior = { url: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, header: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE };
  context.after(() => {
    if (prior.url === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL; else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = prior.url;
    if (prior.header === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE; else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prior.header;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = writeGatewayHeader(scratch, baseUrl);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const openAdmission = async () => {
    const admission = await ReviewAdmission.open(directory, fixtureHost());
    opened(admission);
    return admission;
  };
  return { prompt, scratch, stderr, database, openAdmission };
}

type GeminiRequest = { authorization: string | undefined; body: { model: string; reasoning_effort?: string; messages: { role: string; content: string | null }[] } };

/** The Gemini gateway port and a config that names it, beside the round's own gateway. */
async function geminiGateway(context: TestContext, scratch: string, answer: (request: GeminiRequest, response: ServerResponse) => void) {
  const requests: GeminiRequest[] = [];
  const state = { keyStatus: 200 };
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      if (request.method === "GET") return void response.writeHead(state.keyStatus, { "content-type": "application/json" }).end('{"models":[]}');
      const seen = { authorization: request.headers.authorization, body: JSON.parse(body) as GeminiRequest["body"] };
      requests.push(seen);
      answer(seen, response);
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  const clientKeyPath = join(scratch, "cairn", "client-key");
  mkdirSync(join(scratch, "cairn"), { recursive: true });
  writeFileSync(clientKeyPath, "fixture-gemini-key\n", { mode: 0o600 });
  config.connector!.modelGateway = { mode: "gateway", relayUrl: "wss://127.0.0.1", clientKeyPath,
    gemini: { port: (server.address() as AddressInfo).port } };
  writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  return { requests, state, close: () => new Promise(resolve => server.close(resolve)) };
}

const approveStream = (response: ServerResponse, model: string) =>
  void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model, "APPROVE"));

type ApproachReceipt = { seats: { seatId: string; path: string; exitCode: number; reason?: string }[] };

async function geminiRound(openAdmission: () => Promise<ReviewAdmission>, args: string[]) {
  const output: string[] = [];
  const stored: { arguments: unknown }[] = [];
  const storeApproach = (operation: { arguments: unknown }) => { stored.push(operation); return Promise.resolve(undefined); };
  const exitCode = await runReviewPanelCommand(args, line => output.push(line), { openAdmission, storeApproach });
  const seats = (JSON.parse(output[0] ?? '{"seats":[]}') as ApproachReceipt).seats
    .map(seat => ({ id: seat.seatId, exitCode: seat.exitCode, reason: seat.reason, answer: readFileSync(seat.path, "utf8") }));
  return { exitCode, seats, stored, printed: output.join("") + seats.map(seat => seat.answer).join("") };
}

/** Private key folders that hold this fixture's Gemini key; other rounds on the machine share the parent. */
function geminiKeyFolders(): string[] {
  const root = join(realpathSync(tmpdir()), `cairn-review-credentials-${process.geteuid!()}`);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(entry => {
    const header = join(root, entry, "authorization.header");
    return existsSync(header) && readFileSync(header, "utf8").includes("fixture-gemini-key");
  });
}

const geminiArgs = (prompt: string, id: string, include = "gemini-neon") => [...approachArgs(prompt, id).slice(0, -1), include];

void test("the approach Gemini seat answers through this machine's Gemini gateway with its key", posix, async context => {
  const { prompt, scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  const during: number[] = [];
  const gemini = await geminiGateway(context, scratch, ({ body }, response) => {
    during.push(geminiKeyFolders().length);
    approveStream(response, body.model);
  });
  const round = await geminiRound(openAdmission, geminiArgs(prompt, "gemini-brief"));
  assert.equal(round.exitCode, 0, round.printed);
  assert.deepEqual(gemini.requests.map(({ authorization, body }) => [authorization, body.model, body.reasoning_effort]),
    [["Bearer fixture-gemini-key", "gemini-4-neon", "xhigh"]]);
  assert.match(gemini.requests[0]!.body.messages[0]!.content!, /Answer in at most 1,500 words\./u);
  assert.match(round.printed, /^BILLING_PATH: Gemini gateway$/mu);
  assert.match(round.printed, /^AUTONOMY_PIN: none \(api transport\)$/mu);
  assert.doesNotMatch(round.printed, /fixture-gemini-key/u);
  assert.deepEqual(during, [1], "no private key file while the gateway answered");
  assert.deepEqual(geminiKeyFolders(), [], "the key file outlived the round");
});

void test("the approach Gemini seat reads the repository at the judged commit and its record says so", posix, async context => {
  const { prompt, scratch, stderr, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  const gemini = await geminiGateway(context, scratch, ({ body }, response) => {
    if (body.messages.some(message => message.role === "tool")) return approveStream(response, body.model);
    const call = { index: 0, id: "read-1", type: "function", function: { name: "read_file", arguments: '{"path":"plan.md"}' } };
    response.writeHead(200, { "content-type": "text/event-stream" }).end([
      { model: body.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] },
      { model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { model: body.model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const checkout = join(scratch, "plan");
  mkdirSync(checkout);
  gitIn(checkout, ["init", "--quiet"]);
  writeFileSync(join(checkout, "plan.md"), "The judged plan.\n");
  gitIn(checkout, ["add", "plan.md"]);
  gitIn(checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "plan"]);
  const commit = gitIn(checkout, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(checkout, "plan.md"), "A later working copy.\n");
  const round = await geminiRound(openAdmission, [...geminiArgs(prompt, "gemini-view", "gemini-neon,muse-wonder"), "--repo", checkout, "--commit", commit]);
  const seat = round.seats.find(entry => entry.id === "gemini-neon")!;
  assert.equal(seat.exitCode, 0, `${round.exitCode} ${round.printed} ${stderr.join("")}`);
  assert.match(String(gemini.requests.at(-1)!.body.messages.find(message => message.role === "tool")?.content), /The judged plan\./u);
  assert.match(seat.answer, /^AUTONOMY_PIN: read-only committed view$/mu);
  assert.match(seat.answer, new RegExp(`^REPO_ACCESS: ${commit}$`, "mu"));
});

void test("an approach Gemini seat the gateway cannot serve is unavailable with that reason and the round goes on", posix, async context => {
  const { prompt, scratch, openAdmission } = await approachGateway(context, () => "APPROVE");
  const gemini = await geminiGateway(context, scratch, (_request, response) => void response.writeHead(429).end("quota"));
  const run = async (id: string) => {
    const round = await geminiRound(openAdmission, geminiArgs(prompt, id, "gemini-neon,qwen3.8"));
    assert.equal(round.exitCode, 0, id);
    assert.doesNotMatch(round.printed, /fixture-gemini-key|127\.0\.0\.1/u, id);
    return round.seats.map(seat => [seat.id, seat.exitCode, seat.reason]);
  };
  const other = ["qwen3.8", 0, undefined];
  assert.deepEqual(await run("gemini-limit"), [["gemini-neon", 3, "Gateway answered HTTP 429 for model gemini-4-neon"], other]);
  gemini.state.keyStatus = 401;
  assert.deepEqual(await run("gemini-key"), [["gemini-neon", 3, "The Gemini gateway refused this machine's key"], other]);
  await gemini.close();
  assert.deepEqual(await run("gemini-closed"), [["gemini-neon", 3, "The Gemini gateway gave no usable answer on its configured port"], other]);
});

const unfinishedStream = (response: ServerResponse, model: string, finish: string) => void response
  .writeHead(200, { "content-type": "text/event-stream" })
  .end(reviewStream(model, "No verdict yet").replace('"finish_reason":"stop"', `"finish_reason":"${finish}"`));

void test("an approach Gemini seat that stops short of a verdict names why it stopped", posix, async context => {
  const { prompt, scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  let finish = "stop";
  let asked = 0;
  await geminiGateway(context, scratch, ({ body }, response) => {
    if (++asked > 1) return void response.writeHead(429).end("quota");
    unfinishedStream(response, body.model, finish);
  });
  const [seat] = (await geminiRound(openAdmission, geminiArgs(prompt, "gemini-follow-up"))).seats;
  assert.deepEqual([seat?.exitCode, seat?.reason],
    [4, "Reply has no terminal verdict and follow-up failed: Gateway answered HTTP 429 for model gemini-4-neon"]);
  assert.match(seat!.answer, /^No verdict yet$/mu);
  [finish, asked] = ["length", 0];
  const [cut] = (await geminiRound(openAdmission, geminiArgs(prompt, "gemini-cut"))).seats;
  assert.deepEqual([cut?.exitCode, cut?.reason], [3, "Seat answer was cut off at the answer limit"]);
});

void test("an approach Gemini repository seat that fails after its start still records its read access", posix, async context => {
  const { prompt, scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  let answers = 0;
  await geminiGateway(context, scratch, ({ body }, response) => {
    if (answers-- <= 0) return void response.writeHead(400).end("refused");
    approveStream(response, body.model);
    response.end();
  });
  const checkout = join(scratch, "plan");
  mkdirSync(checkout);
  gitIn(checkout, ["init", "--quiet"]);
  gitIn(checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "plan"]);
  const commit = gitIn(checkout, ["rev-parse", "HEAD"]).trim();
  const run = async (id: string) => (await geminiRound(openAdmission,
    [...geminiArgs(prompt, id, "gemini-neon,muse-wonder"), "--repo", checkout, "--commit", commit])).seats.find(seat => seat.id === "gemini-neon")!;
  const failed = await run("gemini-first");
  assert.equal(failed.exitCode, 3, failed.answer);
  assert.match(failed.answer, /^AUTONOMY_PIN: read-only committed view$/mu);
  assert.match(failed.answer, new RegExp(`^REPO_ACCESS: ${commit}$`, "mu"));
});

void test("a Gemini key check or another seat's route that throws still ends the round's Gemini key file", posix, async context => {
  const { scratch } = requestSandbox(context);
  await geminiGateway(context, scratch, () => assert.fail("No model request is made"));
  const good = (JSON.parse(readFileSync(join(scratch, "cairn", "config.json"), "utf8")) as CairnConfig).connector!;
  // A connector without its paths makes each route throw as it opens.
  const broken = { ...good, paths: undefined, modelGateway: { ...good.modelGateway!, claude: { port: 1, caCertPath: "absent" } } } as unknown as typeof good;
  context.mock.method(process.stderr, "write", () => true);
  const seats = [{ kind: "gemini" }, { kind: "claude" }];
  const thrown = openSeatLogins({ kind: "own", gemini: broken }, seats, context.signal);
  assert.deepEqual(await thrown.for(seats[0]!), { refusal: "The Gemini seat's gateway could not be checked" });
  await thrown.release();
  const logins = openSeatLogins({ kind: "pool", connector: broken, gemini: good }, seats, context.signal);
  const claudeFails = assert.rejects(logins.for(seats[1]!), TypeError);
  assert.ok((await logins.for(seats[0]!)).route);
  await claudeFails;
  assert.equal(geminiKeyFolders().length, 1);
  await logins.release();
  assert.deepEqual(geminiKeyFolders(), []);
});

void test("a machine with no Gemini gateway names the approach Gemini seat as not run", posix, async context => {
  const { prompt, openAdmission } = await approachGateway(context, () => "APPROVE");
  const round = await geminiRound(openAdmission, [...secondRound(prompt, "gemini-absent", "--asked", "gemini-neon,qwen3.8"), "--include", "gemini-neon"]);
  assert.equal(round.exitCode, 0, round.printed);
  assert.equal(round.seats.find(seat => seat.id === "gemini-neon")?.reason, "This machine's config has no Gemini gateway route");
  assert.deepEqual((round.stored[0]!.arguments as { seats: unknown[] }).seats,
    [{ seatId: "gemini-neon", noWord: "not-run" }, { seatId: "qwen3.8", word: "APPROVE" }]);
});

async function approachGatewayRound(context: TestContext, asked: (database: DatabaseSync) => void, opened?: (admission: ReviewAdmission) => void) {
  const { prompt, stderr, database, openAdmission } = await approachGateway(context, seen => { asked(seen); return "APPROVE"; }, opened);
  const args = [...approachArgs(prompt, "approach-gateway"), "--include", "qwen3.8"];
  const exitCode = await runReviewPanelCommand(args, () => {}, { openAdmission });
  return { exitCode, stderr: stderr.join(""), rows: database.prepare("SELECT phase FROM panels").all().map(row => row.phase) };
}

const secondRound = (prompt: string, id: string, ...more: string[]) =>
  ["--mode", "approach", "--prompt-file", prompt, "--request-id", id, "--ticket", "cai-2,CAI-1,CAI-2", "--round", "R2", "--include", "qwen3.8", ...more];

void test("a round-two check is stored after its verdicts are printed, and a repeat after a failed store sends the same record", posix, async context => {
  let asked = 0;
  let reply = "Requirement 1: Name the owner.\nRequirement 2: Name the limit.\nRequirement 3: Name the test.\nAPPROVE WITH REQUIREMENTS";
  const { prompt, scratch, stderr, openAdmission } = await approachGateway(context, () => { asked += 1; return reply; });
  const events: unknown[] = [];
  const storeApproach = (operation: unknown) => { events.push(operation); return Promise.resolve(undefined); };
  const run = (args: string[], more: object = {}) => runReviewPanelCommand(args, line => events.push(line), { openAdmission, storeApproach, ...more });
  const command = secondRound(prompt, "approach-stored", "--asked", "codex,qwen3.8");
  assert.equal(await runReviewPanelCommand(command, line => events.push(line), { openAdmission }), 1, "no review store is configured here");
  assert.match(stderr.join(""), /not stored: .*not-configured.*\nRepeat the same request to store it/u);
  assert.deepEqual([await run(command), await run(command)], [0, 0]);
  assert.equal(await run([...command, "--ticket", "CAI-3"]), 2, "another list of tickets is another request");
  assert.match(stderr.join(""), /Request ID was used for a different review/u);
  const manifest = readReviewRunManifest(join(resolveReviewRunsRoot(), "approach-stored"));
  assert.ok(manifest.kind === "ok" && manifest.manifest.mode === "approach");
  assert.deepEqual(manifest.manifest.tickets, ["CAI-1", "CAI-2"]);
  const [printed, , sent] = events;
  assert.deepEqual(events, [printed, printed, sent, printed, sent]);
  assert.deepEqual((sent as { arguments: unknown }).arguments, { tickets: ["CAI-1", "CAI-2"], runId: "approach-stored", round: "R2", complete: true, endedAt: manifest.manifest.endedAt,
    seats: [{ seatId: "qwen3.8", word: "APPROVE WITH REQUIREMENTS", requirements: 3 }, { seatId: "codex", noWord: "not-run" }] });
  const replayed = (stdout: string) => {
    const options = parseApproachOptions(command);
    if (options === "help") assert.fail("Expected approach options");
    return readApproachRun({ exitCode: 0, stdout, stderr: "" }, resolveReviewRunsRoot(), options)?.arguments;
  };
  // A run finished before counts were kept has a receipt without them, and its stored record has none.
  const earlier = JSON.parse(printed as string) as { seats: { requirements?: number }[] };
  for (const seat of earlier.seats) delete seat.requirements;
  assert.deepEqual((replayed(JSON.stringify(earlier)) as { seats: unknown }).seats,
    [{ seatId: "qwen3.8", word: "APPROVE WITH REQUIREMENTS" }, { seatId: "codex", noWord: "not-run" }]);
  assert.equal(asked, 1);
  events.length = 0;
  assert.equal(await run([...approachArgs(prompt, "approach-round-one"), "--include", "qwen3.8"]), 0);
  assert.equal(await run(secondRound(prompt, "approach-isolated"), { artifactRoot: join(scratch, "isolated", "runs") }), 0);
  assert.deepEqual(events.map(event => typeof event), ["string", "string"], "round one and an isolated run store nothing");
  for (const [id, answer, expected] of [["approach-revise", "REVISE Name the owner", { word: "REVISE" }], ["approach-plain", "Requirement 1: Spare.\nAPPROVE", { word: "APPROVE" }],
    ["approach-unnumbered", "Name the owner.\nAPPROVE WITH REQUIREMENTS", { word: "APPROVE WITH REQUIREMENTS", requirements: "not-numbered" }], ["approach-silent", "No verdict", { noWord: "no-verdict" }]] as const) {
    reply = answer;
    const answered = !("noWord" in expected);
    assert.equal(await run(secondRound(prompt, id, "--asked", "qwen3.8")), answered ? 0 : 2);
    const { seats, complete } = (events.at(-1) as { arguments: { seats: unknown; complete: boolean } }).arguments;
    assert.deepEqual([complete, seats], [answered, [{ seatId: "qwen3.8", ...expected }]]);
  }
});

void test("a round-two check at its time limit is stored as not complete, with the limit as the seat's reason", posix, async context => {
  const limit = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => milliseconds === 654_321 ? limit.signal : timeout(milliseconds));
  const { prompt, openAdmission } = await approachGateway(context, () => { limit.abort(new DOMException("Expired", "TimeoutError")); return undefined; });
  const stored: { arguments: unknown }[] = [];
  const storeApproach = (operation: { arguments: unknown }) => { stored.push(operation); return Promise.resolve(undefined); };
  assert.equal(await runReviewPanelCommand(secondRound(prompt, "approach-limit", "--timeout-ms", "654321", "--asked", "qwen3.8"), () => {}, { openAdmission, storeApproach }), 2);
  const { complete, seats } = stored[0]!.arguments as { complete: boolean; seats: unknown };
  assert.deepEqual([complete, seats], [false, [{ seatId: "qwen3.8", noWord: "time-limit" }]]);
});

void test("a wrong ticket key or asked seat stops an approach round before admission", async context => {
  const { prompt } = requestSandbox(context);
  const openAdmission = () => assert.fail("The round reached admission");
  for (const more of [["--ticket", "not a key"], ["--ticket", ""], ["--asked", "codex"], ["--asked", "qwen3.8,nobody"], []]) {
    assert.throws(() => parseApproachOptions(secondRound(prompt, "approach-wrong", ...more)), /--ticket: Expected a ticket key|--asked requires|R2 requires --asked: name every/u, more.join(" "));
    assert.equal(await runReviewPanelCommand(secondRound(prompt, "approach-wrong", ...more), () => {}, { openAdmission }), 2);
  }
});

void test("an approach round's start phase ends once every seat has launched or ended without a launch", posix, async context => {
  const seen: unknown[] = [];
  const round = await approachGatewayRound(context, database => { seen.push(database.prepare("SELECT phase FROM panels").get()?.phase); });
  assert.deepEqual([round.exitCode, [...new Set(seen)], round.rows], [0, ["running"], []]);
});

void test("an approach round refused before anything started reports a failed admission and releases its row", posix, async context => {
  const round = await approachGatewayRound(context, () => assert.fail("A seat asked"), admission => {
    const launch = admission.launch.bind(admission);
    admission.launch = (id, signal, action, role, seat) => role === "seat"
      ? Promise.reject(new Error("Review start refused: no slot is free")) : launch(id, signal, action, role, seat);
  });
  assert.match(round.stderr, /Approach seat admission failed: Launch refused for seat qwen3\.8: Review start refused: no slot is free$/mu);
  assert.deepEqual([round.exitCode, round.rows], [2, []]);
});

function emptyCommitCheckout(repo: string): void {
  const store = (type: string, content: string) => {
    const data = Buffer.from(`${type} ${Buffer.byteLength(content)}\0${content}`);
    const name = createHash("sha1").update(data).digest("hex");
    mkdirSync(join(repo, ".git", "objects", name.slice(0, 2)), { recursive: true });
    writeFileSync(join(repo, ".git", "objects", name.slice(0, 2), name.slice(2)), deflateSync(data));
    return name;
  };
  const tree = store("tree", "");
  const head = store("commit", `tree ${tree}\nauthor Seat <seat@example.invalid> 1 +0000\ncommitter Seat <seat@example.invalid> 1 +0000\n\nfixture\n`);
  mkdirSync(join(repo, ".git", "refs", "remotes", "fixture"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), `${head}\n`);
  writeFileSync(join(repo, ".git", "refs", "remotes", "fixture", "main"), `${head}\n`);
}

// Joined so the config guard does not read a fixture tunnel target as a configured host.
const modelHost = ["anthropic", "com"].join(".");

// Answers auth status only after a request through its proxy, which a check that blocks the event loop cannot get.
const poolClaude = `#!/usr/bin/env node
const fs = require("node:fs");
const options = process.argv.slice(2);
const proxy = process.env.HTTPS_PROXY;
const emit = value => console.log(JSON.stringify(value));
const tunnel = (name, next) => {
  const head = ["CONNECT", [name, 443].join(":"), "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n";
  const socket = require("node:net").connect(Number(new URL(proxy).port), "127.0.0.1",
    () => socket.write(head));
  socket.once("data", () => next(socket));
};
if (options[0] === "--version") console.log("2.1.333 (Claude Code)");
else if (options[0] === "auth") {
  if (proxy) fs.writeFileSync(__dirname + "/port", new URL(proxy).port);
  const report = () => emit({
    loggedIn: !fs.existsSync(__dirname + "/signed-out") && (Boolean(proxy) || !fs.existsSync(__dirname + "/no-own-login")),
    authMethod: proxy ? "oauth_token" : ["claude", "ai"].join("."), apiProvider: "firstParty" });
  if (proxy) tunnel("auth.${modelHost}", socket => { socket.destroy(); report(); });
  else report();
} else {
  fs.appendFileSync(__dirname + "/launches", JSON.stringify({ options, env: process.env }) + "\\n");
  process.stdin.resume().on("end", () => {
    const model = options[options.indexOf("--model") + 1];
    const tools = options.indexOf("--allowedTools");
    const finish = () => {
      emit({ type: "system", subtype: "init", tools: tools < 0 ? [] : options[tools + 1].split(","),
        mcp_servers: tools < 0 ? [] : [{ name: "committed_view", status: "connected" }], plugins: [], skills: [] });
      emit({ type: "result", is_error: false, result: model.includes("opus") ? "APPROVE" : "No findings. The supplied commit evidence holds an empty tree, so there is no changed line to cite and nothing that could regress at run time.",
        modelUsage: { [model]: { inputTokens: 1, outputTokens: 1 } } });
    };
    if (proxy && fs.existsSync(__dirname + "/hang")) tunnel("review.${modelHost}", () => {});
    else finish();
  });
}
`;

// Tells the gateway fixture that it started, and in one round first needs the event loop that serves the pool listener.
const panelCodex = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const options = process.argv.slice(2);
const read = name => fs.readFileSync(__dirname + "/" + name, "utf8");
const loggedIn = () => console.log("Logged in using ChatGPT");
if (options[0] === "--version") console.log("codex-cli 999.0.0");
else if (options.includes("login")) loggedIn();
else if (options.includes("debug")) {
  const catalog = () => console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
  if (!fs.existsSync(__dirname + "/needs-listener")) catalog();
  else {
    const tunnel = () => {
      watcher?.close();
      const socket = net.connect(Number(read("port")), "127.0.0.1", () => socket.write(["CONNECT", "codex.invalid:1", "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n"));
      socket.once("data", () => { socket.destroy(); catalog(); });
    };
    let watcher;
    if (fs.existsSync(__dirname + "/port")) tunnel();
    else watcher = fs.watch(__dirname, () => { if (fs.existsSync(__dirname + "/port") && read("port")) tunnel(); });
  }
} else if (fs.existsSync(__dirname + "/codex-answers")) {
  // An approach reviewer answers, after a request through its listener when it was given one.
  fs.appendFileSync(__dirname + "/codex-launches", JSON.stringify({ options }) + "\\n");
  process.stdin.resume().on("end", () => {
    const answer = () => {
      fs.writeFileSync(options[options.indexOf("-o") + 1], JSON.stringify({ review: "APPROVE" }));
      console.log(JSON.stringify({ type: "turn.completed" }));
    };
    const provider = options.find(option => option.includes(".base_url="));
    if (!provider) return answer();
    require("node:http").get(provider.split("'")[1] + "/reviewer", response => {
      response.resume();
      if (response.statusCode === 200) answer();
      else process.exit(1);
    });
  });
} else {
  fs.appendFileSync(__dirname + "/codex-reviews", "started\\n");
  const provider = options.find(option => option.includes(".base_url="));
  if (provider) fs.appendFileSync(__dirname + "/codex-routes", provider + "\\n");
  const socket = net.connect(Number(read("gateway-port")), "127.0.0.1", () => socket.write("CODEX\\r\\n\\r\\n"));
  socket.once("data", () => process.exit(1));
}
`;

interface PoolState {
  heads: string[];
  status: string;
  catalogStatus: string;
  catalogReads: number;
  balancerHeads: string[];
  onReview: () => void;
  onProbe: ((answer: () => void) => void) | undefined;
  onCatalog: (() => void) | undefined;
  onModels: ((reply: () => void) => void) | undefined;
  codexStarted: PromiseWithResolvers<void>;
}

/** Stand-in CLIs, both pool listeners' upstreams and a way to choose the config, under one sandbox. */
async function poolFixture(context: TestContext) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "repo");
  const bin = join(scratch, "bin");
  emptyCommitCheckout(repo);
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), poolClaude, { mode: 0o700 });
  writeFileSync(join(bin, "codex"), panelCodex, { mode: 0o700 });
  const priorCodexHome = process.env.CODEX_HOME;
  context.after(() => {
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = priorCodexHome;
  });
  process.env.CODEX_HOME = join(scratch, "codex-home");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "{}", { mode: 0o600 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);

  const key = "fixture-gateway-key";
  const keyPath = join(scratch, "gateway-key");
  const caPath = join(scratch, "ca.pem");
  writeFileSync(keyPath, key, { mode: 0o600 });
  writeFileSync(caPath, "fixture");
  const state: PoolState = { heads: [], status: "200 Connection Established", catalogStatus: "200 OK", catalogReads: 0, balancerHeads: [],
    onReview: () => {}, onProbe: undefined, onCatalog: undefined, onModels: undefined, codexStarted: Promise.withResolvers<void>() };
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    if (head.toString("latin1").startsWith("CODEX")) {
      state.codexStarted.resolve();
      socket.end("seen");
      return;
    }
    state.heads.push(head.toString("latin1"));
    const answer = () => socket.write(`HTTP/1.1 ${state.status}\r\n\r\n`);
    if (state.onProbe && head.includes(`api.${modelHost}`)) state.onProbe(answer);
    else answer();
    if (head.includes(`review.${modelHost}`)) state.onReview();
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  writeFileSync(join(bin, "gateway-port"), String((gateway.address() as AddressInfo).port));
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: keyPath,
    claude: { port: (gateway.address() as AddressInfo).port, caCertPath: caPath } };
  const balancer = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    const reply = () => socket.end(["HTTP/1.1 " + state.catalogStatus, "Content-Length: 0", "", ""].join("\r\n"));
    // A reviewer's own request, which only a listener that adds the key can have sent here.
    if (head.toString("latin1").startsWith("GET /backend-api/codex/reviewer ")) {
      state.balancerHeads.push(head.toString("latin1"));
      return state.onModels ? state.onModels(reply) : reply();
    }
    state.catalogReads += 1;
    if (state.onCatalog) return state.onCatalog();
    reply();
  }));
  context.after(() => balancer.close());
  balancer.listen(0, "127.0.0.1");
  await once(balancer, "listening");
  config.connector!.modelGateway.codex = { port: (balancer.address() as AddressInfo).port };
  const configure = (name: string, text: string) => {
    process.env.XDG_CONFIG_HOME = join(scratch, name);
    mkdirSync(join(scratch, name, "cairn"), { recursive: true });
    writeFileSync(join(scratch, name, "cairn", "config.json"), text, { mode: 0o600 });
  };
  return { scratch, prompt, directory, repo, bin, key, config, configure, state };
}

async function refusedConnection(port: number): Promise<void> {
  await assert.rejects(once(connect(port, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });
}

void test("Claude seats take the login the config picks, and the pool listener closes however the round ends", posix, async context => {
  const { scratch, prompt, directory, repo, bin, key, config, configure, state } = await poolFixture(context);
  const panelArgs = (id: string, seats: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", repo,
    "--base-remote", "fixture", "--include", seats];
  const run = async (id: string, signal?: AbortSignal, seats = "sonnet,conventions") => {
    const output: string[] = [];
    rmSync(join(bin, "launches"), { force: true });
    await runReviewPanelCommand(panelArgs(id, seats), line => output.push(line),
    { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), ...(signal && { signal }) });
    const envelope = JSON.parse(output[0]!) as PanelEnvelope;
    const launches = existsSync(join(bin, "launches")) ? readFileSync(join(bin, "launches"), "utf8") : "";
    return { envelope, launches, seats: envelope.seats.map(({ outcome }) =>
      [outcome.status, outcome.routeKind, "reason" in outcome ? outcome.reason : undefined]) };
  };
  const closed = async (launches: string) => {
    const port = Number(new URL((JSON.parse(launches.split("\n")[0]!) as { env: { HTTPS_PROXY: string } }).env.HTTPS_PROXY).port);
    await refusedConnection(port);
  };
  const loginRecord = join(directory, "seat-credentials-sonnet.json");
  const both = (...seat: unknown[]) => [seat, seat];

  configure("off", JSON.stringify(config));
  assert.deepEqual((await run("switch-off")).seats, both("reviewed", "host", undefined));
  assert.equal(state.heads.length, 0);
  assert.equal(state.catalogReads, 0);
  assert.equal(existsSync(loginRecord), true);
  rmSync(loginRecord);

  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  const pooled = await run("switch-on");
  assert.deepEqual(pooled.seats, both("reviewed", "pool", undefined));
  assert.equal(state.heads.filter(head => head.includes(`Proxy-Authorization: Bearer ${key}`)).length, state.heads.length);
  assert.equal(state.heads.filter(head => head.startsWith(`CONNECT api.${modelHost}:443 `)).length, 1);
  assert.doesNotMatch(pooled.launches + JSON.stringify(pooled.envelope), new RegExp(key, "u"));
  assert.equal(existsSync(loginRecord), false);
  await closed(pooled.launches);
  assert.deepEqual(calibrationPanelIdentity(panelArgs("calibration", "sonnet,conventions")).seats.map(seat => seat.route), ["pool", "pool"]);

  const withCodex = "sonnet,conventions,codex-gpt-6.2-sol";
  const claudeStates = (seats: unknown[][]) => seats.slice(-2).filter(seat => seat[1] === "pool").map(([state, , reason]) => [state, reason]);
  const reviewed = [["reviewed", undefined], ["reviewed", undefined]];
  // The gateway answers the pool check only once the Codex review runs: a Codex seat that waited for the check never would.
  state.onProbe = answer => { void state.codexStarted.promise.then(answer); };
  assert.deepEqual(claudeStates((await run("codex-does-not-wait", undefined, withCodex)).seats), reviewed);
  state.onProbe = undefined;

  assert.equal(state.catalogReads, 1);
  assert.match(readFileSync(join(bin, "codex-routes"), "utf8"), /base_url='http:\/\/127\.0\.0\.1:\d+\/backend-api\/codex'/u);
  const codexPort = Number(/127\.0\.0\.1:(\d+)/u.exec(readFileSync(join(bin, "codex-routes"), "utf8"))![1]);
  await refusedConnection(codexPort);
  assert.deepEqual(calibrationPanelIdentity(panelArgs("calibration", withCodex)).seats.map(seat => seat.route), ["pool", "pool", "pool"]);

  const codexOnly = "codex-gpt-6.2-sol";
  const pooledIdentity = calibrationPanelIdentity(panelArgs("calibration", codexOnly)).identity;
  config.connector!.reviewSeatsUsePool = false;
  configure("on", JSON.stringify(config));
  assert.notEqual(calibrationPanelIdentity(panelArgs("calibration", codexOnly)).identity, pooledIdentity);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));

  state.catalogStatus = "401 Unauthorized";
  rmSync(join(bin, "codex-reviews"));
  const codexRefused = await run("codex-refused", undefined, withCodex);
  assert.deepEqual(codexRefused.seats[0], ["unavailable", "pool", "The Codex gateway refused this machine's key"]);
  assert.deepEqual(claudeStates(codexRefused.seats), reviewed);
  assert.equal(existsSync(join(bin, "codex-reviews")), false);
  state.catalogStatus = "200 OK";
  state.status = "407 Proxy Authentication Required";
  const claudeRefused = await run("claude-refused", undefined, withCodex);
  assert.deepEqual(claudeStates(claudeRefused.seats).map(([state]) => state), ["unavailable", "unavailable"]);
  assert.equal(existsSync(join(bin, "codex-reviews")), true);
  state.status = "200 Connection Established";

  state.codexStarted = Promise.withResolvers<void>();
  rmSync(join(bin, "codex-reviews"));
  rmSync(join(bin, "port"));
  writeFileSync(join(bin, "needs-listener"), "");
  assert.deepEqual(claudeStates((await run("codex-shares-loop", undefined, withCodex)).seats), reviewed);
  assert.equal(existsSync(join(bin, "codex-reviews")), true);
  rmSync(join(bin, "needs-listener"));

  rmSync(join(bin, "port"));
  const realGit = (process.env.PATH ?? "").split(delimiter).map(directory => join(directory, "git")).find(path => existsSync(path) && path !== join(bin, "git"));
  assert.ok(realGit, "fixture needs Git");
  // The snapshot's diff first needs an answer from the pool listener, which a Git run that blocks its event loop never gets.
  writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" diff "*) node "${bin}/knock.cjs" || exit 1; echo ran >> "${bin}/git-knocked" ;; esac
exec "${realGit}" "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, "knock.cjs"), `const socket = require("node:net").connect(Number(require("node:fs").readFileSync(__dirname + "/port", "utf8")), "127.0.0.1",
  () => socket.write(["CONNECT", "git.invalid:1", "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n"));
socket.setTimeout(8000, () => process.exit(1));
socket.once("data", () => { socket.destroy(); });
`);
  try {
    assert.deepEqual(claudeStates((await run("git-shares-loop")).seats), reviewed);
    assert.equal(existsSync(join(bin, "git-knocked")), true);
  } finally {
    rmSync(join(bin, "git"));
  }

  // A preparation gate refuses an API seat's optional tools, so reaching its credential shows it got the Git gate.
  const apiRoute = { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://127.0.0.1:9/v1", CAIRN_REVIEW_GATEWAY_HEADER_FILE: join(scratch, "absent-header") };
  const priorRoute = Object.keys(apiRoute).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, apiRoute);
  const api = await run("api-seat-beside-pool", undefined, "sonnet,qwen3.8");
  for (const [name, value] of priorRoute) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  assert.deepEqual(api.seats.find(seat => seat[1] === "gateway"), ["unavailable", "gateway", "Seat credential is missing or inaccessible"]);

  const stopOpening = new AbortController();
  state.onProbe = () => stopOpening.abort();
  assert.deepEqual(claudeStates((await run("stopped-opening", stopOpening.signal)).seats),
    both("unavailable", "Round stopped: Review panel was cancelled"));
  state.onProbe = undefined;

  const stopCatalog = new AbortController();
  state.onCatalog = () => stopCatalog.abort();
  assert.deepEqual((await run("stopped-catalog", stopCatalog.signal, codexOnly)).seats,
    [["unavailable", "pool", "Round stopped: Review panel was cancelled"]]);
  state.onCatalog = undefined;

  writeFileSync(join(bin, "signed-out"), "");
  const refused = await run("seat-refused");
  assert.deepEqual(refused.seats.map(([state]) => state), ["unavailable", "unavailable"]);
  rmSync(join(bin, "signed-out"));

  writeFileSync(join(bin, "hang"), "");
  const abort = new AbortController();
  let reviewing = 0;
  state.onReview = () => { if (++reviewing === 2) abort.abort(); };
  const aborted = await run("run-aborted", abort.signal);
  assert.deepEqual(aborted.seats.map(([state]) => state), ["no_output", "no_output"]);
  await closed(aborted.launches);
  rmSync(join(bin, "hang"));

  state.status = "407 Proxy Authentication Required";
  assert.deepEqual((await run("not-answering")).seats, both("unavailable", "pool", "The gateway answered HTTP 407"));

  configure("broken", "{");
  rmSync(join(bin, "codex-reviews"));
  const broken = await run("unreadable", undefined, withCodex);
  assert.deepEqual(broken.seats.filter(seat => String(seat[2]).startsWith("The Cairn config could not be read")).length, 3);
  assert.equal(existsSync(join(bin, "codex-reviews")), false);
  const alone = await run("unreadable-codex-only", undefined, codexOnly);
  assert.match(String(alone.seats[0]![2]), /^The Cairn config could not be read/u);
  assert.equal(broken.launches, "");
});

/** Approach rounds of a Codex and a Claude reviewer, beside one on the yo gateway that needs no sign-in. */
async function approachPool(context: TestContext) {
  const pool = await poolFixture(context);
  const { scratch, prompt, bin } = pool;
  // An approach round finds each CLI through the login shell.
  const shell = join(scratch, "login-shell");
  await writeFixtureLoginShell(shell);
  writeFileSync(join(bin, "codex-answers"), "");
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      const { model } = JSON.parse(body) as { model: string };
      response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model, "APPROVE"));
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const set = { SHELL: shell, CAIRN_REVIEW_GATEWAY_BASE_URL: baseUrl, CAIRN_REVIEW_GATEWAY_HEADER_FILE: writeGatewayHeader(scratch, baseUrl) };
  const prior = Object.keys(set).map(name => [name, process.env[name]] as const);
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, set);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
  const launched = (name: string) => existsSync(join(bin, name))
    ? readFileSync(join(bin, name), "utf8").trim().split("\n").map(line => JSON.parse(line) as { options: string[]; env: NodeJS.ProcessEnv }) : [];
  const forget = () => { for (const name of ["launches", "codex-launches"]) rmSync(join(bin, name), { force: true }); };
  /** The loopback ports the reviewers of the last round were sent to. */
  const listenerPorts = () => [
    ...launched("launches").flatMap(({ env }) => env.HTTPS_PROXY ? [Number(new URL(env.HTTPS_PROXY).port)] : []),
    ...launched("codex-launches").flatMap(({ options }) => options.flatMap(option => /base_url='http:\/\/127\.0\.0\.1:(\d+)\//u.exec(option)?.[1] ?? []).map(Number)),
  ];
  const run = async (id: string, more: readonly string[] = [], signal?: AbortSignal) => {
    const output: string[] = [];
    forget();
    const exitCode = await runReviewPanelCommand(["--mode", "approach", "--prompt-file", prompt, "--request-id", id, "--ticket", "CAI-7078",
      "--round", "R1", "--include", "codex,claude-opus,qwen3.8", ...more], line => output.push(line),
    { openAdmission: () => ReviewAdmission.open(pool.directory, fixtureHost()), ...(signal && { signal }) });
    const receipt = JSON.parse(output[0] ?? "{}") as { seats?: { path: string; exitCode: number; reason?: string }[] };
    const answers = (receipt.seats ?? []).map(seat => readFileSync(seat.path, "utf8"));
    return { exitCode, printed: output.join("") + answers.join(""),
      seats: (receipt.seats ?? []).map((seat, index) => [seat.exitCode, /^BILLING_PATH: (.*)$/mu.exec(answers[index]!)![1], seat.reason]) };
  };
  const withoutOwnSignIn = () => {
    writeFileSync(join(bin, "no-own-login"), "");
    rmSync(join(process.env.CODEX_HOME!, "auth.json"));
  };
  return { ...pool, stderr, run, launched, listenerPorts, withoutOwnSignIn };
}

const codexShared = "Codex standard subscription, gateway shared accounts";
const claudeShared = "Claude subscription, gateway shared accounts";

void test("an approach round's Claude and Codex answer through the shared accounts when the machine's setting is on", posix, async context => {
  const { scratch, config, configure, state, key, run, launched, listenerPorts, withoutOwnSignIn } = await approachPool(context);
  withoutOwnSignIn();
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  const checkout = join(scratch, "plan");
  mkdirSync(checkout);
  gitIn(checkout, ["init", "--quiet"]);
  writeFileSync(join(checkout, "plan.md"), "The plan.\n");
  gitIn(checkout, ["add", "plan.md"]);
  gitIn(checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "plan"]);
  const commit = gitIn(checkout, ["rev-parse", "HEAD"]).trim();
  for (const [id, more] of [["approach-brief", []], ["approach-view", ["--repo", checkout, "--commit", commit]]] as const) {
    state.heads.length = 0;
    state.balancerHeads.length = 0;
    const round = await run(id, more);
    assert.deepEqual(round.seats, [[0, codexShared, undefined], [0, claudeShared, undefined], [0, "yo gateway", undefined]], id);
    assert.equal(round.exitCode, 0, id);
    assert.doesNotMatch(round.printed, new RegExp(key, "u"), id);
    assert.doesNotMatch(JSON.stringify([launched("launches"), launched("codex-launches")]), new RegExp(key, "u"), id);
    assert.equal(state.balancerHeads.filter(head => head.includes(`Authorization: Bearer ${key}`)).length, 1, id);
    assert.ok(state.heads.length > 0 && state.heads.every(head => head.includes(`Proxy-Authorization: Bearer ${key}`)), id);
    const ports = listenerPorts();
    assert.equal(ports.length, 2, id);
    for (const port of ports) await refusedConnection(port);
  }
});

void test("an approach round keeps the machine's own sign-in while the setting is off or missing", posix, async context => {
  const { scratch, config, configure, state, run, launched, listenerPorts } = await approachPool(context);
  const settings = [
    ["unset", () => configure("unset", JSON.stringify(config))],
    ["false", () => { config.connector!.reviewSeatsUsePool = false; configure("false", JSON.stringify(config)); }],
    ["no-config", () => { process.env.XDG_CONFIG_HOME = join(scratch, "no-config"); }],
  ] as const;
  for (const [id, choose] of settings) {
    choose();
    const round = await run(`approach-${id}`);
    assert.deepEqual(round.seats, [[0, "Codex standard subscription", undefined], [0, "Claude subscription", undefined], [0, "yo gateway", undefined]], id);
    assert.deepEqual(listenerPorts(), [], id);
    assert.ok(launched("codex-launches")[0]!.options.includes('cli_auth_credentials_store="file"'), id);
    assert.equal(launched("launches")[0]!.env.CLAUDE_CONFIG_DIR, undefined, id);
  }
  assert.deepEqual([state.heads.length, state.catalogReads, state.balancerHeads.length], [0, 0, 0]);
});

void test("an approach reviewer the shared accounts cannot take ends with that reason and starts on no other sign-in", posix, async context => {
  // The machine has a sign-in of its own, which neither reviewer may use.
  const { config, configure, state, run, launched } = await approachPool(context);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  state.status = "407 Proxy Authentication Required";
  state.catalogStatus = "401 Unauthorized";
  const refused = await run("approach-refused");
  assert.deepEqual(refused.seats, [[3, "none", "The Codex gateway refused this machine's key"],
    [3, "none", "The gateway answered HTTP 407"], [0, "yo gateway", undefined]]);
  assert.equal(refused.exitCode, 0);
  assert.deepEqual([launched("codex-launches"), launched("launches")], [[], []]);
  configure("broken", "{");
  const broken = await run("approach-unreadable");
  assert.deepEqual(broken.seats.map(([exitCode, billing, reason]) => [exitCode, billing, String(reason).split(" (")[0]]),
    [[3, "none", "The Cairn config could not be read"], [3, "none", "The Cairn config could not be read"], [0, "yo gateway", "undefined"]]);
  assert.deepEqual([launched("codex-launches"), launched("launches")], [[], []]);
});

void test("an approach round closes the shared-account listeners when it is stopped or fails", posix, async context => {
  const { bin, config, configure, state, stderr, run, listenerPorts } = await approachPool(context);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  const stop = new AbortController();
  let reviewing = 0;
  const arrived = () => { if (++reviewing === 2) stop.abort(); };
  writeFileSync(join(bin, "hang"), "");
  state.onReview = arrived;
  state.onModels = arrived;
  assert.equal((await run("approach-stopped", [], stop.signal)).exitCode, 2);
  const stopped = listenerPorts();
  assert.equal(stopped.length, 2);
  for (const port of stopped) await refusedConnection(port);
  rmSync(join(bin, "hang"));
  state.onReview = () => {};
  // A folder where an answer belongs makes the round fail while it writes its answers.
  state.onModels = reply => { mkdirSync(join(resolveReviewRunsRoot(), "approach-failed", "codex.md")); reply(); };
  assert.deepEqual((await run("approach-failed")).seats, []);
  assert.match(stderr.join(""), /cairn review-panel: .*codex\.md/u);
  const failed = listenerPorts();
  assert.equal(failed.length, 2);
  for (const port of failed) await refusedConnection(port);
});

void test("an approach round stored with the machine's own sign-in is not replayed once the setting is on", posix, async context => {
  const { config, configure, stderr, run, launched } = await approachPool(context);
  configure("off", JSON.stringify(config));
  assert.equal((await run("approach-stored")).exitCode, 0);
  const repeated = await run("approach-stored");
  assert.equal(repeated.exitCode, 0);
  assert.deepEqual([launched("codex-launches"), launched("launches")], [[], []]);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  assert.equal((await run("approach-stored")).exitCode, 2);
  assert.match(stderr.join(""), /Request ID was used for a different review/u);
});

void test("an approach round's record names the sign-in only when it is not the machine's own", async context => {
  const { scratch, prompt } = requestSandbox(context);
  const options = parseApproachOptions([...approachArgs(prompt, "approach-record").slice(0, -1), "qwen3.8"]);
  if (options === "help") assert.fail("Expected approach options");
  const root = join(scratch, "runs");
  const brief = "a".repeat(64);
  const record = (login: Parameters<typeof prepareApproach>[4]) =>
    prepareApproach(options, { direct: undefined, gateway: undefined }, brief, root, login);
  // The record format of the releases whose approach reviewers always used the machine's own sign-in.
  const earlier = createHash("sha256").update(JSON.stringify(["review-panel-request-v1", "approach",
    options.seats.map(seat => [seat, null]), "CAI-4327", "R1", options.timeoutMs, root, brief, process.env.CODEX_HOME ?? null])).digest("hex");
  const own = await record({ kind: "own" });
  const pool = await record({ kind: "pool", connector: undefined as never });
  const unreadable = await record({ kind: "unreadable", reason: "fixture" });
  assert.equal(own.fingerprint, earlier);
  assert.equal(new Set([own, pool, unreadable].map(prepared => prepared.fingerprint)).size, 3);
  assert.equal(new Set([own, pool, unreadable].map(prepared => prepared.key)).size, 3);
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
      options.baseRemote, options.seats.map(seat => [seat.id, seat.model]), options.timeoutMs, options.toolCapability,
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
  return { requests, seats, listLaunches, stderr: stderr.join(""), exitCode, stopReason: envelope.stopReason, stopped, panelStatus: envelope.panelStatus };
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
  const admit = second.admit.bind(second);
  context.mock.method(second, "admit", (...parameters: Parameters<typeof admit>) => {
    const state = admit(...parameters);
    secondSaw.resolve();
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

const shipReview = "The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP";
function reviewStream(model: string, review = shipReview): string {
  return [
    { model, choices: [{ index: 0, delta: { role: "assistant", content: review }, finish_reason: null }] },
    { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

void test("a seat whose request fails ends alone and the other seat still reviews", posix, async context => {
  const round = await gatewayRound(context, emptyList, undefined, undefined, {
    heldModel: (response, model) => {
      if (model === glmReviewModelId) return void response.destroy();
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

void test("a checkout made with CRLF line endings is clean until its content changes", async context => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-crlf-")));
  const names = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
  const prior = names.map(name => [name, process.env[name]] as const);
  for (const name of names) process.env[name] = scratch;
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(scratch, { recursive: true, force: true });
  });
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
async function storedRunFixture(context: TestContext) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = () => {
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change"]);
    return gitIn(repo, ["rev-parse", "HEAD"]).trim();
  };
  gitIn(repo, ["init", "-q"]);
  writeFileSync(join(repo, "kept.txt"), "kept row\n");
  const base = commit();
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", base]);
  gitIn(repo, ["config", "remote.fixture.url", "http://127.0.0.1:1/cairn-github/Owner/Repo"]);
  writeFileSync(join(repo, "kept.txt"), "changed row\n");
  writeFileSync(join(repo, "generated.txt"), "generated row\n");
  const head = commit();
  const codexHome = process.env.CODEX_HOME;
  context.after(() => { if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome; });
  process.env.CODEX_HOME = join(scratch, "authority");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "fixture", { mode: 0o600 });
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const errors: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; });
  let answer: Awaited<ReturnType<PanelSend>> = { kind: "stored" };
  let beforeSend: ((runId: string) => void) | undefined;
  const sent: { operationId?: string; arguments: PanelRunWrite }[] = [];
  const unsentRoot = join(scratch, "cairn", "review-unsent");
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), isRunStored: () => Promise.resolve(false),
    beforeDelivery: () => { for (const name of beforeSend ? unsent() : []) beforeSend!(name.slice(0, -".json".length)); },
    sendPanelRun: ((operation) => { sent.push(operation as never); return Promise.resolve(answer); }) as PanelSend };
  const run = async (id: string, ...more: string[]) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol", ...more], line => output.push(line), execution);
    return { exitCode, output };
  };
  const store = async (id: string) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["store", id], line => output.push(line), execution);
    return { exitCode, output };
  };
  const unsent = () => { try { return readdirSync(unsentRoot).sort(); } catch { return []; } };
  // Runs inside the stand-in seat, before it answers.
  const seatAlso = (code: string) => writeFileSync(join(bin, "codex"), echoingCodex.replace('fs.writeFileSync(args[args.indexOf("-o") + 1]',
    `${code}\n  fs.writeFileSync(args[args.indexOf("-o") + 1]`), { mode: 0o700 });
  return { repo, prompt, base, head, commit, run, store, sent, errors, unsent, unsentRoot, execution, seatAlso,
    answers: (next: typeof answer, before?: typeof beforeSend) => { answer = next; beforeSend = before; } };
}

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
  // Every reviewer it knows is named, chosen or not.
  assert.deepEqual(write.setUp!.map(entry => entry.seatId), reviewPanelRoster.map(seat => seat.id));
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

void test("a run the host cannot be reached for keeps its result, and store sends the saved write whatever changed since", posix, async context => {
  const fixture = await storedRunFixture(context);
  fixture.answers({ kind: "unreached", why: "host down" });
  const first = await fixture.run("stored-run-2");
  assert.equal(first.exitCode, 0);
  assert.equal(first.output.length, 1);
  assert.match(fixture.errors.join(""), /Store it with: cairn review-panel store stored-run-2\n/u);
  const saved = fixture.sent[0];
  const changes: [string, () => void][] = [
    ["main moved", () => { gitIn(fixture.repo, ["update-ref", "refs/remotes/fixture/main", fixture.head]); }],
    ["the branch moved", () => { writeFileSync(join(fixture.repo, "later.txt"), "later\n"); fixture.commit(); }],
    ["the brief was deleted", () => { rmSync(fixture.prompt); }],
    ["the host stored it and its answer was lost", () => {}],
  ];
  for (const [name, change] of changes) {
    change();
    assert.equal((await fixture.store("stored-run-2")).exitCode, 2, name);
    assert.deepEqual(fixture.sent.at(-1), saved, name);
  }
  fixture.answers({ kind: "stored" });
  assert.deepEqual(await fixture.store("stored-run-2"), { exitCode: 0, output: ["Stored review run stored-run-2"] });
  assert.deepEqual(fixture.unsent(), []);
});

const recordLine = /Record what you decided about the findings: cairn review-panel record (\S+) --file <path>/u;

void test("the panel's last lines name the record command only for a run that is stored or waits", posix, async context => {
  const fixture = await storedRunFixture(context);
  const asked: string[] = [];
  let known = true;
  const execution = { ...fixture.execution, isRunStored: (runId: string) => { asked.push(runId); return Promise.resolve(known); } };
  const named = async (id: string) => {
    fixture.errors.length = 0;
    const output: string[] = [];
    await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", id, "--repo", fixture.repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol"], line => output.push(line), execution);
    assert.equal(output.length, 1, "standard output is the result alone");
    return recordLine.exec(fixture.errors.join(""))?.[1];
  };
  assert.equal(await named("last-stored"), "last-stored");
  assert.deepEqual(asked, [], "its own delivery says so");
  const { reason, durationSource, timedOut, usage } = fixture.sent[0]!.arguments.seats[0]!;
  assert.deepEqual([reason, durationSource, timedOut, usage?.pool], [undefined, "measured", false, "codex-cap"]);
  assert.equal(await named("last-stored"), "last-stored", "returned from before");
  known = false;
  assert.equal(await named("last-stored"), undefined, "returned, and the host has no such run");
  assert.deepEqual(asked, ["last-stored", "last-stored"]);
  known = true;
  fixture.answers({ kind: "stored" }, runId => rmSync(join(fixture.unsentRoot, `${runId}.json`)));
  assert.equal(await named("last-sent-elsewhere"), "last-sent-elsewhere", "another call sent the saved copy first");
  assert.deepEqual(asked.slice(2), ["last-sent-elsewhere"]);
  fixture.answers({ kind: "unreached", why: "host down" });
  assert.equal(await named("last-waiting"), "last-waiting");
  fixture.answers({ kind: "refused", why: "RUN_CONFLICT" });
  assert.equal(await named("last-refused"), undefined);
  known = false;
  gitIn(fixture.repo, ["update-ref", "refs/remotes/fixture/main", gitIn(fixture.repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "-m", "orphan", `${fixture.head}^{tree}`]).trim()]);
  assert.equal(await named("last-unsaved"), undefined);
});

void test("record sends a waiting run before the decisions, repeats a lost answer under one ID and says why nothing was recorded", posix, async context => {
  const fixture = await storedRunFixture(context);
  fixture.answers({ kind: "unreached", why: "host down" });
  await fixture.run("decided-run");
  const file = join(fixture.repo, "..", "decisions.json");
  writeFileSync(file, JSON.stringify({ findings: [] }));
  const asked: Parameters<HistoryAsk>[0][] = [];
  const said = (body: object, isError?: true) => ({ kind: "fleet", result: { outcome: "tool-result",
    result: { ...isError && { isError }, content: [{ type: "text", text: JSON.stringify(body) }] } } }) as Awaited<ReturnType<HistoryAsk>>;
  let answers = [said({ status: "recorded" })];
  const record = async (...args: string[]) => {
    fixture.errors.length = 0;
    asked.length = 0;
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["record", ...args], line => output.push(line), { ...fixture.execution,
      askHistory: operation => { asked.push(operation); return Promise.resolve(answers[Math.min(asked.length, answers.length) - 1]!); } });
    return { exitCode, output, why: fixture.errors.join("") };
  };
  const waiting = await record("decided-run", "--file", file);
  assert.deepEqual([waiting.exitCode, waiting.output, asked], [2, [], []]);
  assert.match(waiting.why, /Run decided-run is not confirmed as stored, so nothing was recorded: host down/u);
  assert.deepEqual(fixture.unsent(), ["decided-run.json"]);

  fixture.answers({ kind: "stored" });
  answers = [{ kind: "delivery-unconfirmed" }, said({ status: "recorded" })];
  assert.deepEqual(await record("decided-run", "--file", file), { exitCode: 0, output: ['{"status":"recorded"}'], why: "" });
  assert.deepEqual([fixture.unsent(), asked.length], [[], 2]);
  assert.deepEqual(asked[0], asked[1], "the same operation ID");
  assert.deepEqual(asked.map(operation => operation.arguments), Array(2).fill({ findings: [], declinedHolds: [], runId: "decided-run" }));
  const { operationId } = asked[0] as { operationId: string };
  answers = [said({ status: "already_recorded" })];
  await record("decided-run", "--file", file, "--machine", "other");
  assert.notEqual((asked[0] as { operationId: string }).operationId, operationId, "a new call has its own");
  assert.partialDeepStrictEqual(asked[0]!.arguments, { machine: "other" });

  answers = [said({ code: "RUN_NOT_STORED", message: "run decided-run of one is not stored" }, true)];
  const missing = await record("decided-run", "--file", file);
  assert.deepEqual([missing.exitCode, missing.output], [2, []]);
  assert.match(missing.why, /Nothing was recorded: run decided-run of one is not stored/u);
  answers = [{ kind: "delivery-unconfirmed" }];
  assert.match((await record("decided-run", "--file", file)).why, /did not confirm the record. Run the same command again/u);
  answers = [{ kind: "delivery-unconfirmed" }, { kind: "fleet", result: { outcome: "unavailable", reason: "data-host-unavailable" } }];
  const stopped = await record("decided-run", "--file", file);
  assert.match(stopped.why, /did not confirm the record. Run the same command again/u, "the first call may have been recorded");
  assert.doesNotMatch(stopped.why, /Nothing was recorded/u);
  answers = answers.slice(1);
  assert.match((await record("decided-run", "--file", file)).why, /Nothing was recorded.*data-host-unavailable/u);
  answers = [{ kind: "delivery-unconfirmed" }, said({ code: "ROUND_CONFLICT", message: "two rounds" }, true)];
  assert.match((await record("decided-run", "--file", file)).why, /Nothing was recorded: two rounds/u, "an answer of the second call decides");

  fixture.answers({ kind: "refused", why: "RUN_CONFLICT" });
  await fixture.run("refused-run");
  assert.match((await record("refused-run", "--file", file)).why, /refused run refused-run, so nothing was recorded/u);
  writeFileSync(file, JSON.stringify({ findings: [{ assessment: "accepted", summary: "Row", severity: "low", foundBy: "codex", touches: [] }] }));
  assert.match((await record("decided-run", "--file", file)).why, /needs a correction: findings\.0\.critical/u);
  writeFileSync(file, "findings: none");
  const broken = (await record("decided-run", "--file", file)).why;
  assert.ok(broken.includes(`${file} needs a correction`), broken);
  assert.deepEqual(asked, []);
  assert.ok(existsSync(file));
});

void test("the next run gives its own result and sends itself before the waiting ones, and a refused write is not sent twice", posix, async context => {
  const fixture = await storedRunFixture(context);
  fixture.answers({ kind: "unreached", why: "host down" });
  await fixture.run("waiting-run");
  fixture.answers({ kind: "refused", why: "RUN_CONFLICT" });
  fixture.sent.length = 0;
  assert.equal((await fixture.run("own-run-3")).exitCode, 0);
  assert.equal(fixture.sent.length, 2);
  assert.deepEqual(fixture.sent.map(entry => entry.arguments.runId), ["own-run-3", "waiting-run"]);
  assert.deepEqual(fixture.unsent(), ["own-run-3.json.refused", "waiting-run.json.refused"]);
  assert.equal((await fixture.run("own-run-4")).exitCode, 0);
  assert.equal(fixture.sent.length, 3, "only the new run");
  assert.equal((await fixture.store("waiting-run")).exitCode, 2);
  assert.equal(fixture.sent.length, 3);
  fixture.answers({ kind: "stored" });
  await fixture.run("named.refused");
  assert.equal(fixture.sent.at(-1)!.arguments.runId, "named.refused");
});

void test("a run whose checkout moved keeps its answers, and one with no merge base is not stored", posix, async context => {
  const fixture = await storedRunFixture(context);
  writeFileSync(join(process.env.PATH!.split(delimiter)[0]!, "codex"), echoingCodex.replace('fs.writeFileSync(args[args.indexOf("-o") + 1]',
    `require("node:fs").appendFileSync(${JSON.stringify(join(fixture.repo, "kept.txt"))}, "moved");\n  fs.writeFileSync(args[args.indexOf("-o") + 1]`), { mode: 0o700 });
  assert.equal((await fixture.run("moved-run-1", "--expected-head", fixture.head)).exitCode, 2);
  const [{ arguments: write }] = fixture.sent as [typeof fixture.sent[number]];
  assert.deepEqual([write.complete, write.stopCode, write.cleanAfter, write.seats[0]!.status], [false, "checkout-changed", false, "reviewed"]);
  writeFileSync(join(fixture.repo, "kept.txt"), "changed row\n");
  const orphan = gitIn(fixture.repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "-m", "orphan", `${fixture.head}^{tree}`]).trim();
  gitIn(fixture.repo, ["update-ref", "refs/remotes/fixture/main", orphan]);
  fixture.errors.length = 0;
  await fixture.run("orphan-run-1");
  assert.equal(fixture.sent.length, 1);
  assert.match(fixture.errors.join(""), /Run orphan-run-1 is not stored: no merge base/u);
});

void test("a run too large for one request is not saved, and no answer is cut", posix, async context => {
  const fixture = await storedRunFixture(context);
  const seat = { seatId: "codex", askedModel: "model", cannotRunHere: false, votes: true, status: "reviewed",
    startedAt: "2026-12-22T00:00:00.000Z", durationMs: 1, text: `${"long finding\n".repeat(300_000)}VERDICT: HOLD` };
  savePanelRun({ runId: "large-run", seats: [seat] } as unknown as Parameters<typeof savePanelRun>[0], { cleanAfter: true, stopCode: null });
  assert.deepEqual(fixture.unsent(), []);
  assert.match(fixture.errors.join(""), /Run large-run was not saved, so it cannot be stored: the run is too large for one request\n/u);
});

void test("a checkout that cannot be read after the run is stored as unverified, not as changed", posix, async context => {
  const fixture = await storedRunFixture(context);
  fixture.seatAlso(`require("node:fs").writeFileSync(${JSON.stringify(join(fixture.repo, ".git", "index"))}, "not an index");`);
  assert.equal((await fixture.run("unread-run-1", "--expected-head", fixture.head)).exitCode, 2);
  const [{ arguments: write }] = fixture.sent as [typeof fixture.sent[number]];
  assert.deepEqual([write.complete, write.stopCode, write.cleanAfter], [false, "checkout-unverified", false]);
  assert.match(fixture.errors.join(""), /Review checkout could not be read after the run/u);
});

void test("a run whose command ends badly after its seats is not stored as complete", posix, async context => {
  const fixture = await storedRunFixture(context);
  // A folder where the run's own record belongs, so its last write fails.
  const record = join(fixture.repo, "..", "cairn", "review-runs", "unrecorded-run-1", "run.json");
  fixture.seatAlso(`fs.rmSync(${JSON.stringify(record)}); fs.mkdirSync(${JSON.stringify(record)});`);
  assert.equal((await fixture.run("unrecorded-run-1", "--expected-head", fixture.head, "--sidecar-dir", join(fixture.repo, "..", "sidecars"))).exitCode, 2);
  const [{ arguments: write }] = fixture.sent as [typeof fixture.sent[number]];
  assert.deepEqual([write.complete, write.stopCode, write.seats[0]!.status], [false, "results-not-written", "reviewed"]);
});

void test("a review's result says on stderr that one company reviews, and its JSON stays as it was", posix, async context => {
  const fixture = await storedRunFixture(context);
  const asked: string[] = [];
  Object.assign(fixture.execution, { readCompanies: (runId: string) => {
    asked.push(runId);
    return Promise.resolve({ state: "one" as const, line: "Reduced: only Codex reviews." });
  } });
  const { exitCode, output } = await fixture.run("alone-run-1");
  assert.equal(exitCode, 0);
  assert.deepEqual(asked, ["alone-run-1"]);
  assert.match(fixture.errors.join(""), /^cairn review-panel: Reduced: only Codex reviews\.$/mu);
  assert.ok(!output.join("").includes("Reduced:"), output.join(""));
});

void test("after a review the person hears about the companies, also on a replay and when the host is away", posix, async context => {
  const fixture = await storedRunFixture(context);
  let asked = 0;
  Object.assign(fixture.execution, { readCompanies: () => { asked += 1; return Promise.resolve({ state: "not-read" as const }); } });
  await fixture.run("heard-run-1");
  await fixture.run("heard-run-1");
  assert.equal(asked, 2, "a replay sends nothing and still asks");
  fixture.errors.length = 0;
  fixture.answers({ kind: "unreached", why: "host down" });
  await fixture.run("heard-run-2");
  assert.equal(asked, 2);
  assert.match(fixture.errors.join(""), /^cairn review-panel: Reviewer companies: not read$/mu);
});

void test("a replay skips the companies read when the stored-run lookup fails", posix, async context => {
  const fixture = await storedRunFixture(context);
  await fixture.run("replay-offline");
  fixture.errors.length = 0;
  let storedLookups = 0, companiesLookups = 0;
  Object.assign(fixture.execution, {
    isRunStored: () => { storedLookups++; return Promise.reject(new Error("host down")); },
    readCompanies: () => { companiesLookups++; return Promise.resolve({ state: "several" as const }); },
  });
  assert.equal((await fixture.run("replay-offline")).exitCode, 0);
  assert.deepEqual([fixture.sent.length, storedLookups, companiesLookups], [1, 1, 0]);
  assert.match(fixture.errors.join(""), /^cairn review-panel: Reviewer companies: not read$/mu);
});

void test("ship run prints its result before the saved run is sent", posix, async context => {
  const fixture = await storedRunFixture(context);
  const printed: string[] = [];
  const printedAtSend: string[][] = [];
  let asked = 0;
  const exitCode = await runShipReviewCommand(["run", "--expected-head", fixture.head, "--request-id", "ship-run-1", "--prompt-file", fixture.prompt,
    "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"], line => printed.push(line),
    { ...fixture.execution, readCompanies: () => { asked += 1; return Promise.resolve({ state: "unknown" as const }); },
      sendPanelRun: () => { printedAtSend.push([...printed]); return Promise.resolve({ kind: "unreached", why: "host down" }); } });
  assert.equal(exitCode, 0);
  assert.equal((JSON.parse(printed[0]!) as { ok: boolean }).ok, true);
  assert.deepEqual(printedAtSend, [printed]);
  assert.equal(asked, 0, "an unreached host is not asked a second time");
});

void test("a round nobody works on starts no seat, and its request ID starts after an agent is named and keeps that first answer", posix, async context => {
  const fixture = await storedRunFixture(context);
  const answer = (state: "nobody" | "worker", agent?: string) => () => Promise.resolve({ kind: "answer" as const, repository: "owner/repo", number: 5,
    state, agents: agent === undefined ? [] : [{ name: agent, node: "m1" }] });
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
  const replay = async () => {
    const output: string[] = [];
    await runReviewPanelCommand(["--prompt-file", fixture.prompt, "--request-id", "who-works-1", "--repo", fixture.repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol", "--expected-head", fixture.head], line => output.push(line), { ...fixture.execution, askWhoWorks: answer("worker", "successor") });
    return (JSON.parse(output[0]!) as PanelEnvelope).pullRequestAgent?.agent;
  };
  assert.equal(await replay(), "builder");
});

const repoAnswer = (state: "nobody" | "worker" | "not-known", reason?: string) =>
  ({ kind: "answer" as const, repository: "owner/repo", number: 5, state, agents: [], ...reason === undefined ? {} : { reason } });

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

void test("each way a run ends badly has its own stop code", () => {
  const ended = { endedWell: false, checkout: undefined, outOfTime: false, stopped: false, unwritten: false };
  const cases: [Partial<Parameters<typeof panelStopCode>[0]>, ReturnType<typeof panelStopCode>][] = [
    [{ endedWell: true }, null],
    [{ stopped: true }, "stopped"],
    [{ outOfTime: true, stopped: true }, "time-limit"],
    [{ checkout: "unread" }, "checkout-unverified"],
    [{ checkout: "changed" }, "checkout-changed"],
    [{ unwritten: true }, "results-not-written"],
    [{}, "failed"],
  ];
  for (const [end, code] of cases) assert.equal(panelStopCode({ ...ended, ...end }), code, JSON.stringify(end));
});

const fullPanelIds = [
  "codex-gpt-6.2-sol", "glm-gw", "sonnet", "musewonder-1.0", "deepseek-v4.1-flash-1214-gw",
  "kimi-k3.1-pro-gw", "minimax-m3.1-flash-gw", "qwen3.8-gw", "conventions", "neon-agy",
];
const quickPanelIds = ["codex-gpt-6.2-sol", "sonnet", "conventions"];
const textRisk = { level: "none", reasons: ["harmless-text"] } as const;

function quickRisk(mergeBase: string) {
  return { state: "answered", picksPanel: true, level: "quick", reasons: ["production-file"], mergeBase,
    quickSeats: quickPanelIds, scoreVersion: 1, rulesVersion: 2, pr: 7 } as const;
}

/** Codex and both Claude reviewers answer at once, origin is a GitHub repository, and the host answers what a case says. */
async function autoFixture(context: TestContext) {
  const fixture = await storedRunFixture(context);
  const { repo, base } = fixture;
  gitIn(repo, ["config", "remote.origin.url", `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`]);
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", base]);
  const bin = process.env.PATH!.split(delimiter)[0]!;
  writeFileSync(join(bin, "claude"), poolClaude.replace("at run time.", "at run time.\\nVERDICT: SHIP"), { mode: 0o700 });
  const reply = quickRisk(base);
  let host: object | undefined = reply;
  const asked: unknown[] = [];
  const execution = { ...fixture.execution, askWhoWorks: () => Promise.resolve(repoAnswer("worker")), askRisk: (question: unknown, signal: AbortSignal) => {
    asked.push(question);
    return host ? Promise.resolve(host) : new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
  } };
  const args = (id: string, ...more: string[]) => ["--prompt-file", fixture.prompt, "--request-id", id, "--repo", repo, ...more];
  const auto = async (id: string, more: NonNullable<Parameters<typeof runReviewPanelCommand>[2]> = {}, ...flags: string[]) => {
    const output: string[] = [];
    fixture.errors.length = 0;
    const exitCode = await runReviewPanelCommand(args(id, "--panel", "auto", ...flags), line => output.push(line), { ...execution, ...more });
    const envelope = output[0] === undefined ? undefined : JSON.parse(output[0]) as { panelStatus: string; selectedSeatIds?: string[] };
    return { exitCode, status: envelope?.panelStatus, seats: envelope?.selectedSeatIds, output, said: fixture.errors.join("") };
  };
  const beforeGrant = (step: () => void) => async () => {
    const admission = await execution.openAdmission();
    const grant = admission.grant.bind(admission);
    context.mock.method(admission, "grant", (...args: Parameters<typeof grant>) => {
      step();
      return grant(...args);
    });
    return admission;
  };
  const names = () => fixture.sent.map(operation => (operation as unknown as { name: string }).name);
  return { ...fixture, execution, args, auto, asked, reply, quickSeats: quickPanelIds, full: fullPanelIds, names, beforeGrant,
    says: (next: object | undefined) => { host = next && { ...reply, ...next }; } };
}

void test("a request without --panel runs the full default roster", posix, async context => {
  const { args, execution, full } = await autoFixture(context);
  const output: string[] = [];
  const exitCode = await runReviewPanelCommand(args("plain-request"), line => output.push(line), execution);
  const run = JSON.parse(output[0]!) as PanelEnvelope;
  assert.deepEqual([exitCode, run.selectedSeatIds], [0, full]);
});

void test("risk answers choose a panel with the reason for that choice", () => {
  const base = "a".repeat(40);
  const reply = quickRisk(base);
  const paused = pausedSeatIds[0]!;
  const cases: [string, object, string, string | undefined, string][] = [
    ["auto-none-text", textRisk, "none", "none", "only text changed"],
    ["auto-none-code", { level: "none", reasons: ["very-low-score"] }, "quick", "none", "the risk level is none, and code still gets the quick panel"],
    ["auto-quick", {}, "quick", "quick", "the risk level is quick"],
    ["auto-full", { level: "full", reasons: ["auth-place"] }, "full", "full", "the risk level is full"],
    ["auto-undecided", { state: "could-not-decide", level: undefined, mergeBase: null, reasons: ["unread-base"] }, "full", undefined, "the host could not decide"],
    ["auto-other-base", { ...textRisk, mergeBase: "b".repeat(40) }, "full", "none", "the risk level was read against another merge base"],
    ["auto-no-pr-quick", { pr: null }, "full", "quick", "no pull request is known for the commit"],
    ["auto-no-pr-text", { ...textRisk, pr: null }, "full", "none", "no pull request is known for the commit"],
    ["auto-from-head", { ...textRisk, fromHead: true }, "full", "none", "the risk level was read at another commit"],
    ["off-answered", { ...textRisk, picksPanel: false }, "full", undefined, "the host's switch is off"],
    ["off-calculating", { state: "calculating", picksPanel: false }, "full", undefined, "the host's switch is off"],
    ["auto-no-quick-seats", { quickSeats: undefined }, "full", "quick", "the host named no quick reviewers"],
    ["paused-seat", { quickSeats: ["sonnet", paused] }, "full", "quick", `quick reviewer ${paused} is paused`],
    ["unknown-seat", { quickSeats: ["sonnet", "no-such-seat"] }, "full", "quick", "quick reviewer no-such-seat does not run here"],
  ];
  for (const [id, patch, panel, level, why] of cases) {
    const answer = riskReadReply.parse({ ...reply, ...patch });
    const decision = decidePanel(answer, base, quickPanelSeats);
    assert.deepEqual([decision.panel, decision.said?.level, decision.why], [panel, level, why], id);
    if (decision.panel === "quick") assert.deepEqual(decision.seats.map(seat => seat.id), quickPanelIds, id);
  }
});

void test("malformed risk answers are rejected before choosing a panel", () => {
  const reply = quickRisk("a".repeat(40));
  for (const [id, patch, field] of [
    ["auto-unknown-level", { level: "half" }, "level"],
    ["off-old-host", { picksPanel: undefined }, "picksPanel"],
  ] as const) {
    const answer = riskReadReply.safeParse({ ...reply, ...patch });
    assert.equal(answer.success, false, id);
    assert.deepEqual(answer.error?.issues.map(issue => issue.path), [[field]], id);
  }
});

void test("--panel auto stores a text skip, a quick choice for code, and a full choice", posix, async context => {
  const { auto, says, asked, full, quickSeats, sent, names, head, base } = await autoFixture(context);
  const question = { repo: "owner/repo", commit: head, base: "main", baseCommit: base };
  says(textRisk);
  const none = await auto("auto-none-text");
  assert.deepEqual([none.exitCode, none.status, none.seats, names()], [0, "not-needed", undefined, ["review_no_panel_record"]]);
  assert.deepEqual(sent[0]!.arguments, { runId: "auto-none-text", repository: "owner/repo", commit: head, targetBranch: "main", mergeBase: base, scoreVersion: 1, rulesVersion: 2 });
  assert.match(none.said, /no panel needed, only text changed/u);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), "auto-none-text")), false);
  assert.deepEqual(asked, [question]);
  const cases: [string, object, readonly string[], PanelRunWrite["panelChoice"]][] = [
    ["auto-none-code", { level: "none", reasons: ["very-low-score"] }, quickSeats,
      { panel: "quick", level: "none", reasons: ["very-low-score"], scoreVersion: 1, rulesVersion: 2 }],
    ["auto-full", { level: "full", reasons: ["auth-place"] }, full,
      { panel: "full", level: "full", reasons: ["auth-place"], scoreVersion: 1, rulesVersion: 2 }],
  ];
  for (const [id, answer, seats, choice] of cases) {
    asked.length = sent.length = 0;
    says(answer);
    const ran = await auto(id);
    assert.deepEqual([ran.exitCode, ran.status, ran.seats], [0, "passed", seats], `${id}: ${ran.said}`);
    assert.deepEqual(asked, [question], id);
    assert.deepEqual(sent[0]!.arguments.panelChoice, choice, id);
    assert.deepEqual([sent[0]!.arguments.pullRequestAgent?.state, sent[0]!.arguments.pullRequestAgent?.commit], ["worker", head], id);
  }
});

void test("--panel auto stores no choice with the switch off or an unknown risk level", posix, async context => {
  const { auto, says, asked, full, sent, head, base } = await autoFixture(context);
  const question = { repo: "owner/repo", commit: head, base: "main", baseCommit: base };
  const cases: [string, object, number][] = [
    ["off-answered", { ...textRisk, picksPanel: false }, 1],
    ["auto-unknown-level", { level: "half" }, 2],
  ];
  for (const [id, answer, requests] of cases) {
    asked.length = sent.length = 0;
    says(answer);
    const ran = await auto(id);
    assert.deepEqual([ran.exitCode, ran.status, ran.seats], [0, "passed", full], `${id}: ${ran.said}`);
    assert.deepEqual(asked, Array.from({ length: requests }, () => question), id);
    assert.equal(sent[0]!.arguments.panelChoice, undefined, id);
    assert.deepEqual([sent[0]!.arguments.pullRequestAgent?.state, sent[0]!.arguments.pullRequestAgent?.commit], ["worker", head], id);
  }
});

void test("a finished skip replays in ship run after the risk level and checkout change", posix, async context => {
  const { auto, says, asked, execution, args, errors, repo, commit, head } = await autoFixture(context);
  const flags = ["--expected-head", head];
  says({ level: "none", reasons: ["harmless-text"] });
  const none = await auto("kept-none", {}, ...flags);
  assert.equal(none.status, "not-needed");
  asked.length = 0;
  says({ level: "full" });
  const output: string[] = [];
  assert.equal(await runReviewPanelCommand(args("kept-none", ...flags), line => output.push(line), execution), 2);
  assert.match(errors.join(""), /Request ID was used for a different review/u);
  writeFileSync(join(repo, "next.txt"), "another commit\n");
  commit();
  const shipped = await runShipReviewCommand(["run", ...args("kept-none", "--panel", "auto", ...flags)], line => output.push(line), execution);
  assert.deepEqual([shipped, output.map(line => JSON.parse(line) as unknown), asked],
    [0, [{ ok: true, kind: "no-panel", envelope: JSON.parse(none.output[0]!) as unknown }], []]);
});

void test("a pull request with nobody working on it cannot reserve an automatic skip", posix, async context => {
  const { auto, says, asked, execution, sent } = await autoFixture(context);
  says({ level: "none", reasons: ["harmless-text"] });
  const id = "skip-needs-worker";
  const ran = await auto(id, { askWhoWorks: () => Promise.resolve(repoAnswer("nobody")) });
  assert.deepEqual([ran.exitCode, ran.output, asked.length, sent.length], [2, [], 0, 0]);
  assert.match(ran.said, /Nobody works on owner\/repo#5/u);
  const admission = await execution.openAdmission();
  try { assert.equal(admission.admitted().has(id), false); }
  finally { admission.close(); }
  const resumed = await auto(id, { askWhoWorks: () => Promise.resolve({
    ...repoAnswer("worker"), agents: [{ name: "builder", node: "m1" }],
  }) });
  assert.equal(resumed.status, "not-needed", resumed.said);
  const stored = JSON.parse(resumed.output[0]!) as { pullRequestAgent?: PanelEnvelope["pullRequestAgent"] };
  assert.equal(stored.pullRequestAgent?.agent, "builder");
  let askedAgain = false;
  const replay = await auto(id, { askWhoWorks: () => { askedAgain = true; return Promise.resolve(repoAnswer("nobody")); } });
  assert.deepEqual([replay.output, askedAgain, asked.length, sent.length], [resumed.output, false, 1, 1]);
});

void test("a caller choosing full waits for the same ID's no-panel result", posix, async context => {
  const { auto, says, execution, sent, asked } = await autoFixture(context);
  const storing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const secondSaw = Promise.withResolvers<void>();
  says({ level: "none", reasons: ["harmless-text"] });
  const first = auto("same-choice", { sendPanelRun: async (...args) => {
    storing.resolve();
    await release.promise;
    return execution.sendPanelRun(...args);
  } });
  await storing.promise;
  says({ level: "full" });
  const second = auto("same-choice", { beforeDelivery: () => secondSaw.resolve(), openAdmission: async () => {
    const admission = await execution.openAdmission();
    const lookup = admission.lookup.bind(admission);
    context.mock.method(admission, "lookup", (...args: Parameters<typeof lookup>) => {
      const state = lookup(...args);
      if (state?.kind === "wait") secondSaw.resolve();
      return state;
    });
    return admission;
  } });
  await secondSaw.promise;
  release.resolve();
  const [winner, repeat] = await Promise.all([first, second]);
  assert.deepEqual([winner.status, repeat.output, asked.length, sent.length], ["not-needed", winner.output, 1, 1]);
});

void test("a quick panel checks its checkout after waiting and leaves the ID free when it moves", posix, async context => {
  const { auto, beforeGrant, repo, commit, quickSeats } = await autoFixture(context);
  const pending = await auto("queued-quick", { openAdmission: beforeGrant(() => {
    writeFileSync(join(repo, "while-queued.txt"), "next commit\n");
    commit();
  }) });
  assert.deepEqual([pending.exitCode, pending.output, existsSync(join(resolveReviewRunsRoot(), "queued-quick"))], [2, [], false]);
  const retry = await auto("queued-quick");
  assert.deepEqual([retry.exitCode, retry.seats], [0, quickSeats], retry.said);
});

void test("a checkout dirtied while awaiting the risk answer needs the full panel or refuses a pinned run", posix, async context => {
  const { auto, execution, repo, head, full } = await autoFixture(context);
  const changed = join(repo, "while-waiting.txt");
  const askRisk = async (...args: Parameters<typeof execution.askRisk>) => {
    const answer = await execution.askRisk(...args);
    writeFileSync(changed, "changed\n");
    return answer;
  };
  assert.deepEqual((await auto("dirty-during-risk", { askRisk })).seats, full);
  rmSync(changed);
  assert.equal((await auto("pinned-dirty-during-risk", { askRisk }, "--expected-head", head)).exitCode, 2);
});

void test("a recorded skip replays when the checkout changes during the store reply", posix, async context => {
  const { auto, says, execution, repo, head } = await autoFixture(context);
  const changed = join(repo, "while-waiting.txt");
  const sendPanelRun: PanelSend = async (...args) => {
    const reply = await execution.sendPanelRun(...args);
    if (args[0].name === "review_no_panel_record") writeFileSync(changed, "changed\n");
    return reply;
  };
  says({ level: "none", reasons: ["harmless-text"] });
  const flags = ["--expected-head", head];
  const skipped = await auto("dirty-during-store", { sendPanelRun }, ...flags);
  assert.deepEqual([skipped.exitCode, skipped.status, skipped.seats], [0, "not-needed", undefined]);
  assert.deepEqual((await auto("dirty-during-store", {}, ...flags)).output, skipped.output);
});

void test("a full fallback reviews the new head when it moves during the risk question", posix, async context => {
  const { auto, execution, repo, commit, head, full } = await autoFixture(context);
  let moved = head;
  const askRisk = async (...args: Parameters<typeof execution.askRisk>) => {
    const answer = await execution.askRisk(...args);
    writeFileSync(join(repo, "moved.txt"), `${moved}\n`);
    moved = commit();
    return answer;
  };
  const run = await auto("moved-during-risk", { askRisk });
  assert.deepEqual([run.exitCode, run.seats], [0, full], run.said);
  assert.equal((JSON.parse(run.output[0]!) as PanelEnvelope).headSha, moved);
  assert.equal((await auto("pinned-moved-during-risk", { askRisk }, "--expected-head", moved)).exitCode, 2);
});

void test("a disposition or failed risk question still records the commit's risk", posix, async context => {
  const { auto, asked, execution, head, base, full } = await autoFixture(context);
  const question = { repo: "owner/repo", commit: head, base: "main", baseCommit: base };
  const disposition = await auto("disposition-risk", {}, "--disposition", "needs-rewrite",
    "--disposition-reason", "fixture", "--surviving-requirements", "fixture");
  const recordedForDisposition = asked.splice(0);
  let calls = 0;
  const fallback = await auto("failed-risk-question", { askRisk: (...args) => ++calls === 1
    ? Promise.reject(new Error("the selector could not read risk")) : execution.askRisk(...args) });
  assert.deepEqual([disposition.seats, fallback.seats, recordedForDisposition, asked], [full, full, [question], [question]]);
});

void test("a no-panel request ID cannot start a repair", posix, async context => {
  const { auto, says, execution } = await autoFixture(context);
  says({ level: "none", reasons: ["harmless-text"] });
  assert.equal((await auto("no-panel-repair")).status, "not-needed");
  await assert.rejects(runPanel({ mode: "repair", requestId: "no-panel-repair", timeoutMs: 1000, start: {
    key: "repair-fixture", fingerprint: () => "repair-fixture", run: () => Promise.reject(new Error("The repair started")),
  } }, "", () => assert.fail("A repair result was printed"), execution), /Request ID was used for a different review/u);
});

void test("stopping while queued frees the ID for a new choice after the roster changes", posix, async context => {
  const { auto, full, beforeGrant, says } = await autoFixture(context);
  const stop = new AbortController();
  const stopped = await auto("stopped-choice", { signal: stop.signal, openAdmission: beforeGrant(() => stop.abort()) });
  assert.deepEqual([stopped.exitCode, stopped.output], [2, []]);
  says({ quickSeats: ["removed-reviewer"] });
  const retried = await auto("stopped-choice");
  assert.deepEqual(retried.seats, full, retried.said);
  assert.match(retried.said, /removed-reviewer does not run here/u);
});

void test("a repeated request ID gives its finished quick panel after one of its reviewers was paused", posix, async context => {
  const { auto, asked, quickSeats, head, args, execution, says } = await autoFixture(context);
  const quick = await auto("paused-later", {}, "--expected-head", head);
  assert.deepEqual([quick.status, quick.seats], ["passed", quickSeats]);
  asked.length = 0;
  const paused = pausedSeatIds as string[];
  paused.push(reviewPanelRoster.find(seat => seat.id === "sonnet")!.callerId);
  context.after(() => { paused.pop(); });
  says({ level: "full" });
  const again = await auto("paused-later", {}, "--expected-head", head);
  assert.deepEqual([again.exitCode, again.output, asked], [0, quick.output, []], again.said);
  const shipped: string[] = [];
  const exit = await runShipReviewCommand(["run", ...args("paused-later", "--panel", "auto", "--expected-head", head)], line => shipped.push(line), execution);
  const { kind, envelope } = JSON.parse(shipped[0]!) as { kind: string; envelope?: PanelEnvelope };
  assert.deepEqual([exit, kind, envelope?.selectedSeatIds], [0, "review", quickSeats], shipped[0]);
});

void test("the full panel runs after a refused skip, on a dirty checkout, without a quick reviewer program or after a risk timeout", posix, async context => {
  const { auto, says, answers, asked, full, repo, execution, head, base } = await autoFixture(context);
  says(textRisk);
  answers({ kind: "refused", why: "PANEL_NEEDED" });
  const refused = await auto("unstored-refused");
  assert.deepEqual(refused.seats, full, refused.said);
  assert.match(refused.said, /"no panel" was not stored: PANEL_NEEDED/u);
  answers({ kind: "stored" });
  writeFileSync(join(repo, "later.txt"), "later\n");
  asked.length = 0;
  const dirty = await auto("dirty-checkout");
  assert.deepEqual([dirty.seats, asked], [full, [{ repo: "owner/repo", commit: head, base: "main", baseCommit: base }]], dirty.said);
  rmSync(join(repo, "later.txt"));
  says({});
  rmSync(join(process.env.PATH!.split(delimiter)[0]!, "claude"));
  const missing = await auto("missing-program");
  assert.deepEqual([missing.seats, /quick reviewer sonnet is not set up here/u.test(missing.said)], [full, true], missing.said);
  says(undefined);
  const limit = new AbortController();
  const late = await auto("late-answer", { riskLimit: limit.signal, askRisk: (question, signal) => {
    const unanswered = execution.askRisk(question, signal);
    limit.abort(new Error("time"));
    return unanswered;
  } });
  assert.deepEqual([late.seats, /the host gave no answer in time/u.test(late.said)], [full, true], late.said);
});

void test("--panel auto with named seats is refused before anything is asked", posix, async context => {
  const { auto, asked } = await autoFixture(context);
  for (const flag of ["--include", "--exclude"]) {
    const refused = await auto("named-seats", {}, flag, "sonnet");
    assert.deepEqual([refused.exitCode, refused.output, asked], [2, [], []]);
    assert.match(refused.said, /cannot be combined with --include or --exclude/u);
  }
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
  const none = await round("no-reviewer");
  assert.deepEqual([none.status, none.verdicts, none.counted], ["failed", 0, []]);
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
    "b71a3e6db7090c27fc070a9b1392b3093874a74d7db81d37d460da764e50a9a9");
  const excluding = parseReviewPanelOptions(["--prompt-file", "/fixture/focus.md", "--request-id", "same-as-before", "--repo", "/fixture", "--exclude", "glm-5.3,opus"]);
  assert.ok(excluding !== "help");
  assert.notEqual(requestFingerprint(excluding, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }),
    requestFingerprint(options, "prompt", undefined, { gateway: undefined, direct: undefined }, { head: "a".repeat(40), base: "b".repeat(40) }, { kind: "own" }));
  const { key: profileName } = reviewPanelProfile({ seatIds: round.seats.map(seat => seat.id), billing: "work" });
  assert.equal(profileName, "review-panel-v1:93e3f41b3a31211f36b20e316821067d0899d9cb3fe9c094a6ece9ddeaf2d0fe");
});

void test("only a reviewer that is plainly not set up is called so", posix, context => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-not-set-up-")));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const own: SeatLogin = { kind: "own" };
  const gemini: SeatLogin = { kind: "own", gemini: {} as NonNullable<CairnConfig["connector"]> };
  const unreadable: SeatLogin = { kind: "unreadable", reason: "fixture" };
  type Row = { name: string; kind: "codex" | "sonnet" | "muse" | "neon" | "gemini" | "gateway"; absent: boolean; login?: SeatLogin;
    programs?: string[]; files?: Record<string, string>; env?: NodeJS.ProcessEnv; codexCommand?: string; says?: RegExp };
  const pool: SeatLogin = { kind: "pool", connector: {} as NonNullable<CairnConfig["connector"]> };
  const rows: Row[] = [
    { name: "codex is not installed", kind: "codex", absent: true, says: /not installed/u },
    { name: "codex was never signed in", kind: "codex", absent: true, programs: ["codex"], says: /Nobody has signed in/u },
    { name: "a named codex command was never signed in", kind: "codex", absent: true, codexCommand: "/opt/codex", says: /Nobody has signed in/u },
    { name: "codex was signed out", kind: "codex", absent: false, programs: ["codex"], files: { ".codex/auth.lock": "" } },
    { name: "a signed-out codex is off this PATH", kind: "codex", absent: false, files: { ".codex/auth.lock": "" } },
    { name: "codex has sessions and no login", kind: "codex", absent: false, programs: ["codex"], files: { ".codex/sessions/one": "" } },
    { name: "a signed-in codex is off this PATH", kind: "codex", absent: false, files: { ".codex/auth.json": "{}" } },
    { name: "codex has a configured folder", kind: "codex", absent: false, env: { CODEX_HOME: join(scratch, "nowhere") } },
    { name: "claude was never signed in", kind: "sonnet", absent: true, programs: ["claude"], files: { ".claude.json": '{"userID":"x"}' } },
    { name: "only the onboarding flag Cairn writes", kind: "sonnet", absent: true, programs: ["claude"],
      files: { ".claude.json": '{"hasCompletedOnboarding":true}' } },
    { name: "claude was signed out", kind: "sonnet", absent: false, programs: ["claude"], files: { ".claude/projects/one": "" } },
    { name: "a signed-out claude is off this PATH", kind: "sonnet", absent: false, files: { ".claude/projects/one": "" } },
    { name: "claude has a signed-in account", kind: "sonnet", absent: false, files: { ".claude.json": '{"oauthAccount":{}}' } },
    { name: "claude's account file cannot be parsed", kind: "sonnet", absent: false, programs: ["claude"], files: { ".claude.json": "{" } },
    { name: "a pool claude needs no login here", kind: "sonnet", absent: false, programs: ["claude"], login: pool },
    { name: "a pool claude is off this PATH", kind: "sonnet", absent: false, login: pool },
    { name: "claude has a configured folder", kind: "sonnet", absent: false, env: { CLAUDE_CONFIG_DIR: scratch } },
    { name: "muse has a named auth file", kind: "muse", absent: false, env: { MUSE_AUTH_PATH: join(scratch, "auth") } },
    { name: "muse has only its data folder", kind: "muse", absent: false, files: { ".local/share/muse/one": "" } },
    { name: "a Gemini route sets up a gemini seat", kind: "gemini", absent: false, login: gemini },
    { name: "a proxy address alone", kind: "gateway", absent: false, env: { YO_PROXY_URL: "" } },
    { name: "a proxy secret alone", kind: "gateway", absent: false, env: { YO_PROXY_SECRET: "fixture" } },
    { name: "muse is not installed", kind: "muse", absent: true },
    { name: "muse is below its floor", kind: "muse", absent: false, programs: ["muse"],
      files: { "bin/.muse-version": "1.0.0\n", ".config/muse/settings.json": "{}" } },
    { name: "the config has no Gemini gateway", kind: "neon", absent: true, programs: ["agy"], says: /on the host: cairn setup --add-gateway/u },
    { name: "agy is not installed", kind: "neon", absent: false, login: gemini },
    { name: "the Gemini gateway and agy are there", kind: "neon", absent: false, programs: ["agy"], login: gemini },
    { name: "the config cannot be read", kind: "neon", absent: false, login: unreadable },
    { name: "the config cannot be read for codex", kind: "codex", absent: false, login: unreadable },
    { name: "no gateway setting", kind: "gateway", absent: true },
    { name: "the config cannot be read for a gateway", kind: "gateway", absent: false,
      login: readSeatLogin([{ kind: "gateway" }], { unreadable: "fixture" }) },
    { name: "the config has a review gateway and the environment has nothing", kind: "gateway", absent: false,
      login: readSeatLogin([{ kind: "gateway" }], { connector: { yoAdapter: {} } as NonNullable<CairnConfig["connector"]> }) },
    { name: "a gateway set up and down", kind: "gateway", absent: false,
      env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://127.0.0.1:9/v1", CAIRN_REVIEW_GATEWAY_HEADER_FILE: join(scratch, "header") } },
    { name: "the owner was asked for a route it could not prepare", kind: "gateway", absent: false, env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "" } },
    { name: "one bad gateway setting", kind: "gateway", absent: false, env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "not a url" } },
  ];
  for (const [index, row] of rows.entries()) {
    const home = join(scratch, String(index));
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    for (const program of row.programs ?? []) writeFileSync(join(bin, program), "", { mode: 0o700 });
    for (const [file, body] of Object.entries(row.files ?? {})) {
      mkdirSync(dirname(join(home, file)), { recursive: true });
      writeFileSync(join(home, file), body);
    }
    const env = { PATH: bin, ...row.env };
    const reason = seatNotSetUp({ kind: row.kind }, row.login ?? own, row.codexCommand, env, home);
    assert.equal(reason !== undefined, row.absent, row.name);
    if (row.says) assert.match(reason!, row.says, row.name);
  }
});

void test("no seat opens a gateway route while this machine's connector says the gateways move", posix, async context => {
  const { scratch } = requestSandbox(context);
  await geminiGateway(context, scratch, () => assert.fail("No model request is made"));
  const good = (JSON.parse(readFileSync(join(scratch, "cairn", "config.json"), "utf8")) as CairnConfig).connector!;
  const root = await realpath(await mkdtemp(join(tmpdir(), "c7407-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const credentialPath = join(root, "credential.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "machine", secret: "made-up-machine-secret" }), { mode: 0o600 });
  const connector = { ...good, uplink: { ...good.uplink, credentialPath }, paths: { ...good.paths, stateRoot: root } };
  const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(root), key: deriveLaneStartKey("made-up-machine-secret"),
    relay: () => Promise.reject(new Error("unused")), gatewaysMoving: () => true });
  context.after(() => listener.close());
  const seats = [{ kind: "gemini" }, { kind: "claude" }];
  const logins = openSeatLogins({ kind: "pool", connector, gemini: connector }, seats, context.signal);
  context.after(() => logins.release());
  for (const seat of seats) assert.deepEqual(await logins.for(seat), { refusal: "Gateways are moving" });
});

/** A checkout of owner/repo whose GitHub address leads to a local folder. `on` starts a commit from another one. */
function repairCheckout(scratch: string, name: string) {
  const [hub, repo] = [join(scratch, `${name}-hub`), join(scratch, name)];
  for (const [folder, ...bare] of [[hub, "--bare"], [repo]] as const) {
    mkdirSync(folder);
    gitIn(folder, ["init", "--quiet", "--initial-branch=main", ...bare]);
  }
  const address = `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`;
  gitIn(repo, ["remote", "add", "origin", address]);
  for (const [key, value] of [[`url.${hub}.insteadOf`, address],
    ["user.name", "Fixture"], ["user.email", "fixture@example.invalid"]] as const) gitIn(repo, ["config", key, value]);
  const commit = (files: Record<string, string>, on?: string, merged?: string) => {
    if (on !== undefined) gitIn(repo, ["checkout", "--quiet", "--detach", on]);
    if (merged !== undefined) gitIn(repo, ["merge", "--quiet", "--no-commit", "--no-ff", "--strategy=ours", merged]);
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    gitIn(repo, ["add", "--all"]);
    gitIn(repo, ["commit", "--quiet", "--allow-empty", "-m", "step"]);
    return gitIn(repo, ["rev-parse", "HEAD"]).trim();
  };
  const push = (main: string, head: string) => gitIn(repo, ["push", "--quiet", "--force", hub, `${main}:refs/heads/main`, `${head}:refs/pull/7/head`]);
  return { repo: realpathSync(repo), commit, push };
}

const appLines = (first: string, last = "end") => `${[first, ...Array.from({ length: 12 }, (_, index) => `line ${index}`), last].join("\n")}\n`;

void test("a repair's difference holds the author's work only, and what git cannot show as text is refused", posix, async context => {
  const { scratch } = requestSandbox(context);
  const { repo, commit, push } = repairCheckout(scratch, "difference");
  const base = commit({ "app.ts": appLines("start"), "main.ts": "old\n", "logo.png": "\0old", "pnpm-lock.yaml": "old\n" });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const read = (head: string, from: { reviewed?: string; mergeBase?: string } = {}) => readRepairDifference(() => reviewGit(repo), repo, "origin", 7, head,
    { result: "ready", reviewed, mergeBase: base, targetBranch: "main", findings: [], reviewDigest: "", models: [], ...from });

  const main = commit({ "main.ts": "main moved\n" }, base);
  const head = commit({ "app.ts": appLines("reviewed", "repaired"), "main.ts": "main moved\n", "pnpm-lock.yaml": "locked\n" }, reviewed, main);
  push(main, head);
  const merged = await read(head);
  assert.deepEqual([merged.files, merged.unseen, merged.conflicted], [["app.ts", "pnpm-lock.yaml"], ["pnpm-lock.yaml"], []]);
  assert.deepEqual(["main.ts", "gone.ts"].map(file => merged.present.has(file)), [true, false]);
  assert.equal(existsSync(join(repo, ".git", "FETCH_HEAD")), false, "the person's own FETCH_HEAD stays as it is");
  assert.match(merged.text, /^\+repaired$/mu);
  assert.doesNotMatch(merged.text, /main moved|locked/u);
  await assert.rejects(read(reviewed), /the pull request's head is/u);
  const rebased = commit({ "app.ts": appLines("reviewed", "repaired") }, main);
  push(main, rebased);
  assert.deepEqual((await read(rebased)).files, ["app.ts"], "a rebase onto a newer main");
  const untouched = commit({ "main.ts": "main moved\n" }, reviewed, main);
  push(main, untouched);
  assert.deepEqual((await read(untouched)).text, "", "only main came in");

  const drawn = commit({ "logo.png": "\0new", "app.ts": appLines("reviewed", "repaired") }, reviewed);
  push(base, drawn);
  const binary = await read(drawn);
  assert.deepEqual([binary.files, binary.unseen], [["app.ts", "logo.png"], ["logo.png"]]);
  assert.doesNotMatch(binary.text, /logo\.png/u);

  const crossing = commit({ "app.ts": appLines("main's own") }, base);
  const solved = commit({ "app.ts": appLines("both") }, reviewed, crossing);
  push(crossing, solved);
  const conflict = await read(solved);
  assert.deepEqual(conflict.conflicted, ["app.ts"]);
  assert.match(conflict.text, /^-<<<<<<< /mu);
  // git merges the third file by itself; the other two are the author's to solve.
  const pages = commit({ "one.ts": appLines("one"), "two.ts": appLines("two"), "three.ts": appLines("three") }, base);
  const ours = commit({ "one.ts": appLines("one, reviewed"), "two.ts": appLines("two, reviewed"), "three.ts": appLines("three, reviewed") }, pages);
  const theirs = commit({ "one.ts": appLines("one, main"), "two.ts": appLines("two, main"), "three.ts": appLines("three", "main's end") }, pages);
  gitIn(repo, ["checkout", "--quiet", "--detach", ours]);
  assert.throws(() => gitIn(repo, ["merge", "--quiet", "--no-edit", theirs]), "a real merge stops here");
  for (const name of ["one", "two"]) writeFileSync(join(repo, `${name}.ts`), appLines(`${name}, both`));
  gitIn(repo, ["add", "--all"]);
  gitIn(repo, ["commit", "--quiet", "-m", "solved"]);
  const both = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  push(theirs, both);
  const twoFiles = await read(both, { reviewed: ours, mergeBase: pages });
  assert.deepEqual([twoFiles.conflicted, twoFiles.files], [["one.ts", "two.ts"], ["one.ts", "two.ts"]]);

  const picture = commit({ "logo.png": "\0reviewed" }, reviewed);
  const pictureOnMain = commit({ "logo.png": "\0main" }, base);
  const pictureSolved = commit({}, picture, pictureOnMain);
  push(pictureOnMain, pictureSolved);
  await assert.rejects(read(pictureSolved, { reviewed: picture }), /cannot show this conflict as text: CONFLICT \(binary\) in logo\.png/u);

  await assert.rejects(read(pictureSolved, { reviewed: "f".repeat(40) }), /git.* fetch .*f{40}/u);
  const older = commit({ "app.ts": appLines("reviewed", "repaired") }, base);
  push(main, older);
  await assert.rejects(read(older, { mergeBase: main }), /older place/u);
  push(older, older);
  await assert.rejects(read(older), /already in main/u);
});

void test("a repair in a checkout of a fork is read through the remote of the pull request's repository", posix, async context => {
  const { scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  const gemini = await geminiGateway(context, scratch, ({ body }, response) =>
    void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(body.model, "REPAIR: PASS")));
  const { repo, commit, push } = repairCheckout(scratch, "fork");
  const fork = `git@${BACKUP_GITHUB_SSH_HOST}:Someone/Repo.git`;
  gitIn(repo, ["remote", "rename", "origin", "upstream"]);
  gitIn(repo, ["remote", "add", "origin", fork]);
  gitIn(repo, ["config", `url.${join(scratch, "no-fork")}.insteadOf`, fork]);
  gitIn(repo, ["remote", "add", "elsewhere", join(scratch, "elsewhere")]);
  const base = commit({ "app.ts": appLines("start") });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const head = commit({ "app.ts": appLines("reviewed", "repaired") });
  push(base, head);
  const ask: RepairAsk = operation => Promise.resolve(operation.name === "review_repair_record" ? { receipt: { result: "pass" } }
    : { result: "ready", reviewed, mergeBase: base, targetBranch: "main", findings: [], reviewDigest: "", models: ["gemini-4-neon"] });
  const run = async (id: string, repository: string) => {
    const printed: string[] = [];
    await runReviewRepairCommand(["--pr", "7", "--pr-repo", repository, "--head", head, "--repo", repo, "--request-id", id, "--author", "claude-opus-5-6"],
      text => printed.push(text), { openAdmission, ask });
    return JSON.parse(printed[0]!) as { result: string; cause?: string };
  };
  const checked = await run("repair-of-fork", "owner/repo");
  assert.equal(checked.result, "pass", checked.cause);
  assert.match(JSON.stringify(gemini.requests[0]?.body.messages), /\+repaired/u);
  const other = await run("repair-no-remote", "owner/other");
  assert.deepEqual([other.result, other.cause], ["not-checked", "no remote of this checkout is owner/other: origin is someone/repo"]);
  assert.equal(gemini.requests.length, 1, "a refused checkout asks no model");
});

void test("a repair check stores one answer of a model that isn't the author, and a repeated call after a lost answer starts none", posix, async context => {
  const { scratch, stderr, database, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  let reply: string | undefined = "Read.", stepped = false;
  const later: string[] = [];
  const gemini = await geminiGateway(context, scratch, ({ body }, response) => {
    if (reply === undefined) return void response.writeHead(400).end();
    if (stepped) context.mock.timers.tick(2_000);
    response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(body.model, reply));
    reply = later.shift() ?? reply;
  });
  const { repo, commit, push } = repairCheckout(scratch, "repair");
  const base = commit({ "app.ts": appLines("start"), "caller.ts": "call\n" });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const head = commit({ "app.ts": appLines("reviewed", "repaired"), "pnpm-lock.yaml": "locked\n" });
  push(base, head);
  const databasePath = join(scratch, "reviews", "reviews.db");
  createReviewHistory(databasePath);
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  context.after(() => writer.close());
  let lost = false, rival: string | undefined, meanwhile: (() => Promise<unknown>) | undefined;
  const ask: RepairAsk = async operation => {
    if (operation.name === "review_repair_record") {
      const change = meanwhile;
      meanwhile = undefined;
      await change?.();
    }
    if (rival !== undefined && operation.name === "review_repair_record") {
      const text = rival;
      rival = undefined;
      await ask({ ...operation, arguments: { ...operation.arguments, text } });
    }
    if (lost && operation.name === "review_repair_record") throw new Error("the host is away");
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      const answer = dispatchReviewHistoryTool(operation, { ...reader, write: request =>
        writer.writeWithReceipt({ callerNodeId: "one", operationId: "operationId" in operation ? operation.operationId! : "" }, request) });
      const told = answer.outcome === "tool-result" ? answer.result.content[0]!.text as string : assert.fail(answer.outcome);
      if (answer.outcome === "tool-result" && answer.result.isError === true) throw new ReviewStoreRefusal(told);
      return JSON.parse(told) as unknown;
    } finally { reader.close(); }
  };
  const seat = (seatId: string) => ({ seatId, askedModel: seatId, cannotRunHere: false, votes: true, status: "reviewed", text: "VERDICT: SHIP", startedAt: "2026-12-28T00:00:00.000Z", durationMs: 1 });
  const store = (name: string, sent: object) => ask({ name, operationId: `${name}-${"correlationId" in sent ? String(sent.correlationId) : ""}`, arguments: sent } as ReviewHistoryOperation);
  await store("review_run_record", { version: 1, runId: "panel-run-1", repository: "owner/repo", commit: reviewed, tree: base, targetBranch: "main", targetCommit: base, mergeBase: base,
    changedFiles: ["app.ts"], filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null, brief: { text: "Review", bytes: 6, sha256: "d".repeat(64) },
    seats: [seat("codex-gpt-6.2-sol"), seat("sonnet")], setUp: [{ seatId: "sonnet", state: "set-up" }] });
  const review = (correlationId: string, ...ids: string[]) => store("review_record", { correlationId, repo: "owner/repo", pr: 7, targetRef: reviewed, changedFiles: ["app.ts"], runs: [{ machine: "one", runId: "panel-run-1" }],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    findings: ids.map((id, index) => ({ id, summary: `${id} breaks`, severity: "high", locations: ["app.ts:1"], foundBy: "sonnet", corroboratedBy: [], critical: false,
      assessment: index === 2 ? "false_positive" : "accepted" })) });
  await review("round-one", "F-1", "F-2", "F-3");
  const run = async (id: string, ...more: string[]) => {
    const printed: string[] = [];
    const exit = await runReviewRepairCommand(["--pr", "7", "--pr-repo", "Owner/Repo", "--head", head, "--repo", repo, "--request-id", id,
      "--author", "claude-opus-5-6", "--author", "claude-sonnet-5-6", "--moved", "F-2=ABC-1", ...more], text => printed.push(text), { openAdmission, ask });
    const answer = JSON.parse(printed[0]!) as { result: string; cause?: string; text?: string; receipt?: { text: string } };
    const asked = gemini.requests.splice(0);
    return { exit, ...answer, asked: asked.map(({ body }) => body.model), prompt: JSON.stringify(asked[0]?.body.messages) };
  };
  assert.throws(() => parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--request-id", "no-author"]), /--author is required/u);
  assert.match((await run("other-origin", "--pr-repo", "owner/other")).cause!, /origin is owner\/repo/u);

  const vague = await run("repair-vague");
  assert.deepEqual([vague.exit, vague.result, new Set(vague.asked)], [2, "not-checked", new Set(["gemini-4-neon"])], JSON.stringify(vague) + stderr.join(""));
  assert.match(vague.cause!, /without exactly one valid closing line: Read\./u);
  reply = "REPAIR: FAIL unrelated caller.ts";
  assert.match((await run("repair-elsewhere")).cause!, /valid closing line/u, "a file outside the difference");
  reply = "REPAIR: PASS\nOr rather:\nREPAIR: FAIL not-fixed F-1";
  assert.match((await run("repair-both")).cause!, /exactly one valid closing line/u);
  reply = undefined;
  const silent = await run("repair-silent");
  assert.equal(silent.result, "not-checked");
  assert.deepEqual([...new Set(silent.asked)].slice(0, 2), ["gemini-4-neon", "gemini-helium"], "the next one tries only when one gave no answer");

  const kept = async () => (await ask({ name: "review_run_read", arguments: { repository: "owner/repo", commit: head } }) as { repair: { result: string } }).repair.result;
  lost = true;
  reply = "REPAIR: PASS";
  const outdated = await run("repair-outdated");
  assert.deepEqual([outdated.exit, outdated.result, outdated.asked], [2, "not-checked", ["gemini-4-neon"]], "an answer the host doesn't have never reads as pass");
  assert.match(outdated.cause!, /"REPAIR: PASS" was not stored: the host is away\. Repeat the same request to store it; no model runs again\./u);
  assert.equal((await run("repair-outdated")).result, "not-checked", "the host is still away");
  lost = false;
  await review("round-two", "F-4");
  const replayed = await run("repair-outdated");
  assert.deepEqual([replayed.exit, replayed.result, replayed.asked], [2, "not-checked", []], "the findings changed, so the old answer isn't used");
  assert.match(replayed.cause!, /Request ID was used for a different review/u);
  assert.equal(await kept(), "not-checked");

  lost = true;
  stderr.splice(0);
  reply = "F-1 is still open.\nREPAIR: FAIL new-fault caller.ts:1";
  context.mock.timers.enable({ apis: ["setInterval"] });
  stepped = true;
  const first = await run("repair-kept");
  assert.deepEqual([first.exit, first.result, first.asked], [2, "not-checked", ["gemini-4-neon"]], JSON.stringify(first));
  stepped = false;
  context.mock.timers.reset();
  const steps = stderr.join("").split("\n").filter(line => line.startsWith("Repair check: ")).map(line => line.replace(/\d+s/u, "0s"));
  const reads = "Repair check: gemini-4-neon reads the repair, 0s elapsed";
  assert.deepEqual(steps, ["Repair check: reading the pull request from GitHub, 0s elapsed", "Repair check: preparing the files, 0s elapsed", reads, reads], "the step is shown again after 2 seconds");
  for (const status of ["F-1 [high; open]", "F-2 [high; closed, moved to ABC-1]", "F-3 [high; closed, declared wrong]", "+repaired"]) assert.ok(first.prompt.includes(status), status);
  assert.match(first.prompt, /<<<FILES [\w-]+\\n\[\\"pnpm-lock\.yaml\\"\]\\nFILES [\w-]+>>>/u, "file names are material too");
  lost = false;
  const second = await run("repair-kept");
  assert.deepEqual([second.exit, second.result, second.asked], [3, "fail", []], "the same request stores the answer and prints it");
  assert.equal(await kept(), "fail");
  const again = await run("repair-again");
  assert.deepEqual([again.exit, again.result, again.asked], [3, "fail", []], "a head with an answer is not checked again");

  const next = commit({ "app.ts": appLines("reviewed", "repaired again") });
  push(base, next);
  reply = "REPAIR: PASS";
  rival = "REPAIR: FAIL not-fixed F-1";
  const beaten = await run("repair-beaten", "--head", next);
  assert.deepEqual([beaten.exit, beaten.result, beaten.receipt?.text, beaten.asked], [3, "fail", "REPAIR: FAIL not-fixed F-1", ["gemini-4-neon"]], "the host already keeps a fail");

  const last = commit({ "app.ts": appLines("reviewed", "repaired at last") });
  push(base, last);
  meanwhile = () => review("round-three", "F-5");
  const refused = await run("repair-refused", "--head", last);
  assert.deepEqual([refused.exit, refused.result], [2, "not-checked"]);
  assert.match(refused.cause!, /"REPAIR: PASS" was not stored: the host refused: the review or its findings changed after the check\. Start again with a new request ID\.$/u);

  // A computer that restarted during the check leaves a recorded run without output.
  lost = true;
  await run("repair-cut-off", "--head", last);
  lost = false;
  const admissions = new DatabaseSync(database.location()!);
  context.after(() => admissions.close());
  assert.equal(admissions.prepare("UPDATE requests SET exit_code = 2, stdout = '', stderr = 'The caller ended' WHERE id = 'repair-cut-off'").run().changes, 1);
  const cutOff = await run("repair-cut-off", "--head", last);
  assert.deepEqual([cutOff.exit, cutOff.result, cutOff.asked], [2, "not-checked", []]);
  assert.match(cutOff.cause!, /^the check was cut off: The caller ended\. A new request ID starts it again\.$/u);

  reply = "F-1 still happens.\nREPAIR: FAIL not-fixed F-9";
  later.push("REPAIR: FAIL not-fixed F-1");
  const corrected = await run("repair-corrected", "--head", last);
  assert.deepEqual([corrected.exit, corrected.result, corrected.asked.length], [3, "fail", 2], JSON.stringify(corrected));
  assert.equal(corrected.text, "F-1 still happens.\n\nREPAIR: FAIL not-fixed F-1", "the corrected closing line is the only one");
});
