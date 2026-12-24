/**
 * Pure half of the keystroke probe: the recorded event shapes, the hop derivation for one typed
 * key, and the per-hop statistics. Every time is milliseconds on one monotonic clock shared by
 * the probe's client and its socket taps, so differences between events are comparable.
 */

/** input confirms by echo, keystroke is input acked on write, keys goes out as key names. */
export type InputRoute = "input" | "keystroke" | "keys";

export type ProbeEvent =
  | Readonly<{ kind: "client-send"; at: number; trial: number; route: InputRoute; text: string; requestId: string }>
  | Readonly<{ kind: "client-ack"; at: number; requestId: string; outcome: "accepted" | "error"; code?: string; detail?: string }>
  | Readonly<{ kind: "client-frame"; at: number; sequence: number; text: string }>
  | Readonly<{ kind: "daemon-call"; at: number; repliedAt: number | null; method: string; paneId?: string; text?: string }>
  | Readonly<{ kind: "daemon-frame"; at: number; text: string }>;

const HOP_NAMES = [
  "sidecar wait",
  "baseline read",
  "send call",
  "pane echo",
  "frame forward",
  "echo confirmation",
  "keystroke to echo",
  "keystroke to ack",
] as const;

type HopName = typeof HOP_NAMES[number];

export type TrialHops = Readonly<{
  trial: number;
  route: InputRoute;
  text: string;
  hops: Readonly<Partial<Record<HopName, number>>>;
}>;

export type HopSummary = Readonly<{
  hop: HopName;
  count: number;
  median: number | null;
  p95: number | null;
}>;

type ClientSend = Extract<ProbeEvent, { kind: "client-send" }>;
type DaemonCall = Extract<ProbeEvent, { kind: "daemon-call" }>;

const SEND_METHODS: Readonly<Record<InputRoute, string>> = {
  input: "pane.send_text",
  keystroke: "pane.send_text",
  keys: "pane.send_keys",
};

/** Text a daemon key batch carries, so a keys-route send can be matched like a text send. */
export function daemonCallText(method: string, params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  const record = params as Record<string, unknown>;
  if (method === "pane.send_text" && typeof record.text === "string") {
    return record.text;
  }
  if (method === "pane.send_keys" && Array.isArray(record.keys)) {
    const keys = record.keys.filter((key): key is string => typeof key === "string");
    return keys.length === record.keys.length ? keys.join("") : undefined;
  }
  return undefined;
}

function firstAtOrAfter<EventType extends ProbeEvent>(
  events: readonly EventType[],
  floor: number,
  matches: (event: EventType) => boolean,
): EventType | undefined {
  return events.find((event) => event.at >= floor && matches(event));
}

function difference(later: number | null | undefined, earlier: number | null | undefined): number | undefined {
  if (later === null || later === undefined || earlier === null || earlier === undefined) {
    return undefined;
  }
  return later - earlier;
}

/**
 * Derives each hop of every typed key on one pane. The sidecar writes a session's keys in the
 * order they were sent, so writes are matched to keys in that order. An input-route key's baseline
 * read starts after the previous key's last confirming read; a hop with no bounding event is left out.
 */
export function deriveTrialHops(events: readonly ProbeEvent[], paneId: string): TrialHops[] {
  const ordered = [...events].sort((left, right) => left.at - right.at);
  const sends = ordered.filter((event): event is ClientSend => event.kind === "client-send");
  const acks = ordered.filter((event) => event.kind === "client-ack");
  const clientFrames = ordered.filter((event) => event.kind === "client-frame");
  const daemonCalls = ordered.filter((event): event is DaemonCall => event.kind === "daemon-call" && event.paneId === paneId);
  const daemonFrames = ordered.filter((event) => event.kind === "daemon-frame");

  let nextWriteIndex = 0;
  let inputWorkFloor = Number.NEGATIVE_INFINITY;
  return sends.map((send) => {
    const ack = acks.find((event) => event.requestId === send.requestId);
    const writeIndex = daemonCalls.findIndex((call, index) => (
      index >= nextWriteIndex
      && call.at >= send.at
      && call.method === SEND_METHODS[send.route]
      && call.text === send.text
    ));
    const sendCall = writeIndex < 0 ? undefined : daemonCalls[writeIndex];
    if (writeIndex >= 0) {
      nextWriteIndex = writeIndex + 1;
    }
    let firstCall = sendCall;
    if (send.route === "input") {
      const baselineCall = firstAtOrAfter(daemonCalls, Math.max(send.at, inputWorkFloor), () => true);
      firstCall = baselineCall !== undefined && sendCall !== undefined && baselineCall.at <= sendCall.at ? baselineCall : undefined;
      inputWorkFloor = lastConfirmingReply(daemonCalls, sendCall, ack) ?? inputWorkFloor;
    }
    const daemonEcho = sendCall === undefined
      ? undefined
      : firstAtOrAfter(daemonFrames, sendCall.at, (frame) => frame.text.includes(send.text));
    const clientEcho = firstAtOrAfter(clientFrames, send.at, (frame) => frame.text.includes(send.text));

    const measured: Readonly<Record<HopName, number | undefined>> = {
      "sidecar wait": difference(firstCall?.at, send.at),
      "baseline read": send.route === "input" ? difference(sendCall?.at, firstCall?.at) : undefined,
      "send call": difference(sendCall?.repliedAt, sendCall?.at),
      "pane echo": difference(daemonEcho?.at, sendCall?.at),
      "frame forward": difference(clientEcho?.at, daemonEcho?.at),
      "echo confirmation": send.route === "input" ? difference(ack?.at, sendCall?.repliedAt) : undefined,
      "keystroke to echo": difference(clientEcho?.at, send.at),
      "keystroke to ack": ack?.outcome === "accepted" ? difference(ack.at, send.at) : undefined,
    };
    const hops: Partial<Record<HopName, number>> = {};
    for (const hop of HOP_NAMES) {
      const value = measured[hop];
      if (value !== undefined) {
        hops[hop] = value;
      }
    }
    return { trial: send.trial, route: send.route, text: send.text, hops };
  });
}

// The ack leaves only after the last confirming read replied, so that reply is the latest one
// before the ack arrived; the next key's baseline read cannot start before it.
function lastConfirmingReply(
  calls: readonly DaemonCall[],
  sendCall: DaemonCall | undefined,
  ack: ProbeEvent | undefined,
): number | undefined {
  if (sendCall === undefined || ack === undefined) {
    return sendCall?.repliedAt ?? undefined;
  }
  const replies = calls
    .filter((call) => call.at >= sendCall.at && call.repliedAt !== null && call.repliedAt <= ack.at)
    .map((call) => call.repliedAt as number);
  return replies.length === 0 ? undefined : Math.max(...replies);
}

/** Nearest-rank percentile over an ascending list; null when there is nothing to rank. */
export function percentile(ascending: readonly number[], fraction: number): number | null {
  if (ascending.length === 0) {
    return null;
  }
  const rank = Math.max(1, Math.ceil(fraction * ascending.length));
  return ascending[Math.min(rank, ascending.length) - 1] ?? null;
}

export function summarizeHops(trials: readonly TrialHops[]): HopSummary[] {
  return HOP_NAMES.map((hop) => {
    const values = trials
      .map((trial) => trial.hops[hop])
      .filter((value): value is number => value !== undefined)
      .sort((left, right) => left - right);
    return {
      hop,
      count: values.length,
      median: percentile(values, 0.5),
      p95: percentile(values, 0.95),
    };
  });
}

function formatMilliseconds(value: number | null): string {
  return value === null ? "not timed" : value.toFixed(1);
}

export function renderHopTable(title: string, summaries: readonly HopSummary[]): string {
  const rows = summaries.map((summary) => (
    `| ${summary.hop} | ${String(summary.count)} | ${formatMilliseconds(summary.median)} | ${formatMilliseconds(summary.p95)} |`
  ));
  return [`### ${title}`, "", "| hop | keys | median ms | p95 ms |", "| --- | --- | --- | --- |", ...rows].join("\n");
}
