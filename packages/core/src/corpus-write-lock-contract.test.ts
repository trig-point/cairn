import fastCheck from "fast-check";
import {describe, expect, it} from "vitest";
import {

	CorpusWriteLockError,
	canonicalCorpusResource,
	withCorpusWriteLock,
	type CorpusWriteLock,
	type CorpusWriteLockHandle,
} from "./corpus-write-lock-contract";

/** For the cases where the lock hands back cleanly: being called at all is the failure. */
function noReleaseFailureExpected(error: unknown): void {
	throw new Error(`the lock should have been handed back cleanly, but release reported: ${String(error)}`);
}

/** Records the order of acquire, section and release, which is the whole thing the wrapper guarantees. */
function recordingLock(events: string[], acquireError?: Error): CorpusWriteLock {
	return {
		acquire(resource: string): Promise<CorpusWriteLockHandle> {
			if (acquireError) return Promise.reject(acquireError);
			events.push(`acquire:${resource}`);
			return Promise.resolve({
				resource,
				release: () => {
					events.push("release");
					return Promise.resolve();
				},
				abandon: () => {
					events.push("abandon");
					return Promise.resolve();
				},
			});
		},
	};
}

describe("canonicalCorpusResource", () => {
	it("collapses the forms that name one file", () => {
		expect(canonicalCorpusResource("a//b/./c.md")).toBe("a/b/c.md");
		expect(canonicalCorpusResource("a/b/c.md/")).toBe("a/b/c.md");
		expect(canonicalCorpusResource("a\\b\\c.md")).toBe("a/b/c.md");
	});

	it("refuses what cannot name a corpus file", () => {
		for (const bad of ["", "   ", "/absolute/path.md", "a/../../escape.md", "./", "."]) {
			const thrown = (() => {
				try {
					canonicalCorpusResource(bad);
					return null;
				} catch (error) {
					return error;
				}
			})();
			expect(thrown, bad).toBeInstanceOf(CorpusWriteLockError);
			expect((thrown as CorpusWriteLockError).code, bad).toBe("INVALID_RESOURCE");
		}
	});
});

describe("canonicalCorpusResource properties", () => {
	const segment = fastCheck.stringMatching(/^[a-z0-9_-]{1,12}$/);
	// `..` and `\` are in the generator deliberately. Without them the generated paths only ever reach
	// the ACCEPTING half of the law, and the refusal half would rest entirely on the fixed examples
	// above while the declaration still claimed "generated messy paths".
	const messyPath = fastCheck
		.array(
			fastCheck.oneof(
				segment,
				fastCheck.constant("."),
				fastCheck.constant(""),
				fastCheck.constant(".."),
				fastCheck.constant("a\\b"),
			),
			{minLength: 1, maxLength: 6},
		)
		.map((parts) => parts.join("/"));

	it("either refuses, or returns a fixed point with no segment that could rename the file", () => {
		fastCheck.assert(
			fastCheck.property(messyPath, (path) => {
				let canonical: string;
				try {
					canonical = canonicalCorpusResource(path);
				} catch (error) {
					// Refusal is half the law, not a counterexample: a path with no real segments, or one
					// that walks above the root, has no canonical form.
					expect(error).toBeInstanceOf(CorpusWriteLockError);
					expect((error as CorpusWriteLockError).code).toBe("INVALID_RESOURCE");
					return;
				}
				expect(canonicalCorpusResource(canonical)).toBe(canonical);
				const segments = canonical.split("/");
				expect(segments).not.toContain("");
				expect(segments).not.toContain(".");
				expect(segments).not.toContain("..");
				expect(canonical).not.toContain("\\");
			}),
		);
	});
});

describe("withCorpusWriteLock ownership properties", () => {
	/**
	 * A lock that counts what happened to it. The law under test belongs to the wrapper, not to SQLite:
	 * whatever the section does, ownership is taken at most once and given back exactly once.
	 */
	function countingLock(refuse: boolean): CorpusWriteLock & {acquires: number; releases: number; abandons: number} {
		const counters = {acquires: 0, releases: 0, abandons: 0};
		return {
			get acquires() {
				return counters.acquires;
			},
			get releases() {
				return counters.releases;
			},
			get abandons() {
				return counters.abandons;
			},
			acquire(resource: string): Promise<CorpusWriteLockHandle> {
				if (refuse) return Promise.reject(new CorpusWriteLockError("BUSY", "held elsewhere", resource));
				counters.acquires += 1;
				return Promise.resolve({
					resource,
					release: () => {
						counters.releases += 1;
						return Promise.resolve();
					},
					abandon: () => {
						counters.abandons += 1;
						return Promise.resolve();
					},
				});
			},
		};
	}

	it("gives ownership back exactly once, whatever the section does", async () => {
		await fastCheck.assert(
			fastCheck.asyncProperty(fastCheck.boolean(), fastCheck.boolean(), async (sectionThrows, lockRefuses) => {
				const lock = countingLock(lockRefuses);
				let sectionRan = false;
				await withCorpusWriteLock(
					lock,
					"docs/a.md",
					() => {
						sectionRan = true;
						return sectionThrows ? Promise.reject(new Error("the section failed")) : Promise.resolve("written");
					},
					noReleaseFailureExpected,
				).catch(() => undefined);

				if (lockRefuses) {
					// A refusal must never run the section, which is what stops an unserialized write.
					expect(sectionRan).toBe(false);
					expect(lock.acquires).toBe(0);
					expect(lock.releases + lock.abandons).toBe(0);
					return;
				}
				expect(sectionRan).toBe(true);
				expect(lock.acquires).toBe(1);
				expect(lock.releases + lock.abandons).toBe(1);
				expect(lock.releases).toBe(sectionThrows ? 0 : 1);
				expect(lock.abandons).toBe(sectionThrows ? 1 : 0);
			}),
		);
	});
});

describe("withCorpusWriteLock", () => {
	it("releases after a section that returned", async () => {
		const events: string[] = [];
		const value = await withCorpusWriteLock(
			recordingLock(events),
			"a//b.md",
			() => {
				events.push("section");
				return Promise.resolve(7);
			},
			noReleaseFailureExpected,
		);
		expect(value).toBe(7);
		expect(events).toEqual(["acquire:a/b.md", "section", "release"]);
	});

	it("keeps a successful section successful when the lock cannot be handed back, and reports it", async () => {
		// The write already landed. Rethrowing here would report successful work as a failure, and a
		// promotion's retry would then refuse as stale, stranding the staged copy.
		const releaseFailure = new Error("the release call died in transit");
		const lock: CorpusWriteLock = {
			acquire: (resource) =>
				Promise.resolve({
					resource,
					release: () => Promise.reject(releaseFailure),
					abandon: () => Promise.resolve(),
				}),
		};
		const reported: unknown[] = [];

		const value = await withCorpusWriteLock(lock, "a/b.md", () => Promise.resolve("written"), (error, resource) =>
			reported.push({error, resource}),
		);

		expect(value).toBe("written");
		expect(reported).toEqual([{error: releaseFailure, resource: "a/b.md"}]);
	});

	it("abandons after a section that threw, and lets the section's own error through", async () => {
		const events: string[] = [];
		const thrown = await withCorpusWriteLock(
			recordingLock(events),
			"a/b.md",
			() => {
				events.push("section");
				return Promise.reject(new Error("the section failed"));
			},
			noReleaseFailureExpected,
		).catch((error: unknown) => error);

		expect((thrown as Error).message).toBe("the section failed");
		expect(events).toEqual(["acquire:a/b.md", "section", "abandon"]);
	});
});
