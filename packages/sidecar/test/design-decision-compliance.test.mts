import { reasonsLeft } from "@cairn/contract/lifted-stops";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DESIGN_DECISION_READINGS_SUFFIX } from "@cairn/contract/host-state-list";
import { test } from "node:test";
import { repairSeats } from "@cairn/connector/review-seat-login";
import { designDecisionCompliance } from "../src/design-decision-compliance.ts";
import { designDecisionReadings, type CachedReading } from "../src/design-decision-readings-store.ts";
import type { CheckedDesignDecision } from "../src/design-decision-store.ts";
const line = "Route Muse  through the direct API";
const secondLine = "Use the alternate direct endpoint";
const ticket = { connectionId: "linear", issueId: "issue", updatedAt: "version-one", title: "Update Muse", description: `${line}\r\n${secondLine}` };
const decision: CheckedDesignDecision = { entry: { id: "decision", words: "Use the proxy for Muse", covers: "Muse", proof: "Proxy logs",
  node: "host", receipt: { kind: "none", reason: "fixture", conversation: "test" }, tickets: [], writtenAt: "date", saidAt: "date" }, check: { result: "found" } };
const signal = new AbortController().signal;
const anthropic = repairSeats.find(seat => seat.kind === "claude")!;
const openai = repairSeats.find(seat => seat.kind === "codex")!;
function fixture() {
  const records = new Map<string, CachedReading>();
  const calls: { model: string; prompt: string }[] = [];
  const state = { rows: [decision], unreadable: false, seats: [anthropic, openai], multiple: true,
    vote: (() => ({ verdict: "against", quote: line.replace("  ", " ") })) as (model: string, id: string) => unknown };
  const options: Parameters<typeof designDecisionCompliance>[0] = {
    decisions: () => state.unreadable ? { kind: "unreadable" } : { kind: "read", decisions: state.rows },
    cache: { get: key => records.get(key), put: (key, record) => records.set(key, record).has(key) },
    inventory: () => ({ seats: state.seats, multipleCompanies: state.multiple, login: { kind: "own" } }),
    diagnostics: () => undefined,
    run: async ({ seat, prompt }) => {
      calls.push({ model: seat.model, prompt });
      const rows = JSON.parse(prompt.split("\n")[0]!) as { decisionId: string }[];
      const text = JSON.stringify(await Promise.all(rows.map(async ({ decisionId }) => ({
        decisionId, ...await state.vote(seat.model, decisionId) as object,
      }))));
      return { exitCode: 0, text, observedModel: seat.model };
    },
  };
  const reader = designDecisionCompliance(options);
  return { state, options, reader, calls, records, read: () => reader.read(ticket, signal) };
}
void test("two models corroborate a single physical line and cache it without the receipt verdict", async context => {
  const { state, options, calls } = fixture(), folder = mkdtempSync(join(tmpdir(), "decision-readings-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const cache = designDecisionReadings(join(folder, "host"), error => assert.fail(String(error)));
  const { read } = designDecisionCompliance({ ...options, cache });
  assert.deepEqual(await read(ticket, signal), { kind: "against", findings: [
    { decisionId: decision.entry.id, kind: "against", line, normalizedLine: line.replace("  ", " "), holds: true },
  ] });
  const markers = calls.map(({ prompt }) => /<<<TICKET (\S+)/u.exec(prompt)?.[1]);
  assert.ok(markers[0] && markers[1] && markers[0] !== markers[1]);
  state.rows = [{ ...decision, check: { result: "unreadable" } }];
  assert.equal((await read(ticket, signal)).findings?.[0]?.holds, false);
  assert.equal(calls.length, 2);
  const db = new DatabaseSync(join(folder, "host") + DESIGN_DECISION_READINGS_SUFFIX);
  db.exec("UPDATE readings SET record = json_set(record, '$.findings[0].decisionId', 'other')");
  assert.deepEqual([(await read(ticket, signal)).findings?.[0]?.decisionId, calls.length], [decision.entry.id, 4]);
  db.exec("UPDATE readings SET record = json_set(record, '$.findings[0].line', 'wrong line', '$.findings[0].normalizedLine', 'wrong line')");
  db.close(); assert.deepEqual([(await read(ticket, signal)).findings?.[0]?.kind, calls.length], ["against", 6]);
});
void test("absent and degenerate quotes are not clear, and disagreement is cached", async () => {
  for (const quote of ["missing line entirely", "through the direct API", "API", "", "Muse\nthrough"]) {
    const { state, read, calls } = fixture();
    state.vote = () => ({ verdict: "against", quote });
    assert.equal((await read()).findings?.[0]?.kind, "not-clear");
    assert.equal(calls.length, 1);
  }
  const { state, options, read, calls } = fixture();
  state.vote = model => ({ verdict: "against", quote: model === anthropic.model ? line : "missing line" });
  const legacy = designDecisionCompliance({ ...options, version: { prompt: 1, reader: 1 } });
  assert.equal((await legacy.read(ticket, signal)).findings?.[0]?.kind, "not-sure");
  state.vote = model => ({ verdict: "against", quote: model === anthropic.model ? line : secondLine });
  const expected = { decisionId: decision.entry.id, kind: "against", line, normalizedLine: line.replace("  ", " "), holds: true };
  assert.deepEqual([(await read()).findings, (await read()).findings, calls.length], [[expected], [expected], 4]);

  for (const second of [{ verdict: "follows", quote: secondLine }, { verdict: "irrelevant", quote: secondLine }, { verdict: "against", quote: "missing line" }]) {
    const sample = fixture();
    sample.state.vote = model => model === anthropic.model ? { verdict: "against", quote: line } : second;
    assert.deepEqual([(await sample.read()).findings?.[0]?.kind, (await sample.read()).findings?.[0]?.kind, sample.calls.length], ["not-sure", "not-sure", 2]);
  }
});
void test("Stops projects cached advice and binds a lift to its text and blocking findings", async () => {
  const { state, reader, read, calls } = fixture();
  assert.deepEqual(reader.stops(ticket), { reasons: [], advisories: ["Design decisions not read"] });
  assert.equal(calls.length, 0);
  const checks = [
    { expected: "Conflict unclear", vote: () => ({ verdict: "against", quote: "absent" }) },
    { expected: "Models disagree", vote: (model: string) => ({ verdict: "against", quote: model === anthropic.model ? line : "missing line" }) },
    { expected: "Decision receipt unconfirmed", vote: () => ({ verdict: "against", quote: line }) },
  ];
  for (const { expected, vote } of checks) {
    const sample = fixture();
    sample.state.vote = vote;
    if (expected === "Decision receipt unconfirmed") sample.state.rows = [{ ...decision, check: { result: "unreadable" } }];
    await sample.read();
    const before = sample.calls.length;
    assert.deepEqual(sample.reader.stops(ticket), { reasons: [], advisories: [`decision: ${expected}`] });
    assert.equal(sample.calls.length, before);
  }
  await read();
  const [original] = reader.stops(ticket).reasons;
  assert.ok(original?.kind === "design-decision");
  assert.deepEqual(reader.cachedAdvice(ticket), [`Cached conflict with decision: ${line}`]);
  assert.deepEqual(reader.cachedAdvice({ ...ticket, updatedAt: "stale" }), []);
  const edited = { ...ticket, title: "Change the Muse endpoint" };
  assert.deepEqual(reader.stops(edited).reasons, []);
  await reader.read(edited, signal);
  const [current] = reader.stops(edited).reasons;
  assert.ok(current?.kind === "design-decision");
  assert.notEqual(current.evidenceHash, original.evidenceHash);
  state.rows = [{ ...decision, check: { result: "unreadable" } }];
  assert.deepEqual(reader.stops(edited).reasons, []);
});
void test("unread snapshots, unread text, invalid verdicts and model failures leave no cached success", async () => {
  const { state, reader, read, calls, records } = fixture();
  state.unreadable = true; assert.equal((await read()).kind, "not-read"); state.unreadable = false;
  assert.equal((await reader.read({ ...ticket, description: undefined }, signal)).kind, "not-read");
  for (const text of [{ title: ["ghp", "a".repeat(36)].join("_") }, { description: "Sidecar passphrase:\t" + "a".repeat(43) }])
    assert.equal((await reader.read({ ...ticket, ...text }, signal)).kind, "not-read");
  assert.equal(calls.length, 0);
  state.vote = () => ({ decisionId: "unknown", verdict: "against", quote: line }); assert.equal((await read()).kind, "not-read");
  state.vote = () => { throw new Error("seat failed"); };
  assert.deepEqual([(await read()).kind, records.size], ["not-read", 0]);
  state.rows = []; assert.deepEqual(await read(), { kind: "clear", findings: [] });
  assert.equal(calls.length, 2);
});
void test("the flight survives the first caller's abort and another caller shares its work", async () => {
  const { state, reader, read, calls } = fixture();
  state.seats.push(repairSeats.find(seat => seat.kind === "gemini")!);
  const begun = Promise.withResolvers<void>(), answer = Promise.withResolvers<unknown>();
  state.vote = () => { begun.resolve(); return answer.promise; };
  const caller = new AbortController(), first = reader.read({ ...ticket, lifetime: caller.signal }, signal);
  await begun.promise; const second = read(), independent = reader.read(ticket, signal, [openai.model]);
  caller.abort();
  assert.equal((await first).kind, "not-read");
  answer.resolve({ verdict: "against", quote: line });
  assert.deepEqual([(await second).kind, (await independent).kind, calls.length], ["against", "against", 4]);
  for (const cancelConnection of [false, true]) {
    const stopped = Promise.withResolvers<void>(), drain = Promise.withResolvers<void>(), lifetime = new AbortController();
    const host = designDecisionCompliance({ ...fixture().options, platform: "win32",
      async run({ signal: seatSignal, preparationGate, deadline }) {
        assert.equal(preparationGate.windowsPreparation?.deadline, deadline);
        await new Promise<void>(resolve => seatSignal.addEventListener("abort", resolve, { once: true }));
        stopped.resolve(); await drain.promise;
        throw new Error("Seat stopped");
      },
    });
    const running = host.read({ ...ticket, lifetime: lifetime.signal }, signal); await Promise.resolve();
    if (cancelConnection) { lifetime.abort(); assert.equal((await running).kind, "not-read"); }
    let closed = false;
    const closing = host.stop().then(() => { closed = true; });
    await stopped.promise; assert.equal(closed, false);
    drain.resolve(); await closing; assert.equal((await running).kind, "not-read");
  }
});
void test("one snapshot change is retried and a second change discards all stale findings", async () => {
  for (const changes of [1, 2]) {
    const { state, read, calls, records } = fixture();
    state.vote = model => {
      if (model === anthropic.model && calls.length <= changes * 2) {
        state.rows = [{ ...decision, entry: { ...decision.entry, words: `New rule ${calls.length}` } }];
      }
      return { verdict: "against", quote: line };
    };
    assert.equal((await read()).kind, changes === 1 ? "against" : "not-read");
    assert.equal(calls.length, 4);
    assert.equal(records.size, changes === 1 ? 1 : 0);
  }
});
void test("cache use depends on both versions, author exclusions and the installation's companies", async () => {
  const { state, options, read, calls, reader } = fixture();
  state.seats = repairSeats.filter(seat => seat.kind === "codex");
  state.multiple = false;
  assert.equal((await read()).kind, "against");
  assert.equal((await reader.read(ticket, signal, [`openai/${openai.model}-fast`])).kind, "not-read");
  assert.equal((await designDecisionCompliance({ ...options, version: { prompt: 2, reader: 1 } }).read(ticket, signal)).kind, "against");
  assert.equal((await designDecisionCompliance({ ...options, version: { prompt: 2, reader: 2 } }).read(ticket, signal)).kind, "against");
  state.multiple = true; assert.equal((await read()).kind, "not-read");
  state.seats = [openai];
  state.multiple = false;
  assert.equal((await read()).kind, "not-read");
  assert.equal(calls.length, 6);
});
void test("a click-only answer can hold only when bound to the replacement", async () => {
  const { state, read, calls } = fixture();
  const click = { ...decision, entry: { ...decision.entry, words: "", proposal: "Unapproved rationale" } };
  state.rows = [click]; assert.equal((await read()).findings?.[0]?.kind, "not-clear");
  state.rows = [{ ...click, replacement: "Use the proxy", entry: { ...click.entry, id: "bound" } }];
  assert.equal((await read()).kind, "against");
  assert.match(calls[1]!.prompt, /Use the proxy/u); assert.doesNotMatch(calls[1]!.prompt, /Unapproved rationale/u);
  state.rows = [{ ...state.rows[0]!, replacement: "Use the new proxy" }];
  await read(); assert.match(calls[3]!.prompt, /Use the new proxy/u);
});
void test("an unread batch keeps another batch's corroborated stop and cannot be cached", async context => {
  const { state, reader, read, records } = fixture();
  state.rows = ["first", "second"].map(id => ({ ...decision, entry: { ...decision.entry, id, proposal: "x".repeat(70_000) } }));
  state.vote = (_model, id) => {
    if (id === "second") throw new Error("second batch unread");
    return { verdict: "against", quote: line };
  };
  const result = await read(); assert.equal(result.kind, "not-read");
  const checked = reader.startResult(ticket, result, () => true);
  assert.deepEqual([checked.kind === "read" && checked.current()[0]?.decisionId, records.size], ["first", 0]);
  const reasons = reader.stops(ticket).reasons, subject = { kind: "start", connectionId: ticket.connectionId, issueId: ticket.issueId } as const;
  const folder = mkdtempSync(join(tmpdir(), "partial-decision-")), lifts = new LiftedStopStore(join(folder, "lifts.sqlite"));
  context.after(() => { lifts.close(); rmSync(folder, { recursive: true, force: true }); });
  assert.ok(lifts.lift({ subject, ticket: "CAI-7630", by: "operator", why: "Approved", reasons }));
  assert.deepEqual(reasonsLeft(checked.kind === "read" ? checked.current() : reasons, lifts.list(subject)).left, []);
  assert.deepEqual(reader.stops({ ...ticket, title: "Edited" }).reasons, []);
});
void test("background pre-reads skip unchanged timestamps and reread when decisions change", async () => {
  const { state, options, calls } = fixture();
  let writable = false, fetches = 0;
  const { preRead } = designDecisionCompliance({ ...options, now: () => 0, cache: { ...options.cache,
    put: (key, value) => writable && options.cache.put(key, value) } });
  const newer = { ...ticket, updatedAt: "2026-12-30T00:00:01Z" };
  const warm = (ref = newer) => preRead([ref], (_ref, read) => ++fetches === 1 ? Promise.resolve(undefined) : read(newer, signal), signal);
  await warm(); await warm(); assert.equal(fetches, 1);
  const changed = { ...newer, updatedAt: "2026-12-30T00:00:02Z" };
  await warm(changed); await warm(changed); assert.equal(fetches, 2);
  writable = true; state.rows = [{ ...decision, entry: { ...decision.entry, words: "Updated decision" } }];
  await warm(); await warm({ ...newer, updatedAt: "2026-12-30T00:00:00Z" });
  assert.deepEqual([fetches, calls.length], [3, 4]);
});
void test("an interactive read has a reserved slot and rechecks an uncached proof against the live receipt", async () => {
  const { options, state, calls } = fixture();
  const background = { ...ticket, issueId: "background", title: "Background", description: "A background change" };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const run = options.run!;
  const host = designDecisionCompliance({ ...options, cache: { ...options.cache, put: () => false },
    run: async input => {
      if (input.prompt.includes(background.title)) { entered.resolve(); await release.promise; }
      return await run(input);
    } });
  const warming = host.preRead([background], (_ref, read) => read(background, signal), signal);
  try {
    await entered.promise;
    const interactive = host.read(ticket, signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    const checked = host.startResult(ticket, await interactive, () => true);
    assert.equal(checked.kind, "read");
    if (checked.kind !== "read") assert.fail("Expected a corroborated, unwritten reading");
    assert.partialDeepStrictEqual(checked.current()[0], { kind: "design-decision", line, holds: true, words: decision.entry.words });
    assert.deepEqual(host.stops(ticket).reasons, checked.current());
    state.rows = [{ ...decision, check: { result: "unreadable" } }];
    assert.deepEqual([checked.current(), host.stops(ticket).reasons], [[], []]);
  } finally { release.resolve(); await warming; await host.stop(); }
});
