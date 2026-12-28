import {corpusComparisons} from "./corpus.ts";

const TURN_MS = 25;

/** Runs a scan whose every `yield` is a place where other reads may run, and where a canceled one stops. */
export async function runInTurns<Result>(scan: Generator<void, Result, void>, signal?: AbortSignal, now: () => number = () => performance.now()): Promise<Result> {
	for (;;) {
		signal?.throwIfAborted();
		const started = now();
		do {
			const step = scan.next();
			if (step.done) return step.value;
		} while (now() - started < TURN_MS);
		await new Promise((resolve) => setImmediate(resolve));
		// A comparison of the files takes many turns of the event loop. Waiting for one only, the scan gets on when reads never stop.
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
