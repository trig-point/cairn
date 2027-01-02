import { defaultReviewModelSettings, reviewModelSettingsSchema, reviewSeatIdentity } from "@cairn/contract";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { riskReadReply, type PanelRunWrite } from "@cairn/contract/review-history-tools";
import { apiStageBudgetMs, fallbackReviewRoster, pausedSeatIds, ReviewAdmission } from "@cairn/critic-harness";
import { runPanel, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions, quickPanelSeats } from "../src/review-panel/options.ts";
import { decidePanel } from "../src/review-panel/panel-choice.ts";
import type { PanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { resolveReviewRunsRoot } from "../src/review-panel/run-state.ts";
import { runShipReviewCommand } from "../src/review-panel/ship-review.ts";
import type { PanelSend } from "../src/review-request.ts";
import { gitIn, poolClaude, posix, repoAnswer, storedRunFixture } from "./support/review-panel-fixtures.mts";

const fullPanelIds = [
  "codex-gpt-6.2-sol", "glm-gw", "sonnet", "deepseek-v4.1-flash-1214-gw",
  "kimi-k3.1-pro-gw", "qwen3.8-gw", "conventions", "neon-agy",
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
    ["auto-none-unknown", { level: "none", reasons: ["ordinary"] }, "full", "none", "the host gave no recognized reason to skip review"],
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

void test("auto replay refuses a new checkout head before asking for risk or a worker", posix, async context => {
  const fixture = await autoFixture(context);
  const id = "auto-head-replay";
  assert.equal((await fixture.auto(id)).exitCode, 0);
  writeFileSync(join(fixture.repo, "new.txt"), "another commit");
  fixture.commit();
  fixture.asked.length = 0;
  const replay = await fixture.auto(id, { askWhoWorks: () => assert.fail("Asked for a worker") });
  assert.deepEqual([replay.exitCode, replay.output, fixture.asked], [2, [], []]);
  assert.match(replay.said, /Request ID was used for a different review/u);
  assert.equal(fixture.sent.length, 1);
});

void test("an older queued automatic request keeps its fingerprint through selection", posix, async context => {
  const fixture = await autoFixture(context);
  const id = "legacy-auto-queue";
  const prompt = readFileSync(fixture.prompt, "utf8");
  const fingerprint = createHash("sha256").update(JSON.stringify(["review-panel-auto-v1", fixture.repo, "main", "origin",
    null, 1_200_000, "undetermined", null, null, null, null, prompt])).digest("hex");
  const owner = await fixture.execution.openAdmission();
  context.after(() => owner.close());
  assert.equal(owner.admit(id, "legacy-profile", fingerprint).kind, "queued");
  const run = await fixture.auto(id, {
    openAdmission: async () => {
      const admission = await fixture.execution.openAdmission();
      const lookup = admission.lookup.bind(admission);
      context.mock.method(admission, "lookup", (...args: Parameters<typeof lookup>) => {
        const state = lookup(...args);
        if (state?.kind === "wait") void owner.finish(id, true);
        return state;
      });
      const admit = admission.admit.bind(admission);
      context.mock.method(admission, "admit", (...args: Parameters<typeof admit>) => {
        assert.equal(args[2], fingerprint);
        return admit(...args);
      });
      return admission;
    },
  });
  assert.equal(run.exitCode, 0, run.said);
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
  const { auto, asked, quickSeats, head, args, execution, prompt, errors } = await autoFixture(context);
  const quick = await auto("paused-later", {}, "--expected-head", head);
  assert.deepEqual([quick.status, quick.seats], ["passed", quickSeats]);
  const roster = fallbackReviewRoster.map(row => row.seat.id === "sonnet" ? { ...row, selection: "paused" as const } : row);
  assert.throws(() => parseReviewPanelOptions(args("new-paused", "--include", "sonnet"), roster), /Seat sonnet is paused/u);
  const runWithPause = async (id: string) => {
    const options = parseReviewPanelOptions(args(id, "--panel", "auto", "--expected-head", head), roster);
    assert.ok(options !== "help");
    const output: string[] = [];
    const exitCode = await runPanel(options, readFileSync(prompt, "utf8"), line => output.push(line), execution);
    return { exitCode, output };
  };
  errors.length = 0;
  const fresh = await runWithPause("new-paused");
  assert.match(errors.join(""), /quick reviewer sonnet is paused/u);
  assert.ok(fresh.output.length === 1);
  assert.ok(!(JSON.parse(fresh.output[0]!) as PanelEnvelope).selectedSeatIds.includes("sonnet"));
  asked.length = 0;
  const again = await runWithPause("paused-later");
  assert.deepEqual([again.exitCode, again.output, asked], [0, quick.output, []], errors.join(""));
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
  assert.deepEqual([missing.seats, /quick reviewer sonnet: claude launcher is unavailable/u.test(missing.said)], [full, true], missing.said);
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

void test("quickPanelSeats rejects opt-in reviewers", () => {
  for (const id of ["muse-ember-1.1", "musewonder-1.0", "ember1-gw", "minimax-m3.1-flash-gw"] as const) {
    assert.equal(quickPanelSeats(["sonnet", id]), `quick reviewer ${id} is opt-in`, id);
  }
});

void test("automatic review uses the saved fast roster instead of the host's old seat names", posix, async context => {
  const fixture = await autoFixture(context);
  const document = defaultReviewModelSettings();
  document.fast = document.fast.map(row => row.provider === "codex" ? { ...row, effort: "high" } : row);
  const readAt = "2027-01-01T00:00:00.000Z";
  fixture.says({ quickSeats: ["old-seat"] });
  const review = await fixture.auto("configured-fast", { readSettings: () => Promise.resolve({
    status: "fresh", revision: "a".repeat(64), savedAt: readAt, readAt, savedBy: "fixture", previous: null, notOffered: [], document,
  }) });
  const expected = [...document.fast.map(row => reviewSeatIdentity("review", row.provider, row.model, row.effort).id), "conventions"];
  assert.deepEqual([review.exitCode, review.seats], [0, expected], review.said);
  assert.deepEqual(fixture.sent[0]?.arguments.fastSeatIds, expected);
  assert.equal(fixture.sent[0]?.arguments.modelSettings?.source, "host");
  assert.deepEqual(fixture.sent[0]?.arguments.setUp?.map(row => row.seatId).sort(),
    [...fullPanelIds, "codex-gpt-6.1-terra", "opus", "hydrogen-agy"].sort());
});


void test("automatic review checks the timeout against the fast reviewers it will launch", posix, async context => {
  const { auto, beforeGrant, execution, prompt, says } = await autoFixture(context);
  const defaults = defaultReviewModelSettings();
  const gateway = defaults.full.find(row => row.provider === "gateway" && row.on);
  assert.ok(gateway);
  const cliFull = [...defaults.cheap, ...["gpt-6.1-sol", "gpt-6.0-astra"].map(model =>
    ({ provider: "codex" as const, model, effort: "xhigh", on: true }))];
  const readAt = "2027-01-01T00:00:00.000Z";
  const settings = (input: typeof defaults) => {
    const document = reviewModelSettingsSchema.parse(input);
    return () => Promise.resolve({ status: "fresh" as const, revision: "a".repeat(64), savedAt: readAt,
      readAt, savedBy: "fixture", previous: null, notOffered: [], document });
  };
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:9/v1";
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prompt;
  const flags = ["--timeout-ms", String(apiStageBudgetMs + 1)];
  const configured = { readSettings: settings(defaults) };
  const quick = await auto("long-cli-fast", configured, ...flags);
  assert.deepEqual([quick.exitCode, quick.seats], [0, quickPanelIds], quick.said);

  const refused = async (id: string, readSettings: ReturnType<typeof settings>) => {
    const result = await auto(id, { readSettings, openAdmission: beforeGrant(() => assert.fail("Review reached admission grant")) }, ...flags);
    assert.deepEqual([result.exitCode, result.output], [2, []]);
    assert.ok(result.said.includes(`--timeout-ms must be between 1 and ${apiStageBudgetMs}`), result.said);
    assert.equal(await ReviewAdmission.requestFingerprint(id, execution.admissionDirectory), undefined);
  };
  says({ level: "full" });
  await refused("long-gateway-full", configured.readSettings);
  says({});
  await refused("long-gateway-fast", settings({ ...defaults, full: cliFull, fast: [...defaults.fast, gateway] }));
});
