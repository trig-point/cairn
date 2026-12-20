import {basename, resolve, sep} from "node:path";
import {expect, it} from "vitest";
import {WriteError} from "./errors.ts";
import {requireInsideRoot} from "./path-containment.ts";

it("rejects a raw path that shares the root prefix but resolves beside the root", () => {
	const realRoot = resolve("corpus-root");
	const destination = realRoot + sep + ".." + sep + basename(realRoot) + "-outside" + sep + "document.md";
	let caught: unknown;

	try {
		requireInsideRoot(realRoot, destination);
	} catch (error) {
		caught = error;
	}

	expect(caught).toBeInstanceOf(WriteError);
	expect((caught as WriteError).code).toBe("ESCAPES_ROOT");
});
