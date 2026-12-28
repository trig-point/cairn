import {corpusComparisons} from "./corpus.ts";

/** Runs a scan whose every `yield` is a place where other reads may run, and where a canceled one stops. */
export async function runInTurns<Result>(scan: Generator<void, Result, void>, signal?: AbortSignal): Promise<Result> {
	for (;;) {
		signal?.throwIfAborted();
		const step = scan.next();
		if (step.done) return step.value;
		await new Promise((resolve) => setImmediate(resolve));
		// A comparison of the files takes many turns; one batch between each would slow the read that waits for it.
		await corpusComparisons();
	}
}

/** The same scan in one piece, for a caller with nothing else to answer. */
export function runAtOnce<Result>(scan: Generator<void, Result, void>): Result {
	for (;;) {
		const step = scan.next();
		if (step.done) return step.value;
	}
}
