import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { type AddressInfo } from "node:net";
import { type CairnConfig } from "@cairn/contract/config";
import test, { type TestContext } from "node:test";
import { defaultReviewModelSettings, reviewSeatIdentity, type ReviewModelSettingsAnswer } from "@cairn/contract";
import { deepseekReviewModelId } from "@cairn/contract/review-panel";
import { approachRequirements, approachVerdict, ReviewAdmission } from "@cairn/critic-harness";
import { approachCallerFingerprint, parseApproachOptions, prepareApproach, readApproachRun, resolveApproachSeats,
  type ResolvedApproachOptions } from "../src/review-panel/approach.ts";
import { resolveSettings, type ResolvedApproachRow } from "../src/review-panel/settings.ts";
import { calibrationPanelIdentity, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { openSeatLogins } from "@cairn/connector/review-seat-login";
import { readReviewRunManifest, resolveReviewRunsRoot } from "../src/review-panel/run-state.ts";
import { admissionFixture, fixtureHost, gitIn, posix, requestSandbox } from "./support/review-panel-fixtures.mts";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import { approachArgs, reviewStream, approachGateway, geminiGateway, poolFixture, writeGatewayHeader, refusedConnection } from "./support/review-panel-fixtures.mts";

const noCairnAnswer = { status: "no-cairn", revision: "unset", readAt: "2027-01-01T00:00:00.000Z" } as const satisfies ReviewModelSettingsAnswer;
const noCairnSettings = () => Promise.resolve<ReviewModelSettingsAnswer>({ ...noCairnAnswer });

void test("approach accepts brief-only rounds and requires a full commit for repository evidence", () => {
  const args = approachArgs("brief.md", "approach-args");
  assert.throws(() => parseApproachOptions([...args, "--repo", "."]), /full --commit SHA/u);
  assert.throws(() => parseApproachOptions([...args, "--commit=abc"]), /full --commit SHA/u);
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  assert.throws(() => parseApproachOptions([...args, "--include", "muse-ember"]), /unique approach/u);
  assert.throws(() => parseApproachOptions([...args, "--timeout-ms", "0"]), /--timeout-ms/u);
  assert.throws(() => parseApproachOptions(args.slice(0, 4)), /--request-id/u);
  assert.throws(() => calibrationPanelIdentity(args), /mode/u);
  const options = parseApproachOptions(args);
  if (options === "help") assert.fail("Expected approach options");
  assert.equal(options.round, "R1");
  assert.deepEqual(options.includeIds, ["muse-ember"]);
  assert.equal(options.list, "approach");
  assert.throws(() => parseApproachOptions([...args, "--list", "bogus"]), /--list/u);
  const commit = "d".repeat(40);
  const repository = parseApproachOptions([...args, "--repo", ".", "--commit", commit]);
  if (repository === "help") assert.fail("Expected approach options");
  assert.deepEqual(repository.repository, { path: process.cwd(), commit });
  const gatewayOnly = parseApproachOptions([...args.slice(0, -1), "qwen3.8", "--repo", ".", "--commit", commit]);
  if (gatewayOnly === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(gatewayOnly, resolveSettings(noCairnAnswer).approach), /needs a CLI seat/u);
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
  const first = runReviewPanelCommand(approachArgs(prompt, runId), line => output.push(line), { openAdmission: () => Promise.resolve(owner), readSettings: noCairnSettings });
  await Promise.race([atFinish.promise, first.then(exit => assert.fail(`Owner stopped before finish: ${exit}`))]);
  const second = runReviewPanelCommand(approachArgs(prompt, runId), line => retry.push(line), { openAdmission: () => Promise.resolve(waiter), readSettings: noCairnSettings });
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
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), readSettings: noCairnSettings };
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
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), readSettings: noCairnSettings };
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
  assert.equal(await runReviewPanelCommand(command, output, { openAdmission: () => Promise.resolve(owner), readSettings: noCairnSettings }), 2);
  const manifest = readReviewRunManifest(runDir);
  assert.equal(manifest.kind, "ok");
  assert.equal(manifest.manifest.status, "failed");
  assert.equal(manifest.manifest.completedReviews, 0);
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  const artifact = join(runDir, "muse-ember.md");
  const digest = createHash("sha256").update(readFileSync(artifact)).digest("hex");
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost(undefined, () => "replacement-owner")), readSettings: noCairnSettings };
  assert.equal(await runReviewPanelCommand(command, output, execution), 2);
  assert.equal(createHash("sha256").update(readFileSync(artifact)).digest("hex"), digest);
});

const approveStream = (response: ServerResponse, model: string) =>
  void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model, "APPROVE"));

type ApproachReceipt = { seats: { seatId: string; path: string; exitCode: number; reason?: string }[] };

async function geminiRound(openAdmission: () => Promise<ReviewAdmission>, args: string[]) {
  const output: string[] = [];
  const stored: { arguments: unknown }[] = [];
  const storeApproach = (operation: { arguments: unknown }) => { stored.push(operation); return Promise.resolve(undefined); };
  const exitCode = await runReviewPanelCommand(args, line => output.push(line), { openAdmission, storeApproach, readSettings: noCairnSettings });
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
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  const round = await geminiRound(openAdmission, [...geminiArgs(prompt, "gemini-view", "gemini-neon,muse-ember"), "--repo", checkout, "--commit", commit]);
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
    assert.equal(round.exitCode, 0, JSON.stringify(round.seats.map(({ id, exitCode, reason }) => [id, exitCode, reason])));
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
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  const run = async (id: string) => (await geminiRound(openAdmission,
    [...geminiArgs(prompt, id, "gemini-neon,muse-ember"), "--repo", checkout, "--commit", commit])).seats.find(seat => seat.id === "gemini-neon")!;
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
  const exitCode = await runReviewPanelCommand(args, () => {}, { openAdmission, readSettings: noCairnSettings });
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
  const run = (args: string[], more: object = {}) => runReviewPanelCommand(args, line => events.push(line), { openAdmission, storeApproach, readSettings: noCairnSettings, ...more });
  const command = secondRound(prompt, "approach-stored", "--asked", "codex,qwen3.8");
  assert.equal(await runReviewPanelCommand(command, line => events.push(line), { openAdmission, readSettings: noCairnSettings }), 1, "no review store is configured here");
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
  assert.equal(await runReviewPanelCommand(secondRound(prompt, "approach-limit", "--timeout-ms", "654321", "--asked", "qwen3.8"), () => {}, { openAdmission, storeApproach, readSettings: noCairnSettings }), 2);
  const { complete, seats } = stored[0]!.arguments as { complete: boolean; seats: unknown };
  assert.deepEqual([complete, seats], [false, [{ seatId: "qwen3.8", noWord: "time-limit" }]]);
});

void test("a wrong ticket key or asked seat stops an approach round before admission", async context => {
  const { prompt } = requestSandbox(context);
  const openAdmission = () => assert.fail("The round reached admission");
  for (const more of [["--ticket", "not a key"], ["--ticket", ""], ["--asked", "codex"], []]) {
    assert.throws(() => parseApproachOptions(secondRound(prompt, "approach-wrong", ...more)), /--ticket: Expected a ticket key|--asked requires|R2 requires --asked: name every/u, more.join(" "));
    assert.equal(await runReviewPanelCommand(secondRound(prompt, "approach-wrong", ...more), () => {}, { openAdmission, readSettings: noCairnSettings }), 2);
  }
  // An asked seat no reviewer list holds is refused once Settings resolves the roster, still before admission.
  assert.equal(await runReviewPanelCommand(secondRound(prompt, "approach-wrong", "--asked", "qwen3.8,nobody"), () => {}, { openAdmission, readSettings: noCairnSettings }), 2);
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
    { openAdmission: () => ReviewAdmission.open(pool.directory, fixtureHost()), admissionDirectory: pool.directory, readSettings: noCairnSettings, ...(signal && { signal }) });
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

// Test contract corrected because: CAI-8119 returns the stored run before sign-ins are read, so turning the pool setting on no longer refuses the repeat.
void test("an approach round stored with the machine's own sign-in still replays once the setting is on", posix, async context => {
  const { config, configure, run, launched } = await approachPool(context);
  configure("off", JSON.stringify(config));
  assert.equal((await run("approach-stored")).exitCode, 0);
  const repeated = await run("approach-stored");
  assert.equal(repeated.exitCode, 0);
  assert.deepEqual([launched("codex-launches"), launched("launches")], [[], []]);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  assert.equal((await run("approach-stored")).exitCode, 0);
  assert.deepEqual([launched("codex-launches"), launched("launches")], [[], []]);
});

// Test contract corrected because: CAI-8119 compares a repeat on what the caller asked for, so resolved reviewers and sign-in no longer enter the comparison; the workload key still names the sign-in.
void test("an approach request compares only what the caller asked for, while its key still names the sign-in", async context => {
  const { scratch, prompt } = requestSandbox(context);
  const parsed = parseApproachOptions([...approachArgs(prompt, "approach-record").slice(0, -1), "qwen3.8"]);
  if (parsed === "help") assert.fail("Expected approach options");
  const root = join(scratch, "runs");
  const brief = "a".repeat(64);
  const settings = resolveSettings(noCairnAnswer);
  const resolved: ResolvedApproachOptions = { ...parsed, ...resolveApproachSeats(parsed, settings.approach), settingsUsed: settings.modelSettings };
  const record = (login: Parameters<typeof prepareApproach>[3]) =>
    prepareApproach(resolved, { direct: undefined, gateway: undefined }, root, login);
  const own = await record({ kind: "own" });
  const pool = await record({ kind: "pool", connector: undefined as never });
  const unreadable = await record({ kind: "unreadable", reason: "fixture" });
  assert.equal(new Set([own, pool, unreadable].map(prepared => prepared.key)).size, 3);
  const print = approachCallerFingerprint(parsed, brief, root);
  assert.ok(print.startsWith("approach-caller-v1:"));
  assert.equal(print, approachCallerFingerprint({ ...parsed, tickets: [...parsed.tickets] }, brief, root));
  assert.notEqual(print, approachCallerFingerprint({ ...parsed, tickets: ["CAI-1"] }, brief, root));
  assert.notEqual(print, approachCallerFingerprint({ ...parsed, list: "crucible" }, brief, root));
});

void test("the approach roster falls back to the built-in list only when nothing is saved", () => {
  const fallback = resolveSettings(noCairnAnswer);
  assert.deepEqual(fallback.approach.map(row => row.seat.id), ["codex", "claude-opus", "claude-fable", "gemini-neon", "muse-ember", "qwen3.8"]);
  assert.equal(fallback.modelSettings.source, "default");
  const document = defaultReviewModelSettings();
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "b".repeat(64), readAt, savedAt: readAt, savedBy: "fixture",
    document: { ...document, approach: document.approach.map(row => row.provider === "gateway" ? { ...row, model: "qwen3.7" } : row) },
    previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const saved = resolveSettings({ status: "saved-copy", copy: reading });
  assert.deepEqual(saved.modelSettings, { source: "saved-copy", revision: reading.revision, readAt });
  assert.equal(saved.approach.find(row => row.provider === "gateway")?.seat.model, "qwen3.7");
  assert.equal(saved.crucible.find(row => row.provider === "codex")?.seat.model, "gpt-6.3-astra");
});

void test("crucible resolves from its own Settings list and off or excess reviewers are refused", context => {
  const { prompt } = requestSandbox(context);
  const document = defaultReviewModelSettings();
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "c".repeat(64), readAt, savedAt: readAt, savedBy: "fixture", document, previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const settings = resolveSettings({ status: "saved-copy", copy: reading });
  const codexId = reviewSeatIdentity("approach", "codex", "gpt-6.3-astra", "max").id;
  const parsed = parseApproachOptions([...approachArgs(prompt, "approach-crucible").slice(0, -1), codexId, "--list", "crucible"]);
  if (parsed === "help") assert.fail("Expected approach options");
  assert.deepEqual(resolveApproachSeats(parsed, settings.crucible).seats.map(seat => [seat.id, seat.model]), [[codexId, "gpt-6.3-astra"]]);
  const off = resolveSettings({ status: "saved-copy", copy: { ...reading, document: { ...document,
    approach: document.approach.map(row => row.provider === "gateway" ? { ...row, on: false } : row) } } });
  const gatewayOnly = parseApproachOptions([...approachArgs(prompt, "approach-off").slice(0, -1), "qwen3.8"]);
  if (gatewayOnly === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(gatewayOnly, off.approach), /Approach seat qwen3\.8 is off/u);
  const many: readonly ResolvedApproachRow[] = Array.from({ length: 21 }, (_unused, index) => ({ seat: { id: `seat-${index}`, kind: "gateway" as const,
    model: `model-${index}`, effort: "default", billing: "yo gateway" }, selection: "default" as const, provider: "gateway" as const }));
  const excess = parseApproachOptions([...approachArgs(prompt, "approach-many").slice(0, -1), many.map(row => row.seat.id).join(",")]);
  if (excess === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(excess, many), /at most 20 reviewers \(selected 21\)/u);
});

void test("saved Settings choose the approach reviewers once and a repeat replays without reading them again", posix, async context => {
  const { prompt, openAdmission, directory } = await approachGateway(context, () => "APPROVE");
  const document = defaultReviewModelSettings();
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "d".repeat(64), readAt, savedAt: readAt, savedBy: "fixture",
    document: { ...document, approach: document.approach.map(row => row.provider === "gateway" ? { ...row, model: "qwen3.7" } : row) },
    previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const readSettings = context.mock.fn(() => Promise.resolve<ReviewModelSettingsAnswer>({ status: "saved-copy", copy: reading }));
  const derivedId = reviewSeatIdentity("approach", "gateway", "qwen3.7", "default").id;
  const args = [...approachArgs(prompt, "approach-configured").slice(0, -1), derivedId];
  const execution = { openAdmission, admissionDirectory: directory, readSettings };
  const output: string[] = [];
  assert.equal(await runReviewPanelCommand(args, line => output.push(line), execution), 0);
  const receipt = JSON.parse(output[0]!) as { seats: { seatId: string; path: string; exitCode: number }[] };
  assert.match(readFileSync(receipt.seats[0]!.path, "utf8"), /^REQUESTED_MODEL: qwen3\.7$/mu);
  const manifest = readReviewRunManifest(join(resolveReviewRunsRoot(), "approach-configured"));
  assert.ok(manifest.kind === "ok" && manifest.manifest.mode === "approach");
  assert.deepEqual(manifest.manifest.settingsUsed, { source: "saved-copy", revision: reading.revision, readAt });
  assert.equal(manifest.manifest.list, "approach");
  assert.equal(readSettings.mock.callCount(), 1);
  const repeated: string[] = [];
  assert.equal(await runReviewPanelCommand(args, line => repeated.push(line), execution), 0);
  assert.deepEqual(repeated, output);
  assert.equal(readSettings.mock.callCount(), 1, "the repeat returned the stored run before Settings were read again");
});

void test("a repeat returns the stored run even when its reviewer was switched off since", posix, async context => {
  const { prompt, openAdmission, directory } = await approachGateway(context, () => "APPROVE");
  const document = defaultReviewModelSettings();
  const readAt = "2027-01-01T00:00:00.000Z";
  const on = { status: "fresh", revision: "f".repeat(64), readAt, savedAt: readAt, savedBy: "fixture", document, previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const off = { ...on, document: { ...document, approach: document.approach.map(row => row.provider === "gateway" ? { ...row, on: false } : row) } } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  let current: ReviewModelSettingsAnswer = { status: "saved-copy", copy: on };
  const readSettings = context.mock.fn(() => Promise.resolve(current));
  const args = [...approachArgs(prompt, "approach-off-replay").slice(0, -1), "qwen3.8"];
  const execution = { openAdmission, admissionDirectory: directory, readSettings };
  const output: string[] = [];
  assert.equal(await runReviewPanelCommand(args, line => output.push(line), execution), 0);
  current = { status: "saved-copy", copy: off };
  const repeated: string[] = [];
  assert.equal(await runReviewPanelCommand(args, line => repeated.push(line), execution), 0);
  assert.deepEqual(repeated, output);
  assert.equal(readSettings.mock.callCount(), 1, "the repeat returned the stored run before Settings were read again");
});

void test("a Settings read error starts no approach reviewer", posix, async context => {
  const { prompt } = requestSandbox(context);
  const code = await runReviewPanelCommand(approachArgs(prompt, "approach-settings-error"), () => assert.fail("Review started"), {
    readSettings: () => Promise.resolve<ReviewModelSettingsAnswer>({ status: "unreadable", error: "Saved copy is damaged" }),
    openAdmission: () => assert.fail("Admission opened"),
  });
  assert.equal(code, 2);
});

void test("a seat off in the default list stays usable when named and reset keeps it so", context => {
  const { prompt } = requestSandbox(context);
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "2".repeat(64), readAt, savedAt: readAt, savedBy: "fixture", document: defaultReviewModelSettings(), previous: null } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const saved = resolveSettings({ status: "saved-copy", copy: reading });
  const fable = parseApproachOptions([...approachArgs(prompt, "approach-fable").slice(0, -1), "claude-fable"]);
  if (fable === "help") assert.fail("Expected approach options");
  assert.deepEqual(resolveApproachSeats(fable, saved.approach).seats.map(seat => [seat.id, seat.effort]), [["claude-fable", "xhigh"]]);
  const paired = parseApproachOptions([...approachArgs(prompt, "approach-fable-pair").slice(0, -1), "claude-opus,claude-fable"]);
  if (paired === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(paired, saved.approach), /Choose one Claude seat/u);
  const reset = resolveSettings({ status: "not-set", revision: "unset", previous: null, readAt });
  assert.deepEqual(resolveApproachSeats(fable, reset.approach).seats.map(seat => seat.id), ["claude-fable"]);
  const unknownInclude = parseApproachOptions([...approachArgs(prompt, "approach-unknown").slice(0, -1), "nobody"]);
  if (unknownInclude === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(unknownInclude, saved.approach),
    /Unknown approach seat in --include: nobody\. Approach seats: codex, claude-opus, claude-fable, gemini-neon, muse-ember, qwen3\.8/u);
  const unknownAsked = parseApproachOptions([...secondRound(prompt, "approach-unknown-asked", "--asked", "qwen3.8,nobody")]);
  if (unknownAsked === "help") assert.fail("Expected approach options");
  assert.throws(() => resolveApproachSeats(unknownAsked, saved.approach),
    /Unknown approach seat in --asked: nobody\. Approach seats:/u);
});

void test("a request ID held by a failed pull request review is refused as a different review", posix, async context => {
  const { prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const admission = await ReviewAdmission.open(directory, fixtureHost());
  const id = "approach-clash";
  admission.admit(id, "fixture", `review-caller-v2:${"a".repeat(64)}`);
  await admission.grant(id, new AbortController().signal);
  await admission.finish(id, true, { exitCode: 2, stdout: "", stderr: "failed review" });
  admission.close();
  const errors: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { errors.push(String(chunk)); return true; });
  const code = await runReviewPanelCommand(approachArgs(prompt, id), () => assert.fail("Stored run replayed"), {
    openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), admissionDirectory: directory, readSettings: noCairnSettings });
  assert.equal(code, 2);
  assert.match(errors.join(""), /Request ID was used for a different review/u);
  assert.equal(existsSync(join(resolveReviewRunsRoot(), id)), false);
});

void test("an added DeepSeek approach reviewer starts at temperature 1 over a repository view", posix, async context => {
  const { prompt, scratch } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const bodies: { model: string; temperature?: number }[] = [];
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      const parsed = JSON.parse(body) as { model: string; temperature?: number };
      bodies.push(parsed);
      response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(parsed.model, "APPROVE"));
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = writeGatewayHeader(scratch, baseUrl);
  const document = defaultReviewModelSettings();
  const readAt = "2027-01-01T00:00:00.000Z";
  const reading = { status: "fresh", revision: "3".repeat(64), readAt, savedAt: readAt, savedBy: "fixture", previous: null,
    document: { ...document, approach: [...document.approach, { provider: "gateway" as const, model: deepseekReviewModelId, effort: "high", on: true }] } } satisfies Extract<ReviewModelSettingsAnswer, { status: "saved-copy" }>["copy"];
  const readSettings = () => Promise.resolve<ReviewModelSettingsAnswer>({ status: "saved-copy", copy: reading });
  const derivedId = reviewSeatIdentity("approach", "gateway", deepseekReviewModelId, "high").id;
  const checkout = join(scratch, "plan");
  mkdirSync(checkout);
  gitIn(checkout, ["init", "--quiet"]);
  writeFileSync(join(checkout, "plan.md"), "The judged plan.\n");
  gitIn(checkout, ["add", "plan.md"]);
  gitIn(checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "plan"]);
  const commit = gitIn(checkout, ["rev-parse", "HEAD"]).trim();
  const output: string[] = [];
  const code = await runReviewPanelCommand([...approachArgs(prompt, "approach-deepseek").slice(0, -1), `${derivedId},muse-ember`, "--repo", checkout, "--commit", commit],
    line => output.push(line), { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), admissionDirectory: directory, readSettings });
  assert.equal(code, 0, output.join(""));
  assert.equal(bodies[0]?.model, deepseekReviewModelId);
  assert.equal(bodies[0]?.temperature, 1);
});
