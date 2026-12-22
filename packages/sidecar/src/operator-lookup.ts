import type { IncomingMessage, ServerResponse } from "node:http";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, replySettings, verifySettingsOperator } from "./settings-http.ts";

/** How long a lookup's answer is kept, counted from when it arrived. */
export const LOOKUP_ANSWER_KEPT_MS = 60_000;

export type KeptScope = Readonly<{ holder: string; context: string }>;
/** `dropped` turns true once the scope's holder is forgotten, after which the value must not be shown. */
type KeptAnswer<Value> = Readonly<{ value: Value; readAt: number; dropped: () => boolean }>;

type Held<Value> = Readonly<{ holder: string; cancel: AbortController; answer: KeptAnswer<Value> }>;
type Running<Value> = Readonly<{ holder: string; cancel: AbortController; ended: Promise<void>; answer: Promise<KeptAnswer<Value> | undefined> }>;

/** Keeps successful reads for a while and shares a running one, per connection, context and key. */
export class KeptReads<Value> {
  readonly #kept = new Map<string, Held<Value>>();
  readonly #running = new Map<string, Running<Value>>();
  readonly #keepMs: number;
  readonly #now: () => number;

  constructor(keepMs: number, now: () => number = Date.now) {
    this.#keepMs = keepMs;
    this.#now = now;
  }

  /** Undefined when the read was aborted, releasing its waiters before the read ends. */
  read(scope: KeptScope, key: string, read: (signal: AbortSignal) => Promise<Readonly<{ value: Value; keep: boolean }>>, shutdown: AbortSignal): Promise<KeptAnswer<Value> | undefined> {
    for (const [id, held] of this.#kept) if (this.#now() - held.answer.readAt >= this.#keepMs) this.#kept.delete(id);
    const id = JSON.stringify([scope.holder, scope.context, key]);
    const kept = this.#kept.get(id);
    if (kept !== undefined) return Promise.resolve(kept.answer);
    const running = this.#running.get(id);
    if (running !== undefined) return running.answer;
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const release = Promise.withResolvers<undefined>();
    const abort = () => release.resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const settled = read(signal).then(({ value, keep }) => {
      if (signal.aborted) return undefined;
      const answer: KeptAnswer<Value> = { value, readAt: this.#now(), dropped: () => signal.aborted };
      if (keep) this.#kept.set(id, { holder: scope.holder, cancel, answer });
      return answer;
    });
    const done = () => {
      signal.removeEventListener("abort", abort);
      if (this.#running.get(id)?.cancel === cancel) this.#running.delete(id);
    };
    const ended = settled.then(done, done);
    const answer = Promise.race([settled, release.promise]);
    this.#running.set(id, { holder: scope.holder, cancel, ended, answer });
    return answer;
  }

  /** Drops the holder's answers and aborts its reads at once; resolves when those reads have ended. */
  async forget(holder: string): Promise<void> {
    for (const [id, held] of this.#kept) {
      if (held.holder !== holder) continue;
      held.cancel.abort();
      this.#kept.delete(id);
    }
    const ending: Promise<void>[] = [];
    for (const [id, running] of this.#running) {
      if (running.holder !== holder) continue;
      running.cancel.abort();
      this.#running.delete(id);
      ending.push(running.ended);
    }
    await Promise.all(ending);
  }
}

/** One kind of thing the operator may look up: its path, the body it takes and the read behind it. */
export type OperatorLookupRoute<Asked> = Readonly<{
  path: string;
  /** Names the lookup in refusals. */
  name: string;
  /** The error for a body `parse` rejects. */
  invalid: string;
  parse: (body: unknown) => Asked | undefined;
  /** Resolves to a reply decided when called, so the operator is checked in the same step. */
  lookUp: (asked: Asked) => Promise<() => object>;
  diagnostics: (message: unknown) => void;
}>;

/** A POST from an allowed origin by a live operator; every other request is refused before the lookup. */
export function createOperatorLookupHandler<Asked>(
  config: CairnConfig["sidecar"],
  route: OperatorLookupRoute<Asked>,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== route.path) return false;
    void serve(request, response, config, route, verifier).catch((error: unknown) => {
      route.diagnostics(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: `${route.name} unavailable` });
    });
    return true;
  };
}

async function serve<Asked>(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  route: OperatorLookupRoute<Asked>, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  const signIn = () => replySettings(response, 403, { error: "Operator sign-in required" });
  if (!live()) return signIn();
  if (request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some((allowed) => canonicalBrowserOrigin(allowed) === origin)) {
    return replySettings(response, 403, { error: `${route.name} request refused` });
  }
  const body = await readSettingsJson(request);
  if (!live()) return signIn();
  const asked = route.parse(body);
  if (asked === undefined) return replySettings(response, 400, { error: route.invalid });
  const settle = await route.lookUp(asked);
  if (!live()) return signIn();
  replySettings(response, 200, settle());
}
