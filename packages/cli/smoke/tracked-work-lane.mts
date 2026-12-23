#!/usr/bin/env node
/**
 * Reads tracked work over a real member `/lane` socket with this machine's credential, the way `cairn ask post` dials,
 * and checks the host keeps writes operator-only and meters lane reads. Prints reply types, sizes and counts only.
 *
 * Usage: node packages/cli/smoke/tracked-work-lane.mts
 * The Cairn config is found as the CLI finds it (XDG_CONFIG_HOME or the home config directory). The final burst spends
 * the host's lane read budget for up to ten seconds; run it when no lane depends on tracked-work reads.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MAX_TRACKED_WORK_REPLY_BYTES, TRACKED_WORK_SLICES_CAPABILITY, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { decodeTrackedWorkPage, decodeTrackedWorkSlice, decodeTrackedWorkSummary } from "@cairn/contract/tracked-work-page";
import { loadLanePlaneEndpoint, openPlaneConnection, type PlaneConnection } from "@cairn/host-service/plane-client";

const SMOKE_DEADLINE_MS = 120_000;
const BURST_BATCH = 20;
const BURST_LIMIT = 20_000;
const ALL_DIRECTORS = { directors: { scope: "all" } } as const;

type Exchange = Readonly<{ reply: ServerMessage; bytes: number }>;

function line(label: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  console.log(`${label}: ${Object.entries(fields).map(([name, value]) => `${name}=${String(value)}`).join(" ")}`);
}

async function exchange(plane: PlaneConnection, message: ClientMessage & { requestId: string }, signal: AbortSignal): Promise<Exchange> {
  const fromIndex = plane.history().length;
  plane.send(message);
  const reply = await plane.waitFor((received) => ("requestId" in received && received.requestId === message.requestId ? received : undefined), signal, fromIndex);
  return { reply, bytes: Buffer.byteLength(JSON.stringify(reply)) };
}

const refusal = ({ reply }: Exchange) => (reply.type === "error" ? { type: reply.type, code: reply.code, message: reply.message, fieldPath: reply.fieldPath ?? "" } : { type: reply.type });

async function main(): Promise<void> {
  const signal = AbortSignal.timeout(SMOKE_DEADLINE_MS);
  const endpoint = await loadLanePlaneEndpoint(process.env, signal, MAX_TRACKED_WORK_REPLY_BYTES);
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const ack = plane.history().find((message) => message.type === "hello.ack");
    assert.ok(ack?.type === "hello.ack", "the host sent no hello.ack");
    line("hello.ack", { slicesCapability: ack.capabilities.includes(TRACKED_WORK_SLICES_CAPABILITY), maxPayload: MAX_TRACKED_WORK_REPLY_BYTES });
    assert.ok(ack.capabilities.includes(TRACKED_WORK_SLICES_CAPABILITY), "the host does not offer lanes tracked-work slices");

    const pageExchange = await exchange(plane, { type: "tracked-work.page.get", requestId: randomUUID(), version: "1", request: JSON.stringify({ ...ALL_DIRECTORS, project: null }) }, signal);
    assert.equal(pageExchange.reply.type, "tracked-work.page.snapshot", JSON.stringify(refusal(pageExchange)));
    const page = pageExchange.reply.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(pageExchange.reply.page) : undefined;
    assert.ok(page?.ok === true, "the page did not decode");
    line("page", { type: pageExchange.reply.type, frameBytes: pageExchange.bytes, projects: page.value.rail.length });

    let chosen: Readonly<{ itemId: string; revision: string; completed: number; summaryBytes: number; members: number }> | undefined;
    for (const { itemId } of page.value.rail) {
      const summaryExchange = await exchange(plane, { type: "tracked-work.summary.get", requestId: randomUUID(), version: "1", request: JSON.stringify({ ...ALL_DIRECTORS, project: itemId }) }, signal);
      assert.equal(summaryExchange.reply.type, "tracked-work.summary.snapshot", JSON.stringify(refusal(summaryExchange)));
      const summary = summaryExchange.reply.type === "tracked-work.summary.snapshot" ? decodeTrackedWorkSummary(summaryExchange.reply.summary) : undefined;
      assert.ok(summary?.ok === true, "a summary did not decode");
      const detail = summary.value.selection.kind === "project" ? summary.value.selection.detail : undefined;
      if (detail?.completed !== null && detail?.completed !== undefined && detail.completed.list.rows > 0) {
        chosen = { itemId, revision: detail.completed.list.revision, completed: detail.completed.list.rows, summaryBytes: summaryExchange.bytes, members: detail.members?.length ?? 0 };
        break;
      }
    }
    assert.ok(chosen !== undefined, "no tracked project has a completed member to slice");
    line("summary", { type: "tracked-work.summary.snapshot", frameBytes: chosen.summaryBytes, members: chosen.members, completedRows: chosen.completed });

    const sliceExchange = await exchange(plane, { type: "tracked-work.slice.get", requestId: randomUUID(), version: "1",
      request: JSON.stringify({ ...ALL_DIRECTORS, project: chosen.itemId, list: "completed", revision: chosen.revision }) }, signal);
    const slice = sliceExchange.reply.type === "tracked-work.slice.snapshot" ? decodeTrackedWorkSlice(sliceExchange.reply.slice) : undefined;
    assert.ok(slice?.ok === true && slice.value.result.kind === "completed" && slice.value.result.rows.length > 0, `the slice was not a populated completed slice: ${JSON.stringify(refusal(sliceExchange))}`);
    assert.equal(slice.value.request.revision, chosen.revision);
    line("slice", { type: sliceExchange.reply.type, frameBytes: sliceExchange.bytes, kind: slice.value.result.kind, rows: slice.value.result.rows.length, revisionMatched: true, more: slice.value.result.nextCursor !== null });

    const register = await exchange(plane, { type: "tracked-work.register", requestId: randomUUID(), version: "1", registration: "{" }, signal);
    assert.deepEqual(refusal(register), { type: "error", code: "unauthorized", message: "A lane connection cannot send tracked-work.register", fieldPath: "type" });
    line("register", refusal(register));
    const trackedIds = new Set(page.value.rail.map(({ itemId }) => itemId));
    const unusedItemId = randomUUID();
    assert.ok(!trackedIds.has(unusedItemId));
    const remove = await exchange(plane, { type: "tracked-work.remove", requestId: randomUUID(), version: "1", itemId: unusedItemId }, signal);
    assert.deepEqual(refusal(remove), { type: "error", code: "unauthorized", message: "A lane connection cannot send tracked-work.remove", fieldPath: "type" });
    line("remove", { ...refusal(remove), itemIdUnused: true });
    const orchestrator = await exchange(plane, { type: "tracked-work.orchestrator.set", requestId: randomUUID(), version: "1", itemId: unusedItemId, name: null }, signal);
    assert.deepEqual(refusal(orchestrator), { type: "error", code: "unauthorized", message: "A lane connection cannot send tracked-work.orchestrator.set", fieldPath: "type" });
    line("orchestrator", { ...refusal(orchestrator), itemIdUnused: true });

    const burstRequest = JSON.stringify({ ...ALL_DIRECTORS, project: null });
    let answered = 0;
    let tooSoon: Exchange | undefined;
    const started = performance.now();
    while (tooSoon === undefined && answered < BURST_LIMIT) {
      const batch = await Promise.all(Array.from({ length: BURST_BATCH }, () =>
        exchange(plane, { type: "tracked-work.page.get", requestId: randomUUID(), version: "1", request: burstRequest }, signal)));
      tooSoon = batch.find(({ reply }) => reply.type === "error" && reply.code === "too-soon");
      answered += batch.filter(({ reply }) => reply.type === "tracked-work.page.snapshot").length;
      const other = batch.find(({ reply }) => reply.type !== "tracked-work.page.snapshot" && !(reply.type === "error" && reply.code === "too-soon"));
      assert.equal(other, undefined, JSON.stringify(other === undefined ? {} : refusal(other)));
    }
    assert.ok(tooSoon !== undefined, `no too-soon after ${answered} page reads`);
    line("burst", { pageReadsAnswered: answered, firstRefusal: tooSoon.reply.type === "error" ? tooSoon.reply.code : tooSoon.reply.type, elapsedMs: Math.round(performance.now() - started) });
  } finally {
    plane.close("terminate");
  }
}

await main();
