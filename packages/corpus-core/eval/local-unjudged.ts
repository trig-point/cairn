/*
 * The local tier's input to additive judging (task 2.4): each local configuration ranks every query
 * in process, and `collectUnjudged` from the GPU rig pools the unlabeled top-10 pairs, so both tiers
 * feed the task 1.4 runner the same pool format.
 */
import {BakeoffError} from "./bakeoff-errors.ts";
import type {RankedSource} from "./bakeoff-unjudged.ts";
import type {EngineSession} from "./engine-types.ts";
import type {EvalQuery} from "./inputs.ts";
import type {LocalConfiguration} from "./local-engine.ts";

/** One session at a time, so only one model is resident; each session closes even when ranking fails. */
export async function rankLocalSources(
	configurations: readonly LocalConfiguration[],
	queries: readonly EvalQuery[],
	open: (configuration: LocalConfiguration) => Promise<EngineSession>,
	log: (line: string) => void,
): Promise<RankedSource[]> {
	const sources: RankedSource[] = [];
	for (const configuration of configurations) {
		const session = await open(configuration);
		try {
			const rankings = new Map<string, readonly string[]>();
			for (const query of queries) {
				const ranking = (await session.rank(query.query)).semantic;
				if (ranking === undefined) throw new BakeoffError("INVALID_ARGUMENTS", `${configuration.name} returned no semantic ranking for ${query.id}`);
				rankings.set(query.id, ranking);
			}
			sources.push({name: configuration.name, rankings});
		} finally {
			await session.close?.();
		}
		log(`${configuration.name}: ranked ${queries.length} queries`);
	}
	return sources;
}
