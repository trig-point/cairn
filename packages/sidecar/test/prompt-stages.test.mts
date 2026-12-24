import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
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
