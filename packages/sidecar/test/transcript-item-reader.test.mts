import assert from "node:assert/strict";
import test from "node:test";
import type { ErrorMessage, TranscriptItemReadMessage } from "@cairn/contract";
import { serverMessageSchema } from "@cairn/contract";
import { MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { SessionTranscriptReader, type SessionTranscriptReaderOptions } from "../src/transcript/index.ts";

type Settlement =
  | Readonly<{ outcome: "ok"; result: unknown }>
  | Readonly<{ outcome: "refused" | "unsupported"; reason: unknown }>
  | Readonly<{ outcome: "unknown"; cause: string }>;

type Dispatch = Readonly<{ nodeId: string; action: string; payload: unknown }>;

const MACHINE = "node-agents";
const LISTED_SESSION = "5b1c2d3e-0000-4000-8000-00000000abcd";
const CHUNK = { text: "1\n2\n3\n", nextOffset: 6, totalBytes: 3_893, last: false } as const;
const GRACE_MS = 60_000;

type World = Readonly<{
  reader: SessionTranscriptReader;
  dispatches: Dispatch[];
  clock: { now: number };
  /** Settles every dispatch still waiting, in order, with the given settlement. */
  settle: (settlement: Settlement) => void;
}>;

function world(overrides: Partial<{ capabilities: readonly UplinkActionName[]; connected: boolean; listed: boolean }> = {}): World {
  const clock = { now: 10_000 };
  const dispatches: Dispatch[] = [];
  const waiting: Array<(settlement: Settlement) => void> = [];
  const authority = {
    dispatch: (nodeId: string, _caller: unknown, action: string, payload: unknown) => {
      dispatches.push({ nodeId, action, payload });
      return {
        kind: "dispatched",
        settled: new Promise((resolve) => {
          waiting.push((settlement) => resolve({
            settlement: { requestId: "uplink-1", action, cause: "reply", ...settlement },
            provenance: "not-applicable",
          }));
        }),
      };
    },
  } as unknown as SessionTranscriptReaderOptions["authority"];
  const reader = new SessionTranscriptReader({
    authority,
    capabilitiesFor: () => overrides.capabilities ?? ["transcript.read", "transcript.item.read"],
    isConnectedFor: () => overrides.connected ?? true,
    listsSession: (nodeId, sessionId) => (overrides.listed ?? true) && nodeId === MACHINE && sessionId === LISTED_SESSION,
    departedSessionGraceMs: GRACE_MS,
    callDeadlineMs: 15_000,
    clock: () => clock.now,
  });
  return {
    reader,
    dispatches,
    clock,
    settle: (settlement) => {
      for (const resolve of waiting.splice(0)) {
        resolve(settlement);
      }
    },
  };
}

function itemRead(overrides: Partial<TranscriptItemReadMessage> = {}): TranscriptItemReadMessage {
  return {
    type: "transcript.item.read",
    requestId: "item-1",
    nodeId: MACHINE,
    sessionId: LISTED_SESSION,
    vendor: "codex",
    itemId: "cx-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    offset: 131_000,
    ...overrides,
  };
}

async function answered(world: World, request: TranscriptItemReadMessage, settlement: Settlement, connection: object = {}): Promise<unknown> {
  const reply = world.reader.readItem(request, connection);
  world.settle(settlement);
  return await reply;
}

function assertError(reply: unknown, code: ErrorMessage["code"]): ErrorMessage {
  const parsed = serverMessageSchema.parse(reply);
  assert.equal(parsed.type, "error", `expected an error, received ${JSON.stringify(reply)}`);
  assert.equal(parsed.code, code, JSON.stringify(reply));
  return parsed;
}

void test("the machine's refusals reach the browser typed, output-unavailable as a transcript refusal, and none repeats the request", async () => {
  const cases = [
    [{ outcome: "refused", reason: { code: "output-unavailable" } }, "transcript-refused"],
    [{ outcome: "refused", reason: { code: "not-found" } }, "not-found"],
    [{ outcome: "refused", reason: { code: "invalid-payload" } }, "internal"],
    [{ outcome: "unsupported", reason: { code: "unsupported-action" } }, "not-implemented"],
    [{ outcome: "unknown", cause: "timeout" }, "feed-unavailable"],
    [{ outcome: "ok", result: { ...CHUNK, text: "x".repeat(MAX_TRANSCRIPT_REPLY_FRAME_BYTES) } }, "reply-over-cap"],
  ] as const;
  for (const [settlement, code] of cases) {
    const request = itemRead({ itemId: "tool-secret-item-4f2b" });
    const error = assertError(await answered(world(), request, settlement), code);
    assert.equal(error.transcriptRefusal, code === "transcript-refused" ? "output-unavailable" : undefined);
    assert.doesNotMatch(error.message, /secret-item|5b1c2d3e/u, "a refusal never repeats the request's item or session");
  }
});
