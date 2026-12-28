import {
  GEMINI_STALE_MS,
  decodeUsageSnapshot,
  errorSchema,
  MAX_USAGE_REPLY_BYTES,
  PROVIDER_USAGE_VERSION,
  USAGE_REQUEST_DEADLINE_MS,
  usageSnapshotSchema,
  type UsageGetMessage,
  type UsageProviderState,
  type UsageSnapshot,
} from "@cairn/contract";

import { createClientRequestId } from "./hello.ts";

type Providers = UsageSnapshot["providers"];
export type UsageReading =
  | { readonly kind: "loading" | "disconnected" | "unavailable" | "denied" }
  | { readonly kind: "ready"; readonly providers: Providers; readonly gemini?: UsageSnapshot["gemini"]; readonly muse?: UsageSnapshot["muse"] };

export interface UsageReader {
  read: () => UsageReading;
  subscribe: (listener: () => void) => () => void;
  activate: () => () => void;
  refresh: () => void;
}

const loading: UsageReading = { kind: "loading" };
const disconnected: UsageReading = { kind: "disconnected" };
const unavailable: UsageReading = { kind: "unavailable" };
const denied: UsageReading = { kind: "denied" };
const requestPrefix = "usage";
const encoder = new TextEncoder();

function expireProvider(provider: UsageProviderState): UsageProviderState {
  return provider.status === "fresh"
    ? { status: "unavailable", reason: "stale", lastObservedAt: provider.observedAt }
    : provider;
}

function frameFits(text: string): boolean {
  return text.length <= MAX_USAGE_REPLY_BYTES && encoder.encode(text).byteLength <= MAX_USAGE_REPLY_BYTES;
}

export function createUsageReader(send: (text: string) => boolean, now = () => Date.now()) {
  let active = false;
  let connection: "connecting" | "connected" | "disconnected" = "connecting";
  let reading: UsageReading = loading;
  let pending: { requestId: string; startedAt: number; timer: ReturnType<typeof setTimeout> } | undefined;
  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  let cutoff: number | undefined;
  let geminiTimer: ReturnType<typeof setTimeout> | undefined;
  /** The host's clock less this one, from the last snapshot. */
  let hostAhead = 0;
  const listeners = new Set<() => void>();

  function publish(next: UsageReading): void {
    if (reading === next) return;
    reading = next;
    for (const listener of listeners) listener();
  }

  function clearFreshness(): void {
    clearTimeout(freshnessTimer);
    freshnessTimer = undefined;
    cutoff = undefined;
  }

  /** The same object unless a half has just become old. */
  function aged(gemini: UsageSnapshot["gemini"]): UsageSnapshot["gemini"] {
    if (gemini?.status !== "available") return gemini;
    const age = <Half extends typeof gemini.accounts | typeof gemini.keys>(half: Half): Half =>
      half.status === "read" && !half.stale && now() + hostAhead - Date.parse(half.readAt) >= GEMINI_STALE_MS
        ? { ...half, stale: true } : half;
    const [accounts, keys] = [age(gemini.accounts), age(gemini.keys)];
    return accounts === gemini.accounts && keys === gemini.keys ? gemini : { ...gemini, accounts, keys };
  }

  function scheduleGemini(): void {
    clearTimeout(geminiTimer);
    if (reading.kind !== "ready" || reading.gemini?.status !== "available") return;
    const due = [reading.gemini.accounts, reading.gemini.keys].flatMap((half) =>
      half.status === "read" && !half.stale ? [Date.parse(half.readAt) + GEMINI_STALE_MS - hostAhead] : []);
    if (due.length === 0) return;
    geminiTimer = setTimeout(() => {
      expire();
      scheduleGemini();
    }, Math.max(1, Math.ceil(Math.min(...due) - now())));
  }

  function expire(): void {
    if (reading.kind !== "ready") return;
    const gemini = aged(reading.gemini);
    const due = cutoff !== undefined && now() >= cutoff;
    if (!due && gemini === reading.gemini) return;
    const { claude, codex } = reading.providers;
    if (due) clearFreshness();
    publish(ready(due ? { claude: expireProvider(claude), codex: expireProvider(codex) } : reading.providers, gemini, reading.muse));
  }

  function scheduleFreshness(deadline: number): void {
    const remaining = deadline - now();
    if (remaining <= 0) {
      expire();
      return;
    }
    freshnessTimer = setTimeout(() => {
      if (cutoff === deadline) scheduleFreshness(deadline);
    }, Math.ceil(remaining));
  }

  function clearPending(): void {
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    pending = undefined;
  }

  function timeOutRequest(requestId: string): void {
    if (pending?.requestId !== requestId) return;
    const remaining = USAGE_REQUEST_DEADLINE_MS - (now() - pending.startedAt);
    if (remaining > 0) {
      pending.timer = setTimeout(() => timeOutRequest(requestId), Math.ceil(remaining));
      return;
    }
    clearPending();
    failRead();
  }

  function failRead(accessDenied = false): void {
    if (!active) return;
    expire();
    if (accessDenied) clearFreshness();
    if (accessDenied || reading.kind !== "ready") publish(accessDenied ? denied : unavailable);
  }

  function refresh(): void {
    if (!active || connection !== "connected") return;
    expire();
    const startedAt = now();
    if (pending !== undefined) {
      if (startedAt - pending.startedAt < USAGE_REQUEST_DEADLINE_MS) return;
      clearPending();
      failRead();
    }
    const requestId = createClientRequestId(requestPrefix);
    const request: UsageGetMessage = { type: "usage.get", requestId, version: PROVIDER_USAGE_VERSION };
    const timer = setTimeout(() => timeOutRequest(requestId), USAGE_REQUEST_DEADLINE_MS);
    pending = { requestId, startedAt, timer };
    try {
      if (send(JSON.stringify(request))) return;
    } catch {
      // A send racing a socket close must settle without interrupting the feed.
    }
    clearPending();
    failRead();
  }

  /** A host without the Gemini or Muse part leaves no key behind. */
  const ready = (providers: Providers, gemini: UsageSnapshot["gemini"], muse: UsageSnapshot["muse"]): UsageReading =>
    ({ kind: "ready", providers, ...(gemini === undefined ? {} : { gemini }), ...(muse === undefined ? {} : { muse }) });

  function accept(snapshot: UsageSnapshot, startedAt: number): void {
    const { providers, nextFreshnessInMs } = snapshot;
    hostAhead = Date.parse(snapshot.evaluatedAt) - startedAt;
    const gemini = aged(snapshot.gemini);
    const deadline = nextFreshnessInMs === null ? undefined : startedAt + nextFreshnessInMs;
    if (deadline !== undefined && now() >= deadline) {
      expire();
      if (reading.kind !== "ready") {
        publish(ready({ claude: expireProvider(providers.claude), codex: expireProvider(providers.codex) }, gemini, snapshot.muse));
        scheduleGemini();
      }
      return;
    }
    clearFreshness();
    cutoff = deadline;
    publish(ready(providers, gemini, snapshot.muse));
    scheduleGemini();
    if (deadline !== undefined) scheduleFreshness(deadline);
  }

  function receive(frame: unknown, text: string): boolean {
    if (typeof frame !== "object" || frame === null || !("type" in frame)) return false;
    const requestId = "requestId" in frame ? frame.requestId : undefined;
    const usageError = frame.type === "error" && typeof requestId === "string"
      && requestId.startsWith(`web-${requestPrefix}-`);
    if (frame.type !== "usage.snapshot" && !usageError) return false;
    if (pending === undefined || requestId !== pending.requestId) return true;

    const { startedAt } = pending;
    clearPending();
    if (!active) return true;
    if (usageError) {
      const error = errorSchema.safeParse(frame);
      failRead(error.success && error.data.code === "unauthorized");
      return true;
    }
    if (now() - startedAt >= USAGE_REQUEST_DEADLINE_MS) {
      failRead();
      return true;
    }
    const envelope = frameFits(text) ? usageSnapshotSchema.safeParse(frame) : undefined;
    const snapshot = envelope?.success === true ? decodeUsageSnapshot(envelope.data.snapshot) : undefined;
    if (snapshot === undefined) failRead();
    else accept(snapshot, startedAt);
    return true;
  }

  const reader: UsageReader = {
    read: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate: () => {
      active = true;
      publish(connection === "disconnected" ? disconnected : loading);
      refresh();
      return () => {
        active = false;
        clearFreshness();
        clearTimeout(geminiTimer);
        publish(loading);
      };
    },
    refresh,
  };

  return {
    reader,
    receive,
    connect: () => {
      connection = "connected";
      if (!active) return;
      publish(loading);
      refresh();
    },
    disconnect: () => {
      connection = "disconnected";
      clearPending();
      clearFreshness();
      publish(disconnected);
    },
  };
}
