/*
 * The repeat-cosine invariant against the real runtime and the smallest pinned model (bge-small,
 * 133 MB). CI has no model files, so the test is skipped there, and its name says why.
 */
import {existsSync} from "node:fs";
import {join} from "node:path";
import {describe, expect, it} from "vitest";

import {cosineOf, REPEAT_COSINE_FLOOR} from "./bakeoff-embed.ts";
import {UNIT_NORM_TOLERANCE, vectorNorm} from "./bakeoff-adapters.ts";
import {resolveLocalAdapter} from "./local-adapters.ts";
import {LOCAL_MODELS_VARIABLE, modelDirectory, openLocalRuntime} from "./local-runtime.ts";

const adapter = resolveLocalAdapter("local-bge-small-en-v1.5");
const modelsRoot = process.env[LOCAL_MODELS_VARIABLE];
const present = modelsRoot !== undefined && existsSync(join(modelDirectory(modelsRoot, adapter), adapter.onnx.file));
const reason = present ? "" : ` (SKIPPED: ${LOCAL_MODELS_VARIABLE} does not hold ${adapter.model.repository}@${adapter.model.revision})`;

describe("the real local runtime", () => {
	it.skipIf(!present)(`reproduces a passage and a query at cosine >= 0.999 with unit vectors through ${adapter.name}${reason}`, async () => {
		const runtime = await openLocalRuntime(adapter, {modelsRoot});
		try {
			const passage = "Path: _global/storage/vector-cache.md\nTitle: Vector cache\n\nThe vector cache lives in SQLite, keyed by content hash.";
			const problems: string[] = [];
			for (const role of ["passage", "query"] as const) {
				const first = await runtime.embed(role, role, passage);
				const again = await runtime.embed(role, role, passage);
				if (!(cosineOf(first.vector, again.vector) >= REPEAT_COSINE_FLOOR)) problems.push(`${role} repeat cosine ${cosineOf(first.vector, again.vector)}`);
				for (const vector of [first.vector, again.vector]) if (!(Math.abs(vectorNorm(vector) - 1) <= UNIT_NORM_TOLERANCE)) problems.push(`${role} norm ${vectorNorm(vector)}`);
				if (first.vector.length !== adapter.nativeDimension) problems.push(`${role} dimension ${first.vector.length}`);
			}
			expect(problems).toEqual([]);
			expect(runtime.info.version).toBe(adapter.runtime.version);
		} finally {
			await runtime.close();
		}
	});
});
