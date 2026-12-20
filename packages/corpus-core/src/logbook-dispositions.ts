import {parseDispositionBlock} from "@cairn/core";

/**
 * Convention errors for a logbook whose disposition YAML the readback parser
 * rejects. Returns [] for every other kind and for a logbook with no block.
 *
 * The reader (aidb_disposition_lookup) marks a malformed logbook UNAVAILABLE,
 * and one unavailable document forces every dedupe lookup to `unavailable`,
 * which bars selecting any new disposition (CAI-1257). Rejecting at write time
 * is the only place the author is still present to fix it.
 */
export function logbookDispositionErrors(kindId: string | undefined, content: string): string[] {
	if (kindId !== "logbook") return [];
	const parsed = parseDispositionBlock(content);
	if (parsed.status !== "malformed") return [];
	return [`disposition YAML would be unreadable by aidb_disposition_lookup: ${parsed.error}`];
}
