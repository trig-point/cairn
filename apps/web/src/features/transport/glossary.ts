import { errorSchema, glossaryDefinitionSchema, type GlossaryDefineMessage } from "@cairn/contract";

import { createClientRequestId } from "./hello.ts";

/**
 * `answered`: the host replied; `definition` is absent when it has none. `unsupported`: the host has no glossary route.
 * `failed`: no usable answer (never sent, deadline, disconnect, refusal, or an undecodable reply), so a later hover retries.
 */
export type GlossaryAnswer =
  | Readonly<{ kind: "answered"; definition?: string | undefined; learnMoreUrl: string; learnMoreLabel: string }>
  | Readonly<{ kind: "unsupported" | "failed" }>;

/** The clock the deadline and the hover delay run on; tests pass one they step by hand. */
export interface GlossaryClock {
  readonly now: () => number;
  /** Runs `callback` after `delayMs` and returns a function that cancels it. */
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
}

export interface GlossarySource {
  readonly clock: GlossaryClock;
  /** The settled answer for this term in this context, without a request; undefined when none is kept. */
  readonly cached: (term: string, context: string) => GlossaryAnswer | undefined;
  /** Asks the host; a second ask for the same pair while one is pending shares it. Never rejects. */
  readonly define: (term: string, context: string) => Promise<GlossaryAnswer>;
}

const GLOSSARY_REQUEST_DEADLINE_MS = 10_000;
/** Escaping at most doubles the reply's longest strings (600 + 2048 + 80 characters), plus the frame's own keys. */
const GLOSSARY_REPLY_MAX_CHARS = 8_192;
const requestPrefix = "glossary";
const failed: GlossaryAnswer = { kind: "failed" };
const unsupported: GlossaryAnswer = { kind: "unsupported" };

const browserGlossaryClock: GlossaryClock = {
  now: () => performance.now(),
  schedule: (delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

const cacheKey = (term: string, context: string): string => JSON.stringify([term, context]);

export function createGlossaryClient(send: (text: string) => boolean, clock: GlossaryClock = browserGlossaryClock) {
  let connected = false;
  const cache = new Map<string, GlossaryAnswer>();
  const pending = new Map<string, { key: string; startedAt: number; cancel: () => void; outcome: Promise<GlossaryAnswer>; resolve: (answer: GlossaryAnswer) => void }>();

  function settle(requestId: string, answer: GlossaryAnswer): void {
    const request = pending.get(requestId);
    if (request === undefined) return;
    request.cancel();
    pending.delete(requestId);
    if (answer.kind !== "failed") cache.set(request.key, answer);
    request.resolve(answer);
  }

  function answerOf(frame: unknown, text: string): GlossaryAnswer {
    if (text.length > GLOSSARY_REPLY_MAX_CHARS) return failed;
    const reply = glossaryDefinitionSchema.safeParse(frame);
    if (reply.success) {
      const { definition, learnMoreUrl, learnMoreLabel } = reply.data;
      return { kind: "answered", definition, learnMoreUrl, learnMoreLabel };
    }
    const error = errorSchema.safeParse(frame);
    const code = error.success ? error.data.code : undefined;
    return code === "unknown-message-type" || code === "not-implemented" ? unsupported : failed;
  }

  const source: GlossarySource = {
    clock,
    cached: (term, context) => cache.get(cacheKey(term, context)),
    define: (term, context) => {
      const key = cacheKey(term, context);
      const kept = cache.get(key);
      if (kept !== undefined) return Promise.resolve(kept);
      for (const request of pending.values()) if (request.key === key) return request.outcome;
      if (!connected) return Promise.resolve(failed);
      const requestId = createClientRequestId(requestPrefix);
      const message: GlossaryDefineMessage = { type: "glossary.define", requestId, version: "1", term, context };
      let resolve: (answer: GlossaryAnswer) => void = () => undefined;
      const outcome = new Promise<GlossaryAnswer>((settleOutcome) => { resolve = settleOutcome; });
      const cancel = clock.schedule(GLOSSARY_REQUEST_DEADLINE_MS, () => settle(requestId, failed));
      pending.set(requestId, { key, startedAt: clock.now(), cancel, outcome, resolve });
      let sent = false;
      try {
        sent = send(JSON.stringify(message));
      } catch {
        // A send racing a socket close settles as a failed lookup.
      }
      if (!sent) settle(requestId, failed);
      return outcome;
    },
  };

  /** Takes glossary replies and errors whose request ID has this client's prefix; any other frame passes on. */
  function receive(frame: unknown, text: string): boolean {
    if (typeof frame !== "object" || frame === null || !("type" in frame)) return false;
    const requestId = "requestId" in frame ? frame.requestId : undefined;
    if (frame.type !== "glossary.definition" && frame.type !== "error") return false;
    if (typeof requestId !== "string" || !requestId.startsWith(`web-${requestPrefix}-`)) return false;
    const request = pending.get(requestId);
    if (request === undefined) return true;
    // A reply after the deadline is a missed deadline, even when its timer has not fired yet.
    settle(requestId, clock.now() - request.startedAt >= GLOSSARY_REQUEST_DEADLINE_MS ? failed : answerOf(frame, text));
    return true;
  }

  return {
    source,
    receive,
    /** A new connection may reach an upgraded host, so answers kept from the last one are dropped. */
    connect: () => {
      connected = true;
      cache.clear();
    },
    disconnect: () => {
      connected = false;
      for (const requestId of [...pending.keys()]) settle(requestId, failed);
    },
  };
}
