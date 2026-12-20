import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {truncateAndRenormalize, UNIT_NORM_TOLERANCE, vectorNorm} from "./bakeoff-adapters.ts";
import {LOCAL_ADAPTERS} from "./local-adapters.ts";
import {finishVector} from "./local-runtime.ts";

const component = fc.float({min: -1, max: 1, noNaN: true, noDefaultInfinity: true});
const scale = fc.constantFrom(1e-3, 1, 9.2, 117, 1e4);

describe("local vectors", () => {
	it("are unit length within 1e-5 after normalization, and after truncation to each of the adapter's dimensions", () => {
		const violations: string[] = [];
		for (const adapter of LOCAL_ADAPTERS) {
			fc.assert(
				fc.property(fc.array(component, {minLength: adapter.nativeDimension, maxLength: adapter.nativeDimension}), scale, (components, factor) => {
					const raw = Float32Array.from(components, (value) => value * factor);
					if (vectorNorm(raw) === 0) return;
					const native = finishVector(raw, "random");
					if (!(Math.abs(vectorNorm(native) - 1) <= UNIT_NORM_TOLERANCE)) violations.push(`${adapter.name} native: norm ${vectorNorm(native)}`);
					for (const dimension of adapter.matryoshkaDimensions) {
						// A prefix with no length has no direction to keep; truncation refuses it by name.
						if (vectorNorm(native.subarray(0, dimension)) === 0) continue;
						const truncated = truncateAndRenormalize(native, dimension);
						if (truncated.length !== dimension) violations.push(`${adapter.name} at ${dimension}: length ${truncated.length}`);
						if (!(Math.abs(vectorNorm(truncated) - 1) <= UNIT_NORM_TOLERANCE)) violations.push(`${adapter.name} at ${dimension}: norm ${vectorNorm(truncated)}`);
					}
				}),
				{numRuns: 40},
			);
		}
		expect(violations).toEqual([]);
	});

	it("keep the leading components' direction when truncated", () => {
		const violations: string[] = [];
		fc.assert(
			fc.property(fc.array(component, {minLength: 768, maxLength: 768}), (components) => {
				const native = Float32Array.from(components);
				const prefixNorm = vectorNorm(native.subarray(0, 512));
				if (prefixNorm === 0) return;
				const truncated = truncateAndRenormalize(native, 512);
				for (let position = 0; position < 512; position++) {
					if (Math.abs(truncated[position] - native[position] / prefixNorm) > 1e-6) violations.push(`component ${position}`);
				}
			}),
			{numRuns: 40},
		);
		expect(violations).toEqual([]);
	});
});
