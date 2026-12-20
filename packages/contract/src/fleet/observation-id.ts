/**
 * A sidecar that mints a fresh observation id for every open marks it with this prefix. A marked id
 * is never opened twice, so a connector keeps no epoch for it; an unmarked id may be reopened by an
 * older sidecar, and its epoch must carry over because that sidecar's ring refuses a repeat.
 */
const SINGLE_USE_PREFIX = "once:";

export function singleUseObservationId(baseId: string, generation: number): string {
  return `${SINGLE_USE_PREFIX}${baseId}:${String(generation)}`;
}

export function isSingleUseObservationId(observationId: string): boolean {
  return observationId.startsWith(SINGLE_USE_PREFIX);
}

/** The base a marked id was minted from, or undefined for an unmarked or malformed id. */
export function singleUseObservationBase(observationId: string): string | undefined {
  if (!isSingleUseObservationId(observationId)) return undefined;
  const rest = observationId.slice(SINGLE_USE_PREFIX.length);
  const separator = rest.lastIndexOf(":");
  return separator <= 0 ? undefined : rest.slice(0, separator);
}
