import assert from "node:assert/strict";
import test from "node:test";
import { openAtomicSession, AtomicOpenError, type AtomicSession } from "../src/windows-atomic-client.ts";
import { launchPayload } from "../src/windows-atomic-request.ts";
import { AtomicSessionError } from "../src/windows-atomic-result.ts";
import { verifiedAtomicReceipt } from "../src/windows-atomic-supervisor.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { FakeGuardian, readyPayload, type FakeOptions } from "./support/fake-atomic-guardian.mts";

const RUN = "067910a4-0437-43d9-bcce-d3e0ecca4302";
const BUDGET = { runMs: 20_000, callerRemainingMs: 20_000, graceMs: 10_000 };
const HARD_BOUND_MS = BUDGET.runMs + BUDGET.graceMs;
/** Node's bootstrap deadline for this budget, past the point where the open should have finished and short of the hard bound. */
const BOOTSTRAP_MS = BUDGET.runMs;
const SOURCE = "SOURCE-sentinel";
const ceiling = { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };

async function started(options: Partial<FakeOptions> = {}): Promise<Readonly<{ guardian: FakeGuardian; session: AtomicSession }>> {
  const guardian = new FakeGuardian({ runId: RUN, ...options });
  return { guardian, session: await openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, guardian) };
}

/** Lets the client run until the condition holds; the hang ceiling ends a wait that never finishes. */
async function until(condition: () => boolean): Promise<void> {
  const limit = AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS);
  while (!condition()) {
    limit.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The honest ending: the directory is gone, the terminal frame is sent and both streams end. */
function wind(guardian: FakeGuardian, status = 0, workerExit = 0): void {
  guardian.present.delete(guardian.path);
  guardian.finish(status, workerExit);
  guardian.endStreams();
}

const failure = (wait: Promise<unknown>): Promise<unknown> => wait.then(() => undefined, (reason: unknown) => reason);

void test("opening sends the proof, the budget, the staging acknowledgement and the launch in that order", ceiling, async () => {
  const { guardian } = await started();
  assert.deepEqual(guardian.kinds(), ["client-proof", "budget", "staged-ack", "launch"]);
  assert.deepEqual(guardian.sent.map((frame) => frame.sequence), [1n, 2n, 3n, 4n]);
  assert.deepEqual(guardian.sent[3]?.payload, launchPayload(SOURCE));
});

void test("a wrong server proof, a refused staging or a closed pipe stops the open before the next step", ceiling, async () => {
  const wrong = new FakeGuardian({ runId: RUN, wrongServerProof: true });
  const proof = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, wrong));
  assert.ok(proof instanceof AtomicOpenError);
  assert.equal(proof.reason, "proof");
  assert.deepEqual(wrong.kinds(), ["client-proof"], "no budget was sent to a guardian that failed its proof");
  assert.equal(wrong.killed.length, 1);
  const refused = new FakeGuardian({ runId: RUN });
  refused.verifyStaged = () => Promise.reject(new Error("elsewhere"));
  const staging = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, refused));
  assert.ok(staging instanceof AtomicOpenError);
  assert.equal(staging.reason, "staging");
  assert.equal(refused.kinds().includes("staged-ack"), false);
  assert.equal(refused.kinds().includes("launch"), false);
  const closed = new FakeGuardian({ runId: RUN });
  closed.closeWire();
  const never = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, closed));
  assert.ok(never instanceof AtomicOpenError);
  assert.equal(never.reason, "closed");
  assert.equal(never.waitingFor, "server-hello");
  const closedAtStaging = new FakeGuardian({ runId: RUN, skipStaged: true });
  const receive = closedAtStaging.receive.bind(closedAtStaging);
  closedAtStaging.receive = async () => {
    const frame = await receive();
    if (frame.kind === "budget-bound") closedAtStaging.closeWire();
    return frame;
  };
  const interrupted = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, closedAtStaging));
  assert.ok(interrupted instanceof AtomicOpenError);
  assert.deepEqual([interrupted.reason, interrupted.waitingFor], ["closed", "staged"]);
});

void test("a wrong opening frame reports which frame was awaited", ceiling, async () => {
  const guardian = new FakeGuardian({ runId: RUN });
  guardian.push("staged", Buffer.alloc(0));
  const error = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, guardian));
  assert.ok(error instanceof AtomicOpenError);
  assert.deepEqual([error.reason, error.waitingFor], ["greeting", "server-hello"]);
});

void test("the ready frame names the verified worker and its cutoff, and any other shape stops the open", ceiling, async () => {
  const { session } = await started();
  assert.deepEqual(session.worker, { pid: 4_002, birth: 333n, cutoff: 10_000 });
  const bad = (edit: (payload: Buffer) => Buffer): Buffer => {
    const payload = Buffer.alloc(20);
    payload.writeUInt32LE(4_002, 0); payload.writeBigUInt64LE(333n, 4); payload.writeBigUInt64LE(10_000n, 12);
    return edit(payload);
  };
  const cases: readonly (readonly [string, Buffer])[] = [
    ["a short payload", Buffer.alloc(19, 1)],
    ["a long payload", Buffer.alloc(21, 1)],
    ["no worker id", bad((payload) => { payload.writeUInt32LE(0, 0); return payload; })],
    ["no creation time", bad((payload) => { payload.writeBigUInt64LE(0n, 4); return payload; })],
    ["a cutoff past the run window", bad((payload) => { payload.writeBigUInt64LE(10n ** 9n, 12); return payload; })],
    ["a cutoff before the native origin", bad((payload) => { payload.writeBigUInt64LE(1n, 12); return payload; })],
  ];
  for (const [name, ready] of cases) {
    const guardian = new FakeGuardian({ runId: RUN, ready });
    const error = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, guardian));
    assert.ok(error instanceof AtomicOpenError, name);
    assert.equal(error.reason, "launch", name);
    assert.equal(guardian.killed.length, 1, name);
  }
});

void test("a native target requires recorded identity and a matching resume acknowledgement", ceiling, async () => {
  const offer = Buffer.concat([readyPayload(10_000), Buffer.alloc(12)]);
  offer.writeUInt32LE(4_003, 20);
  offer.writeBigUInt64LE(444n, 24);
  const target = { executable: "C:\\tool.exe", args: ["a b"], cwd: "C:\\repo" };
  const confirmRefusal = async (guardian: FakeGuardian, opening: Promise<{ error: unknown } | { session: AtomicSession }>) => {
    wind(guardian, 2);
    guardian.exit(0);
    const outcome = await opening;
    assert.ok("error" in outcome && outcome.error instanceof AtomicSessionError);
    assert.equal(outcome.error.evidence.cleanup, true);
  };
  for (const control of ["permit", "refuse", "altered-ack", "late-ack", "fault-ack", "wedged"] as const) {
    const guardian = new FakeGuardian({ runId: RUN, ready: offer });
    const entered = Promise.withResolvers<void>(), record = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<string>();
    const send = guardian.send.bind(guardian);
    guardian.send = (frame) => { send(frame); if (frame.kind === "cancel") cancelled.resolve("cancel"); };
    const budget = control === "wedged" ? { ...BUDGET, runMs: 60_000, callerRemainingMs: 60_000 } : BUDGET;
    const opening = openAtomicSession({ runId: RUN, budget, target, async beforeResume(identity) {
      entered.resolve();
      assert.deepEqual(identity, { runId: RUN, worker: { pid: 4_002, birth: 333n, cutoff: 10_000 }, holder: { pid: 4_003, birth: 444n } });
      await record.promise;
      if (control === "refuse") throw new Error("ownership write failed");
    } }, guardian).then(session => ({ session }), (error: unknown) => ({ error }));
    await entered.promise;
    assert.deepEqual(guardian.kinds().slice(-1), ["launch"]);
    assert.equal(guardian.sent.at(-1)?.payload[0], 2);
    record.resolve();
    await until(() => guardian.kinds().includes(control === "refuse" ? "cancel" : "permit"));
    if (control === "refuse") {
      assert.equal(guardian.kinds().includes("permit"), false);
      await confirmRefusal(guardian, opening);
      continue;
    }
    assert.deepEqual(guardian.sent.at(-1)?.payload, offer);
    const clockStep: Partial<Record<typeof control, number>> = { "late-ack": BOOTSTRAP_MS, wedged: 30_000 };
    guardian.clock += clockStep[control] ?? 0;
    if (control === "fault-ack") guardian.fault();
    guardian.push("resumed", control === "altered-ack" ? Buffer.alloc(offer.length) : offer);
    if (control === "wedged") {
      assert.equal(await Promise.race([opening, cancelled.promise]), "cancel");
      await until(() => guardian.kinds().includes("cancel"));
      guardian.advance(BUDGET.graceMs - 1);
      assert.equal(guardian.killed.length, 0);
      guardian.advance(1);
      assert.equal(guardian.killed.length, 1);
      const wedged = await opening;
      assert.ok("error" in wedged && wedged.error instanceof AtomicSessionError);
      assert.equal(wedged.error.outcome, "unconfirmed");
      continue;
    }
    if (control === "late-ack" || control === "fault-ack") {
      assert.equal(await Promise.race([opening, cancelled.promise]), "cancel");
      await confirmRefusal(guardian, opening);
      continue;
    }
    const outcome = await opening;
    if (control === "altered-ack") {
      assert.ok("error" in outcome && outcome.error instanceof AtomicSessionError);
      assert.equal(outcome.error.outcome, "unconfirmed");
    } else {
      assert.ok("session" in outcome);
      wind(guardian);
      guardian.exit(0);
      assert.equal((await outcome.session.close()).cleanup, true);
    }
  }
});

void test("requests go one at a time, in order, with the id the guardian echoes", ceiling, async () => {
  const { guardian, session } = await started();
  await session.request(Buffer.from("first"), 1_000);
  await assert.rejects(session.request(Buffer.from("again"), 1_000), /out of order/u, "one request is outstanding");
  await session.next(Buffer.from("second"), 1_000);
  session.complete();
  assert.throws(() => session.complete(), /no request to complete/u);
  await session.request(Buffer.from("third"), 1_000);
  const sent = guardian.sent.slice(4);
  assert.deepEqual(sent.map((frame) => frame.kind), ["request", "next", "complete", "request"]);
  assert.equal(sent[0]?.payload.readBigUInt64LE(0), 1n);
  assert.equal(sent[1]?.payload.readBigUInt64LE(0), 1n, "the next frame names the request it completes");
  assert.equal(sent[1]?.payload.readBigUInt64LE(8), 2n);
  assert.equal(sent[2]?.payload.readBigUInt64LE(0), 2n);
  assert.equal(sent[3]?.payload.readBigUInt64LE(0), 3n);
});

void test("an armed reply for another request, or with a cutoff outside the run window, ends the session and fails the request", ceiling, async () => {
  const wrong: readonly (readonly [string, (guardian: FakeGuardian) => void])[] = [
    ["another request's id", (guardian) => { guardian.armedId = 99n; }],
    ["a cutoff past the run window", (guardian) => { guardian.armedUntil = 10 ** 9; }],
    ["a cutoff after the run cutoff but inside the cleanup window", (guardian) => { guardian.armedUntil = 30_000; }],
    ["a cutoff before the native origin", (guardian) => { guardian.armedUntil = 1; }],
  ];
  for (const [name, change] of wrong) {
    const { guardian, session } = await started();
    change(guardian);
    await assert.rejects(session.request(Buffer.from("ask"), 1_000), /broke its protocol/u, name);
    assert.equal(session.fault(), "The Windows session broke its protocol", name);
    assert.equal(guardian.killed.length, 1, name);
  }
});

void test("the terminal frame is acknowledged only after both streams have ended and Node has seen the directory absent", ceiling, async () => {
  const { guardian, session } = await started();
  const closing = session.close();
  guardian.present.delete(guardian.path);
  guardian.finish(0);
  await until(() => guardian.stdout.readableFlowing === true && guardian.stderr.readableFlowing === true);
  guardian.stdout.end();
  await until(() => guardian.events.includes("stdout-end"));
  // One turn is enough: the client's reaction to an end is promise work only, so an early acknowledgement lands before the next line.
  await new Promise((resolve) => setImmediate(resolve));
  guardian.stderr.end();
  await until(() => guardian.kinds().includes("terminal-ack"));
  guardian.exit(0);
  const receipt = await closing;
  assert.deepEqual(guardian.events, ["stdout-end", "stderr-end", "directory-look", "terminal-ack", "directory-look"]);
  assert.equal(guardian.kinds().at(-1), "terminal-ack");
  assert.equal(verifiedAtomicReceipt(receipt), true);
});

void test("a directory still present when the terminal frame arrives is never acknowledged", ceiling, async () => {
  const { guardian, session } = await started();
  const closing = failure(session.close());
  guardian.finish(0);
  guardian.endStreams();
  await until(() => guardian.stdout.readableEnded && guardian.stderr.readableEnded);
  guardian.exit(1);
  const error = await closing;
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.outcome, "unconfirmed");
  assert.equal(guardian.kinds().includes("terminal-ack"), false);
});

void test("a directory that reappears, or a guardian that exits with a failure, after the acknowledgement is unconfirmed", ceiling, async () => {
  for (const spoil of ["reappears", "fails"] as const) {
    const { guardian, session } = await started();
    const closing = failure(session.close());
    wind(guardian);
    await until(() => guardian.kinds().includes("terminal-ack"));
    if (spoil === "reappears") guardian.present.add(guardian.path);
    guardian.exit(spoil === "fails" ? 3 : 0);
    const error = await closing;
    assert.ok(error instanceof AtomicSessionError, spoil);
    assert.equal(error.outcome, "unconfirmed", spoil);
  }
});

void test("streams that never end are cut off by the session's hard bound, which ends the guardian", ceiling, async () => {
  const { guardian, session } = await started();
  const closing = failure(session.close());
  guardian.present.delete(guardian.path);
  guardian.finish(0);
  await until(() => guardian.stdout.listenerCount("end") > 0);
  guardian.advance(BUDGET.runMs + BUDGET.graceMs);
  const error = await closing;
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.outcome, "unconfirmed");
  assert.equal(error.evidence.guardianSignaled, false);
  assert.equal(guardian.killed.length, 1);
});

void test("each terminal status gives the exit the table names", ceiling, async () => {
  const cases: readonly (readonly [string, number, number, string | undefined, number | undefined])[] = [
    ["a confirmed deadline", 124, 0x4341, "deadline", 124],
    ["a confirmed cancellation or protocol fault", 2, 0, "fault", 1],
    ["a confirmed worker failure keeps the worker's own exit", 0, 7, "worker-failed", 7],
    ["the guardian cannot confirm cleanup", 1, 0, "unconfirmed", 1],
    ["a clean worker exit", 0, 0, undefined, undefined],
  ];
  for (const [name, status, workerExit, outcome, exitCode] of cases) {
    const { guardian, session } = await started();
    const closing = failure(session.close());
    guardian.present.delete(guardian.path);
    guardian.finish(status, workerExit, status === 1 ? 0 : 1);
    guardian.endStreams();
    if (status !== 1) {
      await until(() => guardian.kinds().includes("terminal-ack"));
      guardian.exit(0);
    } else guardian.exit(1);
    const error = await closing;
    if (outcome === undefined) assert.equal(error, undefined, name);
    else {
      assert.ok(error instanceof AtomicSessionError, name);
      assert.deepEqual([error.outcome, error.exitCode], [outcome, exitCode], name);
    }
  }
});

void test("a terminal frame outside its shape, or a pipe that closes first, is unconfirmed and never acknowledged", ceiling, async () => {
  const bad = await started();
  const badClosing = failure(bad.session.close());
  bad.guardian.finish(7);
  bad.guardian.exit(1);
  const first = await badClosing;
  assert.ok(first instanceof AtomicSessionError);
  assert.equal(first.outcome, "unconfirmed");
  assert.equal(bad.guardian.kinds().includes("terminal-ack"), false);
  const cut = await started();
  const cutClosing = failure(cut.session.close());
  cut.guardian.closeWire();
  cut.guardian.exit(1);
  const second = await cutClosing;
  assert.ok(second instanceof AtomicSessionError);
  assert.equal(second.outcome, "unconfirmed");
});

void test("no source, frame byte or secret reaches any error text", ceiling, async () => {
  const { guardian, session } = await started();
  const texts: string[] = [];
  const stray = Buffer.from(SOURCE);
  guardian.push("armed", stray);
  await until(() => session.fault() !== undefined);
  texts.push(session.fault() ?? "");
  const error = await failure(session.close(new Error("operation")));
  assert.ok(error instanceof AtomicSessionError);
  texts.push(error.message, JSON.stringify(error.evidence));
  const wrong = await failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, new FakeGuardian({ runId: RUN, wrongServerProof: true })));
  texts.push(wrong instanceof Error ? wrong.message : "");
  for (const text of texts) {
    assert.equal(text.includes("sentinel"), false);
    assert.equal(text.includes(Buffer.alloc(32, 3).toString("hex")), false);
  }
});

void test("close with a request sent but not yet armed cancels instead of ending input, and a repeated close cancels once", ceiling, async () => {
  const { guardian, session } = await started();
  guardian.holdArmed = true;
  const waiting = failure(session.request(Buffer.from("ask"), 1_000));
  await until(() => guardian.kinds().includes("request"));
  const closes = [failure(session.close()), failure(session.close())];
  assert.deepEqual(guardian.kinds().slice(4), ["request", "cancel"]);
  guardian.present.delete(guardian.path);
  guardian.finish(2);
  guardian.endStreams();
  await until(() => guardian.kinds().includes("terminal-ack"));
  guardian.exit(0);
  const errors = await Promise.all(closes);
  for (const error of errors) assert.ok(error instanceof AtomicSessionError);
  assert.equal(guardian.kinds().filter((kind) => kind === "cancel").length, 1);
  assert.equal(guardian.kinds().includes("end-input"), false);
  assert.ok((await waiting) instanceof Error);
});

const ENDINGS: readonly (readonly [string, (guardian: FakeGuardian) => void])[] = [
  ["a terminal frame", (guardian) => { guardian.finish(2); }],
  ["a closed pipe", (guardian) => { guardian.closeWire(); }],
  ["a fault frame", (guardian) => { guardian.fault(); }],
  ["the hard bound", (guardian) => { guardian.advance(HARD_BOUND_MS); }],
];
for (const [name, end] of ENDINGS) {
  void test(`a request waiting for its armed reply is rejected when the session ends with ${name}`, ceiling, async () => {
    const { guardian, session } = await started();
    guardian.holdArmed = true;
    const waiting = failure(session.request(Buffer.from("ask"), 1_000));
    await until(() => guardian.kinds().includes("request"));
    end(guardian);
    assert.ok((await waiting) instanceof Error);
    await assert.rejects(session.request(Buffer.from("again"), 1_000), /not accepting requests/u);
    guardian.advance(HARD_BOUND_MS);
    guardian.exit(1);
    assert.ok((await failure(session.close())) instanceof AtomicSessionError);
  });
}

void test("streams that ended before the terminal frame still count as ended", ceiling, async () => {
  const { guardian, session } = await started();
  session.stdout.resume();
  session.stderr.resume();
  guardian.endStreams();
  await until(() => guardian.events.includes("stdout-end") && guardian.events.includes("stderr-end"));
  const closing = session.close();
  guardian.present.delete(guardian.path);
  guardian.finish(0);
  await until(() => guardian.kinds().includes("terminal-ack"));
  guardian.exit(0);
  assert.equal(verifiedAtomicReceipt(await closing), true);
});

for (const when of ["before", "after"] as const) {
  void test(`a stream that closes without ending, ${when} the terminal frame, is never acknowledged as ended`, ceiling, async () => {
    const { guardian, session } = await started();
    const closing = failure(session.close());
    guardian.present.delete(guardian.path);
    if (when === "before") guardian.destroyStreams();
    guardian.finish(0);
    if (when === "after") guardian.destroyStreams();
    guardian.exit(0);
    const error = await closing;
    assert.ok(error instanceof AtomicSessionError);
    assert.equal(error.outcome, "unconfirmed");
    assert.equal(guardian.kinds().includes("terminal-ack"), false);
  });
}

void test("a stalled look at the directory is released by the hard bound and the terminal frame is not acknowledged", ceiling, async () => {
  const { guardian, session } = await started();
  let asked = 0;
  guardian.directoryAbsent = () => { asked += 1; return new Promise<boolean>(() => undefined); };
  const closing = failure(session.close());
  guardian.finish(0);
  guardian.endStreams();
  await until(() => asked === 1);
  guardian.advance(HARD_BOUND_MS);
  const error = await closing;
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.outcome, "unconfirmed");
  assert.equal(guardian.kinds().includes("terminal-ack"), false);
});

void test("an acknowledgement that cannot be sent keeps the frame that was read and stays unconfirmed", ceiling, async () => {
  const { guardian, session } = await started();
  const send = guardian.send.bind(guardian);
  guardian.send = (frame) => {
    // A guardian that gets no acknowledgement gives up and exits.
    if (frame.kind === "terminal-ack") { guardian.killGuardian(); throw new Error("The pipe is closed"); }
    send(frame);
  };
  const closing = failure(session.close());
  wind(guardian);
  const error = await closing;
  assert.ok(error instanceof AtomicSessionError);
  assert.deepEqual([error.outcome, error.unproven?.guardian, error.unproven?.seen.streamsDrained, error.unproven?.seen.terminalAcknowledged],
    ["unconfirmed", "normal", true, false]);
});

void test("a session that ends with no terminal frame reports its streams as never looked at", ceiling, async () => {
  const { guardian, session } = await started();
  const closing = failure(session.close());
  guardian.killGuardian();
  const error = await closing;
  assert.ok(error instanceof AtomicSessionError);
  assert.deepEqual([error.unproven?.guardian, error.unproven?.seen.streamsDrained], ["no answer", undefined]);
});

void test("a stalled staging check is released by the hard bound", ceiling, async () => {
  const guardian = new FakeGuardian({ runId: RUN });
  let verifying = false;
  guardian.verifyStaged = () => { verifying = true; return new Promise<void>(() => undefined); };
  const opening = failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, guardian));
  await until(() => verifying);
  guardian.advance(HARD_BOUND_MS);
  const error = await opening;
  assert.ok(error instanceof AtomicOpenError);
  assert.equal(error.reason, "staging");
});

void test("a terminal cleanup cutoff outside the run window is never acknowledged, and the window's own edges are accepted", ceiling, async () => {
  for (const [name, cleanupUntil, accepted] of [["before the native origin", 4_999, false], ["far past the cleanup window", 10 ** 9, false], ["one", 1, false], ["the native origin", 5_000, true], ["the end of the cleanup window", 35_000, true]] as const) {
    const { guardian, session } = await started();
    const closing = failure(session.close());
    guardian.present.delete(guardian.path);
    guardian.finish(0, 0, 1, cleanupUntil);
    guardian.endStreams();
    guardian.exit(0);
    const error = await closing;
    if (accepted) assert.equal(error, undefined, name);
    else {
      assert.ok(error instanceof AtomicSessionError, name);
      assert.equal(error.outcome, "unconfirmed", name);
      assert.equal(guardian.kinds().includes("terminal-ack"), false, name);
    }
  }
});


void test("an open that has not produced its ready frame by the bootstrap deadline ends the guardian", ceiling, async () => {
  const guardian = new FakeGuardian({ runId: RUN, withholdReady: true });
  const opening = failure(openAtomicSession({ runId: RUN, budget: BUDGET, source: SOURCE }, guardian));
  await until(() => guardian.kinds().includes("launch"));
  guardian.advance(BOOTSTRAP_MS);
  const error = await opening;
  assert.ok(error instanceof AtomicOpenError);
  assert.equal(error.reason, "closed");
  assert.equal(guardian.killed.length, 1);
  assert.ok(guardian.clock < 1_000 + HARD_BOUND_MS, "the hard bound did not decide this");
});

void test("a fault the guardian reported cannot end in a clean receipt", ceiling, async () => {
  for (const [name, status, workerExit, outcome] of [["a clean terminal", 0, 0, "fault"], ["a worker failure", 0, 7, "fault"], ["a deadline", 124, 0x4341, "deadline"]] as const) {
    const { guardian, session } = await started();
    guardian.fault();
    await until(() => session.fault() !== undefined);
    const closing = failure(session.close());
    guardian.present.delete(guardian.path);
    guardian.finish(status, workerExit);
    guardian.endStreams();
    await until(() => guardian.kinds().includes("terminal-ack"));
    guardian.exit(0);
    const error = await closing;
    assert.ok(error instanceof AtomicSessionError, name);
    assert.equal(error.outcome, outcome, name);
    assert.equal(session.fault(), "The Windows session reported a fault", name);
  }
});

void test("a request whose frame cannot be sent is rejected, ends the guardian and leaves no rejection unhandled", ceiling, async () => {
  const { guardian, session } = await started({ failSend: "request" });
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", record);
  try {
    const error = await failure(Promise.resolve().then(() => session.request(Buffer.from("ask"), 1_000)));
    guardian.closeWire();
    guardian.exit(1);
    const closed = await failure(session.close());
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], "the request's own promise carries the failure");
    assert.ok(error instanceof Error);
    assert.equal(error.message, "The Windows session could not send a frame");
    assert.equal(session.fault(), "The Windows session could not send a frame");
    assert.equal(guardian.killed.length, 1);
    assert.ok(closed instanceof AtomicSessionError);
  } finally {
    process.off("unhandledRejection", record);
  }
});

const OFFER = Buffer.concat([readyPayload(10_000), Buffer.alloc(12)]);
OFFER.writeUInt32LE(4_003, 20);
OFFER.writeBigUInt64LE(444n, 24);
/** Opens a native target whose guardian says everything after the permit in one go. */
function openAnsweringPermit(answer: (guardian: FakeGuardian) => void): Promise<AtomicSession> {
  const guardian = new FakeGuardian({ runId: RUN, ready: OFFER });
  const send = guardian.send.bind(guardian);
  guardian.send = (frame) => { send(frame); if (frame.kind === "permit") { answer(guardian); guardian.exit(0); } };
  return openAtomicSession({ runId: RUN, budget: BUDGET, target: { executable: "C:\\tool.exe", args: [], cwd: "C:\\" }, beforeResume() {} }, guardian);
}

void test("a program that was resumed and had ended when Node read both messages gives its clean receipt", ceiling, async () => {
  const session = await openAnsweringPermit((guardian) => { guardian.push("resumed", OFFER); wind(guardian); });
  await session.ended;
  assert.equal((await session.close()).cleanup, true);
});

void test("a permit whose resume message is lost stays a failed start and carries the verified receipt", ceiling, async () => {
  const error = await failure(openAnsweringPermit((guardian) => wind(guardian)));
  assert.ok(error instanceof AtomicSessionError);
  assert.deepEqual([error.evidence.cleanup, error.evidence.failure, (error.cause as AtomicOpenError).reason],
    [true, "The session was cancelled or broke its protocol", "launch"]);
});
