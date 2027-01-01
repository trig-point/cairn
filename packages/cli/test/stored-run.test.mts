import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { panelRunInput } from "@cairn/contract/review-history-tools";
import { buildPanelEnvelope, type PanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { REVIEW_SERVICE_VERSION } from "@cairn/review-store";
import { readReviewRunManifest } from "../src/review-panel/run-state.ts";
import { parseReviewPanelOptions } from "../src/review-panel/options.ts";
import { runReviewPanelCommand } from "../src/review-panel/command.ts";
import { draftPanelRun, panelStopCode, savePanelRun } from "../src/review-panel/stored-run.ts";
import { type HistoryAsk, type PanelSend } from "../src/review-request.ts";
import { echoingCodex, gitIn, posix, storedRunFixture } from "./support/review-panel-fixtures.mts";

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

void test("an admission finish failure overwrites the pending delivery with a failed run", posix, async context => {
  const fixture = await storedRunFixture(context);
  const id = "finish-failed-run";
  const exit = await runReviewPanelCommand(["--request-id", id, "--repo", fixture.repo, "--base-remote", "fixture",
    "--include", "codex-gpt-6.2-sol"], () => assert.fail("Printed a finished review"), {
    ...fixture.execution, openAdmission: async () => {
      const admission = await fixture.execution.openAdmission();
      const finish = admission.finish.bind(admission);
      admission.finish = async (...args) => {
        await finish(args[0], args[1]);
        throw new Error("fixture finish failure");
      };
      return admission;
    },
  });
  assert.equal(exit, 2);
  assert.match(fixture.errors.join(""), /Review result could not be recorded/u);
  assert.deepEqual(fixture.sent.map(({ arguments: run }) => [run.complete, run.stopCode]), [[false, "failed"]]);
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

void test("a panel with no verdict exits 2 and replays its failed result without starting again", posix, async context => {
  const fixture = await storedRunFixture(context);
  const starts = join(fixture.repo, "..", "seat-starts");
  fixture.seatAlso(`fs.appendFileSync(${JSON.stringify(starts)}, "started\\n"); console.error("HTTP 429"); process.exit(1);`);
  const requestId = "no-verdict";
  const first = await fixture.run(requestId);
  assert.match(fixture.errors.join(""), /^No reviewer gave a verdict\.$/mu);
  fixture.errors.length = 0;
  const replay = await fixture.run(requestId);
  const envelope = JSON.parse(first.output[0]!) as PanelEnvelope;
  assert.equal(first.exitCode, 2);
  assert.equal(envelope.verdictSeatCount, 0);
  assert.equal(envelope.panelStatus, "failed");
  assert.deepEqual(envelope.seats.map(seat => seat.outcome.status), ["unavailable"]);
  assert.match(fixture.errors.join(""), /^No reviewer gave a verdict\.$/mu);
  assert.equal(fixture.sent.length, 1);
  const stored = panelRunInput.parse(fixture.sent[0]!.arguments);
  assert.deepEqual([stored.complete, stored.stopCode], [false, "failed"]);
  assert.ok(envelope.sidecarRunDir);
  const manifest = readReviewRunManifest(envelope.sidecarRunDir);
  assert.equal(manifest.kind, "ok");
  assert.equal(manifest.manifest.status, "failed");
  assert.deepEqual(replay, first);
  assert.equal(readFileSync(starts, "utf8"), "started\n");
});

void test("one verdict from three seats still exits 0 with a failed panel", posix, async context => {
  const fixture = await storedRunFixture(context);
  const gateway = process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
  const header = process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE;
  context.after(() => {
    if (gateway === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
    else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = gateway;
    if (header === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE;
    else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = header;
  });
  const headerFile = join(fixture.repo, "..", "fixture.header");
  writeFileSync(headerFile, "Authorization: Bearer fixture-only\n", { mode: 0o600 });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:1/v1";
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = headerFile;
  const result = await fixture.run("one-verdict", "--include", "qwen3.8,glm-5.3");
  assert.equal(result.output.length, 1, fixture.errors.join(""));
  const envelope = JSON.parse(result.output[0]!) as PanelEnvelope;
  assert.deepEqual([result.exitCode, envelope.verdictSeatCount, envelope.panelStatus, envelope.seats.length], [0, 1, "failed", 3]);
  assert.ok(envelope.seats.every(seat => !seat.notSetUp));
});

void test("a verdict from an observer alone still exits 0", posix, async context => {
  const fixture = await storedRunFixture(context);
  const gateway = process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
  context.after(() => {
    if (gateway === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
    else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = gateway;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:1/v1";
  const result = await fixture.run("observer-verdict", "--exclude", "codex-gpt-6.2-sol", "--include", "codex-gpt-6.1-terra");
  assert.equal(result.output.length, 1, fixture.errors.join(""));
  const envelope = JSON.parse(result.output[0]!) as PanelEnvelope;
  assert.deepEqual(envelope.seats.map(({ id, voteWeight, outcome }) => [id, voteWeight, outcome.verdict]),
    [["codex-gpt-6.1-terra", 0, "SHIP"]]);
  assert.equal(envelope.verdictSeatCount, 0);
  assert.equal(result.exitCode, 0);
  assert.doesNotMatch(fixture.errors.join(""), /^No reviewer gave a verdict\.$/mu);
});

void test("cairn review-panel stores pullRequest only when --pr is passed and validates --pr and --pr-repo", posix, async context => {
  const baseArgs = ["--prompt-file", "focus.md", "--request-id", "pr-options-check", "--include", "codex-gpt-6.2-sol"];
  assert.throws(() => parseReviewPanelOptions([...baseArgs, "--pr", "0"]), /--pr must be the pull request's number/u);
  assert.throws(() => parseReviewPanelOptions([...baseArgs, "--pr", "abc"]), /--pr must be the pull request's number/u);
  assert.throws(() => parseReviewPanelOptions([...baseArgs, "--pr-repo", "owner/repo"]), /--pr-repo requires --pr/u);
  assert.throws(() => parseReviewPanelOptions([...baseArgs, "--pr", "12", "--pr-repo", "not-a-repo"]), /--pr-repo must be owner\/name/u);

  const fixture = await storedRunFixture(context);
  assert.equal((await fixture.run("no-pr-run")).exitCode, 0);
  assert.equal(fixture.sent[0]!.arguments.pullRequest, undefined);

  assert.equal((await fixture.run("with-pr-run", "--pr", "42")).exitCode, 0);
  assert.deepEqual(fixture.sent[1]!.arguments.pullRequest, { repository: "owner/repo", number: 42 });

  assert.equal((await fixture.run("with-pr-repo-run", "--pr", "42", "--pr-repo", "Owner/Other")).exitCode, 0);
  assert.deepEqual(fixture.sent[2]!.arguments.pullRequest, { repository: "owner/other", number: 42 });

  fixture.errors.length = 0;
  assert.equal((await fixture.run("with-pr-run", "--pr", "43")).exitCode, 2);
  assert.match(fixture.errors.join(""), /Request ID was used for a different review/u);
});

void test("the panel draft and envelope carry the PR review service version", async () => {
  const git = (...args: string[]) => Promise.resolve(args[0] === "config"
    ? "owner/repo"
    : args[0] === "merge-base" ? `${"a".repeat(40)}\n`
    : args[0] === "diff" ? "a.ts\0"
    : "b".repeat(40));
  const draft = await draftPanelRun(git, {
    runId: "version-run", baseRemote: "origin", targetBranch: "main", head: "c".repeat(40), base: "a".repeat(40),
    cleanBefore: true, filesNotInPatch: [], brief: "Review it", setUp: [], setUpAt: "2026-01-01T00:00:00.000Z",
    seats: [{ askedModel: "model-x", askedEffort: "high", votes: true, cannotRunHere: false, result: {
      seat: { id: "codex", displayName: "Codex", model: "model-x", metered: false, transport: "cli" },
      startedAt: "2026-01-01T00:00:00.000Z", durationMs: 5, durationSource: "reported", timedOut: false,
      outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } } }],
  });
  assert.equal(draft.reviewServiceVersion, REVIEW_SERVICE_VERSION);
  const envelope = buildPanelEnvelope([], {
    targetBranch: "main", baseRef: "main", snapshot: null,
    billing: { detected: "work", requested: "work", overridden: false, useGateway: false, chargedPools: [], warnings: [] },
    selectedSeatIds: [], expectedSeats: 0,
  });
  assert.equal(envelope.reviewServiceVersion, REVIEW_SERVICE_VERSION);
});

void test("a host that refuses the service version gets the same run without it and stores it", posix, async context => {
  const fixture = await storedRunFixture(context);
  fixture.answers({ kind: "unreached", why: "host down" });
  assert.equal((await fixture.run("fallback-run")).exitCode, 0);
  const saved = JSON.parse(readFileSync(join(fixture.unsentRoot, "fallback-run.json"), "utf8")) as { arguments: { reviewServiceVersion?: string } };
  assert.equal(saved.arguments.reviewServiceVersion, REVIEW_SERVICE_VERSION);
  const attempts: Record<string, unknown>[] = [];
  (fixture.execution as { sendPanelRun: PanelSend }).sendPanelRun = (operation) => {
    const args = operation.arguments as unknown as Record<string, unknown>;
    attempts.push(args);
    return Promise.resolve(args.reviewServiceVersion === undefined
      ? { kind: "stored" } as const : { kind: "refused" as const, why: "Unrecognized key", code: "BAD_INPUT" });
  };
  assert.deepEqual(await fixture.store("fallback-run"), { exitCode: 0, output: ["Stored review run fallback-run"] });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]!.reviewServiceVersion, REVIEW_SERVICE_VERSION);
  assert.equal(attempts[1]!.reviewServiceVersion, undefined);
  assert.deepEqual(fixture.unsent(), []);
});
