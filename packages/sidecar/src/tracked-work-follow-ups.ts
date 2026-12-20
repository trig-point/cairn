import type { EvidenceRole, RefreshRequest } from "@cairn/contract/tracked-work";

/** Follow-up reads one item may start between two scheduled polls, counted across roles and batches. */
export const MAX_FOLLOW_UPS = 3;
/** The wait before a key's first, second and third follow-up, as a share of the connection's interval. */
const DELAY_DIVISORS = [8, 4, 2] as const;

const LINEAR_ROLES: readonly EvidenceRole[] = ["project", "membership", "links"];
const LINEAR_RETRYABLE: ReadonlySet<string> = new Set(["unreachable", "read-error", "no-outcome", "credential-store-unavailable", "http-500", "http-502", "http-503", "http-504"]);
/** Content failures a membership read can clear on its own; a project or links read has none. */
export const MEMBERSHIP_RETRYABLE: ReadonlySet<string> = new Set(["membership-incomplete", "source-changed"]);

/**
 * Whether a read is worth repeating before the poll. A stored failure is read again only when the allowlist lists it,
 * whatever the request's reason, so every refusal, 4xx, credential error and unknown string waits; any other request is.
 */
export function retryable(request: Pick<RefreshRequest, "role" | "reason">, failure: string | null): boolean {
  if (failure === null) return request.reason !== "failed";
  if (!LINEAR_ROLES.includes(request.role)) return false;
  return LINEAR_RETRYABLE.has(failure) || (request.role === "membership" && MEMBERSHIP_RETRYABLE.has(failure));
}

type Entry = { attempts: number; lastAt: number };

/** Each item's follow-up count since its last poll, and how often and when each of its keys was read again. */
export class FollowUpLedger {
  readonly #items = new Map<string, { started: number; keys: Map<string, Entry> }>();

  /** Only a scheduled poll resets the count; the keys' delays stay. */
  poll(itemId: string): void {
    const item = this.#items.get(itemId);
    if (item !== undefined) item.started = 0;
  }

  remaining(itemId: string): number {
    return MAX_FOLLOW_UPS - (this.#items.get(itemId)?.started ?? 0);
  }

  /** A key clears only when the evaluator stops asking for it. */
  keep(itemId: string, named: ReadonlySet<string>): void {
    const item = this.#items.get(itemId);
    if (item === undefined) return;
    for (const key of item.keys.keys()) if (!named.has(key)) item.keys.delete(key);
  }

  forget(itemId: string): void {
    this.#items.delete(itemId);
  }

  /** The later of the stored attempt and the last follow-up, plus this key's next wait. */
  dueAt(itemId: string, key: string, startedAt: number, intervalMs: number): number {
    const entry = this.#items.get(itemId)?.keys.get(key);
    const divisor = DELAY_DIVISORS[Math.min(entry?.attempts ?? 0, DELAY_DIVISORS.length - 1)]!;
    return Math.max(startedAt, entry?.lastAt ?? 0) + intervalMs / divisor;
  }

  record(itemId: string, keys: readonly string[], at: number): void {
    const item = this.#items.get(itemId) ?? { started: 0, keys: new Map<string, Entry>() };
    item.started += 1;
    for (const key of keys) item.keys.set(key, { attempts: (item.keys.get(key)?.attempts ?? 0) + 1, lastAt: at });
    this.#items.set(itemId, item);
  }
}
