import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import type { ServerMessage } from "@cairn/contract";
import { drainMicrotasks } from "./spawn-stages-harness.mts";
import {
  OCCURRENCE_REQUEST_ID,
  PROMPT_POLL_INTERVAL_MS,
  PROMPT_START_TIMEOUT_MS,
  PROMPT_TEXT,
  runOccurrenceToDeadline,
  runToDeadline,
  startOccurrenceHandler,
  startOccurrencePromptRun,
  startPromptRun,
} from "./prompt-stages-harness.mts";

void test("written bytes with no reaction show delivered, then pending with the time waited", async () => {
  const run = await startPromptRun({ initialWorking: false, readRecent: () => Promise.resolve("earlier output") });
  assert.deepEqual(run.frames.map((frame) => frame.type), ["prompt.delivered"]);

  const finalFrame = await runToDeadline(run);

  assert.deepEqual(run.frames.map((frame) => frame.type), ["prompt.delivered", "prompt.pending"]);
  assert.equal(finalFrame.type === "prompt.pending" ? finalFrame.waitedMs : undefined, PROMPT_START_TIMEOUT_MS);
  assert.match(finalFrame.type === "prompt.pending" ? finalFrame.deliveryNote ?? "" : "", /could not establish a prompt text baseline/u);
  assert.equal(run.watchers(), 0);
});

void test("a starting agent's prompt moves to started when its terminal changes to working", async () => {
  const run = await startOccurrencePromptRun({ initialWorking: false });
  run.clock.advance(PROMPT_POLL_INTERVAL_MS);
  await drainMicrotasks();

  run.reportWorking(true);
  await drainMicrotasks();

  const settlement = run.settlement();
  assert.equal(settlement?.type, "prompt.accepted");
  assert.equal(settlement?.type === "prompt.accepted" ? settlement.startedBy : undefined, "working");
  assert.equal(settlement?.requestId, OCCURRENCE_REQUEST_ID);
  assert.equal(run.watchers(), 0);
});

function settlementOf(frames: readonly ServerMessage[]): ServerMessage | undefined {
  return frames.find((frame) => frame.type === "prompt.accepted" || frame.type === "prompt.pending");
}

void test("two prompts to one starting agent: one change to working starts only the prompt written before it", async () => {
  const run = startOccurrenceHandler({ initialWorking: false });
  const first = run.send("occurrence-first", "first prompt");
  const second = run.send("occurrence-second", "second prompt");
  await drainMicrotasks();
  assert.deepEqual(run.writes, ["first prompt"]);

  run.reportWorking(false);
  run.reportWorking(true);
  await drainMicrotasks();
  run.reportWorking(false);
  await runOccurrenceToDeadline(run, { settlement: () => settlementOf(second.frames) });

  assert.equal(settlementOf(first.frames)?.type, "prompt.accepted");
  assert.equal(settlementOf(second.frames)?.type, "prompt.pending");
  assert.deepEqual(run.writes, ["first prompt", "second prompt"]);
  assert.deepEqual(second.frames.map((frame) => frame.type), ["keys.accepted", "prompt.pending"]);
  assert.equal(run.watchers(), 0);
});

void test("a session prompt whose lease was released is never started by a later change to working", async () => {
  const run = await startPromptRun({ initialWorking: false });

  run.releaseLease();
  run.reportWorking(true);
  const finalFrame = await runToDeadline(run);

  assert.equal(finalFrame.type, "prompt.pending");
  assert.equal(finalFrame.type === "prompt.pending" ? finalFrame.deliveryNote : undefined, "the lease moved before a start was seen");
});

void test("a starting agent's prompt keeps its watch when the same owner's lease carries to the bound session", async () => {
  const run = await startOccurrencePromptRun({ initialWorking: false });

  run.transferToSession();
  run.reportWorking(true);
  await runOccurrenceToDeadline(run, run);

  assert.equal(settlementOf(run.frames)?.type, "prompt.accepted");
});

function composerProbe(kind: "claude" | "codex", captured: string, frameShaped: boolean): string {
  if (!frameShaped) return "inspect the pending task";
  if (kind === "codex") return "›\n\n›";
  const composerRule = captured.split(/\r?\n/u).find(line => /^─{10,}\s*$/u.test(line));
  assert.ok(composerRule);
  return `\n${composerRule}\n❯`;
}

const CLAUDE_EFFORT_CAPTURE = "../../connector/test/fixtures/claude-input/idle-effort-badge.txt";

void test("Claude confirms submitted text with a medium effort badge on the upper rule", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const captured = await readFile(new URL("fixtures/claude-input/onrule-medium-director.txt", import.meta.url), "utf8");
  const submitted = `❯ ${PROMPT_TEXT}\n${captured}`;
  const run = startOccurrenceHandler({ initialWorking: false, readRecent: () => Promise.resolve(run.writes.length === 0 ? captured : submitted) });
  const sent = run.send("medium-effort-composer", PROMPT_TEXT);
  await drainMicrotasks();
  await runOccurrenceToDeadline(run, sent);
  const final = await sent.finished;
  assert.equal(final.type === "prompt.accepted" ? final.startedBy : "deliveryNote" in final ? final.deliveryNote : final.type, "text");
});

void test("Claude submission rejects malformed composer borders", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const captured = await readFile(new URL(CLAUDE_EFFORT_CAPTURE, import.meta.url), "utf8");
  const badge = "● high · /effort";
  const badgedRule = captured.split("\n").find(line => line.includes(badge));
  assert.ok(badgedRule);
  const bareRule = "─".repeat(badgedRule.length);
  const frame = `${badgedRule}\n❯\n${bareRule}`;
  assert.ok(captured.includes(frame));
  const variants = [
    ["unrelated upper label", frame.replace(badge, "Notes".padEnd(badge.length))],
    ["badge on lower rule", `${bareRule}\n❯\n${badgedRule}`],
    ...["━ high · /effort", "┄ medium · /effort", "🔵 high · /effort"].map((label) => {
      const upper = badgedRule.replace(badge, label);
      return [label, `${upper}\n❯\n${"─".repeat(upper.length)}`] as const;
    }),
  ] as const;
  const settlements = [];
  for (const [shape, malformed] of variants) {
    const observed = `❯ ${PROMPT_TEXT}\nDone\n${captured.replace(frame, malformed)}`;
    const run = startOccurrenceHandler({ initialWorking: false, readRecent: () => Promise.resolve(run.writes.length === 0 ? captured : observed) });
    const sent = run.send("malformed-composer", PROMPT_TEXT);
    await drainMicrotasks();
    await runOccurrenceToDeadline(run, sent);
    settlements.push([shape, (await sent.finished).type]);
  }
  assert.deepEqual(settlements, variants.map(([shape]) => [shape, "prompt.pending"]));
});

for (const [label, kind, file] of [
  ["claude", "claude", "./fixtures/prompt/claude-windows-idle.txt"],
  ["claude effort badge", "claude", CLAUDE_EFFORT_CAPTURE],
  ["codex", "codex", "./fixtures/prompt/codex-mac-idle-plain.txt"],
  ["codex replica", "codex", "./fixtures/prompt/codex-windows-idle-ansi.txt"],
] as const) {
for (const route of ["occurrence", "session"] as const) {
for (const observation of ["held", "history-and-held", "submitted", "unknown-frame", "wrapped-held", "frame-shaped-held"] as const) {
  void test(`captured ${label} ${route} composer confirms only submitted text: ${observation}`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
    const captured = stripVTControlCharacters(await readFile(new URL(file, import.meta.url), "utf8"));
    const prompt = composerProbe(kind, captured, observation === "frame-shaped-held");
    const marker = kind === "claude" ? "❯" : "›";
    const held = captured.replace(kind === "claude" ? /\n❯\n/u : /\n› Ask Codex to do anything\n/u, `\n${marker} ${prompt.replaceAll("\n", "\n  ")}\n`);
    const history = observation === "history-and-held" ? `${marker} ${prompt}\nSelect a previous result\n` : "";
    const initial = history + (observation === "submitted" ? held : captured);
    const observed = observation === "submitted" ? `${marker} ${prompt}\nDone\n${captured}`
      : observation === "history-and-held" ? `${history}${held}`
      : observation === "unknown-frame" ? `${marker} ${prompt}`
      : observation === "wrapped-held" ? held.replace(prompt, "inspect the\n  pending task") : held;
    const run = startOccurrenceHandler({ initialWorking: false, readRecent: () => Promise.resolve(run.writes.length === 0 ? initial : observed) });
    let sessionResult: ServerMessage | undefined;
    if (route === "session") run.transferToSession();
    const sent = route === "occurrence" ? run.send("captured-composer", prompt) : {
      finished: run.sendSessionPrompt("captured-composer", prompt).then(result => { sessionResult = result; return result; }),
      settlement: () => sessionResult,
    };
    await drainMicrotasks();
    await runOccurrenceToDeadline(run, sent);
    const final = await sent.finished;
    assert.equal(final.type, observation === "submitted" ? "prompt.accepted" : "prompt.pending");
    if (final.type === "prompt.accepted") assert.equal(final.startedBy, "text");
    if ("frames" in sent) assert.deepEqual(sent.frames.map(frame => frame.type), ["keys.accepted", final.type]);
    assert.deepEqual(run.writes, [prompt]);
    assert.equal(run.watchers(), 0);
  });
}
}
}

const SETUP_CHECK_NAME = "setup-check-0123456789abcdef0123";
const UNDRAWN_SCREEN = "Starting up";

/** A new agent's pane: not drawn yet on the first read, then its box, then whatever the write left. */
async function startFirstPrompt(sign: Readonly<{ kickoff?: true; agentName?: string; agentKind?: string }>, after: "submitted" | "held" | "untouched", undrawn = 1) {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  const writes: number[] = [];
  let reads = 0;
  const screens = {
    submitted: `> ${PROMPT_TEXT}\n${composer}`,
    held: composer.replace(/\n❯[^\n]*\n/u, `\n❯ ${PROMPT_TEXT}\n`),
    untouched: composer,
  };
  const run = await startPromptRun({
    ...sign,
    initialWorking: true,
    onSubmit: () => { writes.push(reads); },
    readRecent: () => {
      reads += 1;
      if (writes.length > 0) return Promise.resolve(screens[after]);
      return Promise.resolve(reads <= undrawn ? UNDRAWN_SCREEN : composer);
    },
  });
  const finish = async (): Promise<ServerMessage> => {
    for (let step = 0; step < 40 && run.settled() === undefined; step += 1) {
      run.clock.advance(PROMPT_POLL_INTERVAL_MS);
      await drainMicrotasks();
      run.reportWorking(false);
    }
    return await run.finished;
  };
  return { run, writes, finish };
}

async function assertStartedByText(sign: Readonly<{ kickoff?: true; agentName?: string }>): Promise<void> {
  const { writes, finish } = await startFirstPrompt(sign, "submitted");

  const final = await finish();

  assert.equal(final.type === "prompt.accepted" ? final.startedBy : "deliveryNote" in final ? final.deliveryNote : final.type, "text");
  assert.equal(writes.length, 1);
}

async function assertStillPending(after: "submitted" | "held" | "untouched", undrawn = 1): Promise<ServerMessage> {
  const { writes, finish } = await startFirstPrompt({ agentName: SETUP_CHECK_NAME }, after, undrawn);

  const final = await finish();

  assert.equal(final.type, "prompt.pending");
  assert.equal(writes.length, 1);
  return final;
}

void test("a setup check's first prompt to an agent already read as running is seen started by its text", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await assertStartedByText({ agentName: SETUP_CHECK_NAME });
});

void test("a lane's first prompt to an agent already read as running is seen started by its text", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await assertStartedByText({ kickoff: true, agentName: "review-lane" });
});

void test("a first prompt whose screen is never recognised stays pending with the missing count", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const final = await assertStillPending("submitted", Number.POSITIVE_INFINITY);

  assert.match(final.type === "prompt.pending" ? final.deliveryNote ?? "" : "", /could not establish a prompt text baseline/u);
});

void test("a first prompt that a busy agent never takes stays pending", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await assertStillPending("untouched");
});

void test("a first prompt left in the input box stays pending", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await assertStillPending("held");
});

void test("a reply to a running agent is written after one read of an unrecognised screen", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { run, writes, finish } = await startFirstPrompt({ agentName: "review-lane" }, "submitted");

  assert.deepEqual(writes, [1]);
  assert.equal(run.clock.nowMs, 0);
  assert.equal((await finish()).type, "prompt.pending");
});

void test("a first prompt to a kind whose screen cannot be recognised is written after one read", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { run, writes, finish } = await startFirstPrompt({ kickoff: true, agentName: "review-lane", agentKind: "gemini" }, "submitted");

  assert.deepEqual(writes, [1]);
  assert.equal(run.clock.nowMs, 0);
  assert.equal((await finish()).type, "prompt.pending");
});

const CODEX_CAPTURES = new URL("./fixtures/prompt/", import.meta.url);

async function codexCapture(name: string): Promise<string> {
  return stripVTControlCharacters(await readFile(new URL(name, CODEX_CAPTURES), "utf8"));
}

/** A new Codex: not drawn on the first read, then its fresh-start box, then the sent prompt above that box. */
async function codexFirstScreens(): Promise<{ read: (written: boolean) => Promise<string>; reads: () => number }> {
  const fresh = await codexCapture("codex-0.174.0-fresh-start-idle-ansi.txt");
  const submitted = fresh.replace(/\n(─{10,}\r?\n› Ask Codex to do anything)/u, `\n› ${PROMPT_TEXT}\n\n$1`);
  assert.notEqual(submitted, fresh);
  let reads = 0;
  return {
    reads: () => reads,
    read: (written) => {
      reads += 1;
      if (written) return Promise.resolve(submitted);
      return Promise.resolve(reads === 1 ? UNDRAWN_SCREEN : fresh);
    },
  };
}

/** Steps far past the write's own waits, so a prompt that is never confirmed settles and fails instead of hanging. */
async function stepUntilSettled(clock: { advance: (stepMs: number) => void }, settled: () => ServerMessage | undefined): Promise<void> {
  for (let step = 0; step < 600 && settled() === undefined; step += 1) {
    clock.advance(PROMPT_POLL_INTERVAL_MS);
    await drainMicrotasks();
  }
}

void test("a new Codex 0.174 takes its first prompt as soon as its ruled box is drawn", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const screens = await codexFirstScreens();
  const writes: number[] = [];
  const run = await startPromptRun({
    agentName: SETUP_CHECK_NAME, agentKind: "codex", initialWorking: true,
    onSubmit: () => { writes.push(screens.reads()); },
    readRecent: () => screens.read(writes.length > 0),
  });

  await stepUntilSettled(run.clock, run.settled);
  const final = await run.finished;

  assert.equal(final.type === "prompt.accepted" ? final.startedBy : "deliveryNote" in final ? final.deliveryNote : final.type, "text");
  assert.deepEqual(writes, [2]);
});

void test("a new Codex with no session yet takes its first keys once its box is drawn", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const screens = await codexFirstScreens();
  const writes: number[] = [];
  const run = startOccurrenceHandler({
    kickoff: true, agentKind: "codex", initialWorking: true,
    onSubmit: () => { writes.push(screens.reads()); },
    readRecent: () => screens.read(writes.length > 0),
  });
  const sent = run.send("codex-kickoff", PROMPT_TEXT);
  await drainMicrotasks();

  await stepUntilSettled(run.clock, sent.settlement);
  const final = await sent.finished;

  assert.equal(final.type === "prompt.accepted" ? final.startedBy : "deliveryNote" in final ? final.deliveryNote : final.type, "text");
  assert.deepEqual(writes, [2]);
});

/** Whether a submitted prompt can be looked for on each captured Codex screen. */
const CODEX_SCREENS_RECOGNISED: Readonly<Record<string, boolean>> = {
  "codex-0.162.1-branch-status-idle-ansi.txt": true,
  "codex-0.162.1-branch-status-idle-plain.txt": true,
  "codex-0.162.1-new-activity-idle-ansi.txt": false,
  "codex-0.162.1-new-activity-idle-plain.txt": false,
  "codex-0.162.1-queued-question-collapsed-ansi.txt": true,
  "codex-0.162.1-queued-question-collapsed-plain.txt": true,
  "codex-0.162.1-queued-question-long-collapsed-ansi.txt": true,
  "codex-0.162.1-queued-question-long-collapsed-plain.txt": true,
  "codex-0.162.1-queued-question-long-open-ansi.txt": false,
  "codex-0.162.1-queued-question-long-open-plain.txt": false,
  "codex-0.162.1-queued-question-open-ansi.txt": false,
  "codex-0.162.1-queued-question-open-plain.txt": false,
  "codex-0.162.1-resumed-idle-ansi.txt": true,
  "codex-0.162.1-resumed-idle-plain.txt": true,
  "codex-0.162.1-windows-queued-question-footer-only-ansi.txt": true,
  "codex-0.162.1-windows-queued-question-footer-only-plain.txt": true,
  "codex-0.162.1-windows-queued-question-open-ansi.txt": false,
  "codex-0.162.1-windows-queued-question-open-plain.txt": false,
  "codex-0.162.1-windows-queued-question-other-plain.txt": false,
  "codex-0.169.1-idle-ansi.txt": true,
  "codex-0.169.1-working-ansi.txt": true,
  "codex-0.171.0-inline-context-warning-ansi.txt": false,
  "codex-0.171.0-inline-context-warning-draft-ansi.txt": false,
  "codex-0.172.0-resumed-inline-context-ansi.txt": false,
  "codex-0.174.0-draft-ansi.txt": true,
  "codex-0.174.0-fresh-start-idle-ansi.txt": true,
  "codex-0.174.0-idle-ansi.txt": true,
  "codex-0.174.0-question-12h-ansi.txt": true,
  "codex-0.174.0-question-24h-ansi.txt": true,
  "codex-0.174.0-question-placeholder-draft-ansi.txt": true,
  "codex-0.174.0-working-ansi.txt": true,
  "codex-0.175.0-permissions-modal-ansi.txt": false,
  "codex-0.179.0-pasted-brief-ansi.txt": true,
  "codex-mac-approval-ansi.txt": false,
  "codex-mac-idle-ansi.txt": true,
  "codex-mac-idle-plain.txt": true,
  "codex-mac-postanswer-0159-ansi.txt": true,
  "codex-mac-postanswer-0159-plain.txt": true,
  "codex-mac-postturn-idle-ansi.txt": true,
  "codex-mac-prose-question-0159-ansi.txt": true,
  "codex-mac-prose-question-0159-no-tip-derived-ansi.txt": true,
  "codex-mac-prose-question-0159-no-tip-derived-plain.txt": true,
  "codex-mac-prose-question-0159-plain.txt": true,
  "codex-windows-approval-ansi.txt": false,
  "codex-windows-approval-visible.txt": false,
  "codex-windows-idle-ansi.txt": true,
  "codex-windows-queued-question-footer-plain.txt": true,
  "codex-windows-update-prompt-ansi.txt": false,
};

void test("every captured Codex screen is read as a transcript or left alone", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const names = (await readdir(CODEX_CAPTURES)).filter((name) => name.startsWith("codex-")).sort();
  const seen: [string, boolean][] = [];
  for (const name of names) {
    const screen = await codexCapture(name);
    const run = await startPromptRun({ initialWorking: false, readRecent: () => Promise.resolve(screen) });
    const final = await runToDeadline(run);
    seen.push([name, !(final.type === "prompt.pending" && /could not establish a prompt text baseline/u.test(final.deliveryNote ?? ""))]);
  }

  assert.deepEqual(Object.fromEntries(seen), CODEX_SCREENS_RECOGNISED);
});

void test("a draft or a pasted-content row in a ruled box is never counted as sent", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const pasted = await codexCapture("codex-0.179.0-pasted-brief-ansi.txt");
  const marker = /› (\[Pasted Content \d+ chars\])/u.exec(pasted)?.[1] ?? assert.fail("no pasted row");
  for (const [prompt, box] of [[marker, pasted], [PROMPT_TEXT, pasted.replace(marker, PROMPT_TEXT)]] as const) {
    let written = false;
    const empty = box.replace(`› ${prompt}`, "› Ask Codex to do anything");
    const run = await startPromptRun({ prompt, initialWorking: false, onSubmit: () => { written = true; }, readRecent: () => Promise.resolve(written ? box : empty) });

    assert.equal((await runToDeadline(run)).type, "prompt.pending", prompt);
  }
});
