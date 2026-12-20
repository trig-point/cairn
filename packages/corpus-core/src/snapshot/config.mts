/*
 * The paths a corpus snapshot home holds. Trimmed on import to what the current-pointer module
 * reads; the installer's config parsing stays in aidb's ops/corpus-snapshot.
 */
import {join, resolve} from "node:path";

export interface CorpusPaths {
	snapshots: string;
	current: string;
	currentTemp: string;
	currentPointer: string;
	currentPointerTemp: string;
}

export function corpusPaths(corpusHome: string): CorpusPaths {
	const home = resolve(corpusHome);
	return {
		snapshots: join(home, "snapshots"),
		current: join(home, "current"),
		currentTemp: join(home, "current.tmp"),
		currentPointer: join(home, "current.json"),
		currentPointerTemp: join(home, "current.json.tmp"),
	};
}
