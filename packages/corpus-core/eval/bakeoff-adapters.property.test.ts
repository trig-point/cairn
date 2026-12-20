import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {ADAPTERS, UNIT_NORM_TOLERANCE, eligibleDimensions, truncateAndRenormalize, vectorNorm} from "./bakeoff-adapters.ts";

const component = fc.float({min: -1, max: 1, noNaN: true, noDefaultInfinity: true});

describe("Matryoshka truncation", () => {
	it("leaves every vector at unit length within 1e-5 at each eligible dimension of each adapter", () => {
		const violations: string[] = [];
		for (const adapter of ADAPTERS) {
			fc.assert(
				fc.property(fc.array(component, {minLength: adapter.nativeDimension, maxLength: adapter.nativeDimension}), (components) => {
					const vector = new Float32Array(components);
					for (const dimension of eligibleDimensions(adapter.nativeDimension)) {
						// A prefix with no length has no direction to keep; truncation refuses it by name.
						if (vectorNorm(vector.subarray(0, dimension)) === 0) continue;
						const norm = vectorNorm(truncateAndRenormalize(vector, dimension));
						if (!(Math.abs(norm - 1) <= UNIT_NORM_TOLERANCE)) violations.push(`${adapter.name} at ${dimension}: norm ${norm}`);
					}
				}),
				{numRuns: 40},
			);
		}
		expect(violations).toEqual([]);
	});
});
