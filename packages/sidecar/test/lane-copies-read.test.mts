import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { laneCopiesDisposition } from "../src/lane-copies-read.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";

const COPY = { folder: "/spawn/copy", agent: "lane-1", ticket: "ABC-1", branch: "agent/lane-1", why: "Its agent runs." };
const operator = { accessRequired: true, inputOrigin: "operator", operatorAccess: { email: "operator", assertion: "now", expiresAt: Date.now() + 60_000 } };

async function ask(nodeId?: string, caller: object = operator, fleetRead = true) {
  const dispatched: unknown[] = [];
  const dispatch = ((machine: string, _caller: unknown, action: UplinkActionName, payload: unknown, options: { mutation: boolean }) => {
    dispatched.push({ machine, action, payload, mutation: options.mutation });
    const settlement = machine === "answers" ? { outcome: "ok", result: { copies: [COPY] } } : { outcome: "unknown", cause: "deadline" };
    return { kind: "dispatched", settled: Promise.resolve({ settlement }) };
  }) as unknown as MachineAuthorityRegistry["dispatch"];
  const disposition = laneCopiesDisposition({
    authority: { dispatch },
    capabilitiesFor: (machine) => machine === "old" ? [] : ["lane.copies"],
    isConnectedFor: (machine) => machine !== "away",
    members: () => fleetRead ? ["answers", "silent", "old", "away"] : undefined,
    callDeadlineMs: 1_000,
    diagnostics: (error) => { throw error; },
  });
  assert.equal(disposition.kind, "handler");
  const replied = Promise.withResolvers<ServerMessage>();
  if (disposition.kind === "handler") {
    await disposition.handle({ type: "lane.copies.request", requestId: "ask-1", ...(nodeId === undefined ? {} : { nodeId }) },
      { ...caller, send: replied.resolve } as unknown as RouterHandlerContext);
  }
  return { reply: await replied.promise, dispatched };
}

void test("every machine is asked, and one that is not read is named apart from its copies", async () => {
  const { reply, dispatched } = await ask();
  assert.deepEqual(reply, { type: "lane.copies.result", requestId: "ask-1", machines: [
    { nodeId: "answers", state: "listed", copies: [COPY] },
    { nodeId: "silent", state: "no-answer", reason: "deadline" },
    { nodeId: "old", state: "no-answer", reason: "its Cairn does not list copies" },
    { nodeId: "away", state: "no-answer", reason: "not connected" },
  ] });
  assert.deepEqual(dispatched, ["answers", "silent"].map(machine => ({ machine, action: "lane.copies", payload: {}, mutation: false })));
});

void test("the list is refused to a caller who is no operator, and for a machine that is not in the fleet", async () => {
  const stranger = await ask(undefined, { accessRequired: true, inputOrigin: "operator" });
  assert.deepEqual([stranger.reply.type, stranger.dispatched], ["error", []]);
  const unknown = await ask("nowhere");
  assert.partialDeepStrictEqual(unknown.reply, { type: "error", code: "not-found" });
});

void test("a fleet that could not be read is said, never listed as an empty one", async () => {
  const { reply, dispatched } = await ask(undefined, operator, false);
  assert.deepEqual([reply, dispatched], [{ type: "lane.copies.result", requestId: "ask-1", fleetNotRead: true, machines: [] }, []]);
});
