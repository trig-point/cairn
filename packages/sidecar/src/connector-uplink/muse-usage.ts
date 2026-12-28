import { MUSE_READ_EVERY_MS, type MuseReading, type MuseUsage } from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

type Read = Extract<MuseReading, { status: "read" }>;
type Failure = Extract<MuseReading, { status: "unavailable" }>["reason"];
/** The reason shown when every machine failed: the one a person can act on first. */
const WORST_FIRST: readonly Failure[] = ["signed-out", "failed", "not-installed"];
type Options = Readonly<{
  /** The connected machines that offer the read, with the name to show. */
  machines: () => readonly Readonly<{ nodeId: string; name: string }>[];
  /** Asks one machine; settles with its answer, or rejects. */
  dispatch: (nodeId: string) => Promise<MuseReading>;
  clock?: ReviewCapacityClock;
  onDiagnostic?: (message: string) => void;
}>;

/** Answers from the cache at once; asking starts a round, at most one each MUSE_READ_EVERY_MS. */
export function createMuseUsage({ machines, dispatch, onDiagnostic = () => undefined,
  clock = () => ({ wallMs: Date.now(), monotonicMs: performance.now() }),
}: Options): () => MuseUsage {
  let last: Readonly<{ reading: Read; nodeId: string; machine: string }> | undefined;
  let failure: Failure | undefined;
  let startedAt: number | undefined;
  let reading = false;

  async function round(found: ReturnType<typeof machines>): Promise<void> {
    const ordered = [...found].sort((first, second) => Number(second.nodeId === last?.nodeId) - Number(first.nodeId === last?.nodeId));
    const failures = new Set<Failure>();
    for (const { nodeId, name } of ordered) {
      let answer: MuseReading;
      try {
        answer = await dispatch(nodeId);
      } catch (error) {
        onDiagnostic(`muse usage: read failed (${error instanceof Error ? error.name : "unknown"})`);
        answer = { status: "unavailable", reason: "failed" };
      }
      if (answer.status === "unavailable") {
        failures.add(answer.reason);
        continue;
      }
      if (last === undefined || answer.measuredAt >= last.reading.measuredAt) last = { reading: answer, nodeId, machine: name };
      failure = undefined;
      return;
    }
    failure = WORST_FIRST.find((reason) => failures.has(reason));
  }

  return () => {
    const found = machines();
    if (found.length > 0 && !reading && (startedAt === undefined || clock().monotonicMs - startedAt >= MUSE_READ_EVERY_MS)) {
      startedAt = clock().monotonicMs;
      reading = true;
      void round(found).finally(() => { reading = false; });
    }
    if (last === undefined) return { status: "unavailable", reason: failure ?? (reading ? "reading" : "no-machine") };
    const { reading: { tier, measuredAt, fiveHour, weekly }, machine } = last;
    const now = clock().wallMs;
    const stale = failure !== undefined || now - Date.parse(measuredAt) >= MUSE_READ_EVERY_MS;
    // Once a window has reset, its old share says nothing about the new one.
    const window = (value: Read["fiveHour"]) => Date.parse(value.resetAt) <= now
      ? { status: "unavailable" as const } : { status: "available" as const, ...value, measuredAt, stale };
    return { status: "read", tier, machine, measuredAt, stale, fiveHour: window(fiveHour), weekly: window(weekly) };
  };
}
