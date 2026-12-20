/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import type { CorpusDocumentMessage } from "@cairn/contract";
import { mapCorpusListingEntry } from "../src/features/corpus/adapters/store-mapping.ts";
import { CorpusAdapterRuntime, CorpusHostSelection } from "../src/features/corpus/adapters/store-runtime.ts";
import { CorpusStateStore } from "../src/features/corpus/state.ts";

void test("listing replies map to desktop document entries", () => {
	assert.deepEqual(
		mapCorpusListingEntry({
			relativePath: "guides/readme.md",
			title: "Readme",
			kind: "guide",
			modifiedAt: "2026-09-19T12:00:00.000Z",
		}),
		{
			path: "guides/readme.md",
			basename: "readme.md",
			h1: "Readme",
			suffix: "guide",
			jiraKeys: [],
			mtimeMs: Date.parse("2026-09-19T12:00:00.000Z"),
		},
	);
});

void test("keeps the orchestration report kind from a listing reply", () => {
	const doc = mapCorpusListingEntry({
		relativePath: "_global/trig-point/cairn/reports/2026-05-23-fleet-rollout-report.md",
		title: "Fleet rollout",
		kind: "orchestration-report",
		modifiedAt: "2026-05-23T12:00:00.000Z",
	});
	assert.equal(doc.suffix, "orchestration-report");
});

class FakeCorpusStore {
	readonly states = new Map<string, { kind: "document"; document: { content: string } }>();
	readonly listeners = new Set<() => void>();
	readonly invalidations = 0;
	readonly clears = 0;

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	getDocument(_nodeId: string, relativePath: string): { kind: "document"; document: { content: string } } | undefined {
		return this.states.get(relativePath);
	}

	complete(relativePath: string, content: string): void {
		this.states.set(relativePath, { kind: "document", document: { content } });
		for (const listener of this.listeners) listener();
	}
}

void test("reader requests first and background fill is capped, complete, and keyed like the desktop", () => {
	const corpusStore = new FakeCorpusStore();
	const requests: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (_nodeId, relativePath) => {
		requests.push(relativePath);
		return `request-${relativePath}`;
	});

	assert.equal(runtime.bodies.get("/focus.md"), undefined);
	runtime.enqueueListing([
		{ relativePath: "focus.md", title: "Focus", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "one.md", title: "One", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "two.md", title: "Two", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "three.md", title: "Three", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "four.md", title: "Four", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
	]);

	assert.deepEqual(requests, ["focus.md", "one.md"]);
	for (const relativePath of ["focus.md", "one.md", "two.md", "three.md", "four.md"]) {
		corpusStore.complete(relativePath, `body:${relativePath}`);
	}
	assert.deepEqual(requests, ["focus.md", "one.md", "two.md", "three.md", "four.md"]);
	assert.equal(runtime.bodies.get("/focus.md"), "body:focus.md");
	runtime.dispose();
});

void test("one consumer leaving does not dispose work the others still need", () => {
	const corpusStore = new FakeCorpusStore();
	const requests: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (_nodeId, relativePath) => {
		requests.push(relativePath);
		return `request-${relativePath}`;
	});
	runtime.acquire();
	runtime.acquire();
	runtime.enqueueListing([
		{ relativePath: "one.md", title: "One", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "two.md", title: "Two", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "three.md", title: "Three", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
	]);

	runtime.release();
	corpusStore.complete("one.md", "body:one");

	assert.equal(runtime.bodies.get("/one.md"), "body:one");
	assert.ok(requests.includes("three.md"), "the queue keeps draining for the surviving consumer");
});

void test("a queued path jumps the background fill when the reader asks for it", () => {
	const corpusStore = new FakeCorpusStore();
	const requests: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (_nodeId, relativePath) => {
		requests.push(relativePath);
		return `request-${relativePath}`;
	});
	runtime.enqueueListing([
		{ relativePath: "one.md", title: "One", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "two.md", title: "Two", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "three.md", title: "Three", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
		{ relativePath: "four.md", title: "Four", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" },
	]);

	assert.deepEqual(requests, ["one.md", "two.md"], "the first two fill the in-flight cap");
	runtime.ensureBody("four.md", true);
	corpusStore.complete("one.md", "body:one");

	assert.equal(requests[2], "four.md", "the clicked path is read before the rest of the fill");
});

void test("a host switch drops the cache rather than serving the other machine's body", () => {
	const corpusStore = new FakeCorpusStore();
	const requests: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	const readDocument = (_nodeId: string, relativePath: string): string => {
		requests.push(`${_nodeId}:${relativePath}`);
		return `request-${relativePath}`;
	};
	runtime.configure("node-a", readDocument);
	runtime.enqueueListing([{ relativePath: "one.md", title: "One", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" }]);
	corpusStore.complete("one.md", "body:from-node-a");
	assert.equal(runtime.bodies.get("/one.md"), "body:from-node-a");

	runtime.configure("node-b", readDocument);
	runtime.enqueueListing([{ relativePath: "one.md", title: "One", kind: "guide", modifiedAt: "2026-09-19T00:00:00.000Z" }]);

	assert.equal(runtime.bodies.get("/one.md"), undefined, "host A's body is not served for host B");
	assert.ok(requests.includes("node-b:one.md"), "host B's document is actually read");
});

void test("the adapter keeps an incomplete listing through disconnect and clears it on a host change", () => {
	const store = new CorpusStateStore();
	const selection = new CorpusHostSelection();
	store.configureListingRequests(
		() => null,
		(nodeId, prefix = "", depth = 0) => {
			store.beginPrefixListing("prefix-pending", nodeId, prefix, depth);
			return "prefix-pending";
		},
	);
	store.beginListing("list-root", "node-a");
	store.receive({
		type: "corpus.listing",
		requestId: "list-root",
		documents: [{
			relativePath: "root.md",
			title: "Root",
			kind: "guide",
			modifiedAt: "2026-09-19T00:00:00.000Z",
		}],
		truncated: true,
		source: "host-folder",
		readAt: "2026-09-19T00:00:00.000Z",
	});
	selection.update("node-a", store.clears);
	store.markConnectionLost("connection closed during corpus fan-out");
	const retainedHost = selection.update(undefined, store.clears);
	const retainedListing = retainedHost === undefined ? undefined : store.getListing(retainedHost);
	assert.equal(retainedHost, "node-a");
	assert.equal(retainedListing?.kind, "listing");
	if (retainedListing?.kind !== "listing") return;
	assert.deepEqual(retainedListing.entries.map((entry) => entry.relativePath), ["root.md"]);
	assert.match(retainedListing.note ?? "", /connection closed/u);
	assert.equal(store.getListing(selection.update("node-b", store.clears) ?? ""), undefined);
});




void test("a read still in flight at a discard is asked again, and its late reply is dropped", () => {
	const corpusStore = new CorpusStateStore();
	const readCalls: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (nodeId, relativePath) => {
		const requestId = `read-${String(readCalls.length)}`;
		readCalls.push(relativePath);
		corpusStore.beginDocument(requestId, nodeId, relativePath);
		return requestId;
	});
	runtime.ensureBody("one.md", true);
	corpusStore.clear();
	assert.equal(runtime.bodies.get("/one.md"), undefined);
	assert.deepEqual(readCalls, ["one.md", "one.md"]);
	assert.equal(corpusStore.receive({ type: "error", requestId: "read-0", code: "no-corpus", message: "no corpus" }), false);
	assert.deepEqual(corpusStore.getDocument("node-a", "one.md"), { kind: "pending", requestId: "read-1" });
});

void test("a revalidation keeps a loaded body on screen and reads it again, and a failed re-read keeps it", () => {
	const corpusStore = new CorpusStateStore();
	const readCalls: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (nodeId, relativePath) => {
		const requestId = `read-${String(readCalls.length)}`;
		readCalls.push(relativePath);
		corpusStore.beginDocument(requestId, nodeId, relativePath);
		return requestId;
	});
	runtime.ensureBody("one.md", true);
	corpusStore.receive({ type: "corpus.document", requestId: "read-0", relativePath: "one.md", content: "first" } as CorpusDocumentMessage);
	assert.equal(runtime.bodies.get("/one.md"), "first");
	corpusStore.invalidate("node-a");
	assert.equal(runtime.bodies.get("/one.md"), "first", "the kept body is still shown");
	assert.deepEqual(readCalls, ["one.md", "one.md"], "and it is read again");
	corpusStore.receive({ type: "error", requestId: "read-1", code: "corpus-unavailable", message: "unavailable" });
	assert.equal(runtime.bodies.get("/one.md"), "first");
	assert.equal(runtime.unreadable.has("/one.md"), false, "a kept body is never reported unreadable");
	assert.deepEqual(readCalls, ["one.md", "one.md"], "a failed re-read is not retried on every render");
	runtime.forgetBodies();
	assert.equal(runtime.bodies.get("/one.md"), undefined);
});

void test("a body whose read fails with nothing kept is reported unreadable, not loading", () => {
	const corpusStore = new CorpusStateStore();
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (nodeId, relativePath) => {
		corpusStore.beginDocument("read-0", nodeId, relativePath);
		return "read-0";
	});
	assert.equal(runtime.bodies.get("/one.md"), undefined);
	assert.equal(runtime.unreadable.has("/one.md"), false, "still loading");
	corpusStore.receive({ type: "error", requestId: "read-0", code: "corpus-unavailable", message: "unavailable" });
	assert.equal(runtime.unreadable.has("/one.md"), true);
});

function loadedRuntime(): { corpusStore: CorpusStateStore; runtime: CorpusAdapterRuntime; readCalls: string[] } {
	const corpusStore = new CorpusStateStore();
	const readCalls: string[] = [];
	const runtime = new CorpusAdapterRuntime(corpusStore);
	runtime.configure("node-a", (nodeId, relativePath) => {
		const requestId = `read-${String(readCalls.length)}`;
		readCalls.push(relativePath);
		corpusStore.beginDocument(requestId, nodeId, relativePath);
		return requestId;
	});
	runtime.ensureBody("one.md", true);
	corpusStore.receive({ type: "corpus.document", requestId: "read-0", relativePath: "one.md", content: "first" } as CorpusDocumentMessage);
	assert.equal(runtime.bodies.get("/one.md"), "first");
	return { corpusStore, runtime, readCalls };
}

void test("a re-read answered no-corpus drops the kept body and is not asked again", () => {
	const { corpusStore, runtime, readCalls } = loadedRuntime();
	corpusStore.invalidate("node-a");
	assert.equal(runtime.bodies.get("/one.md"), "first", "rendering the kept body asks for it again");
	assert.equal(corpusStore.receive({ type: "error", requestId: "read-1", code: "no-corpus", message: "no corpus" }), true);
	assert.equal(runtime.bodies.get("/one.md"), undefined);
	assert.equal(runtime.bodies.get("/one.md"), undefined);
	assert.deepEqual(readCalls, ["one.md", "one.md"]);
	assert.equal(corpusStore.getListing("node-a")?.kind, "no-corpus");
});

void test("a failed re-read marks the kept body unconfirmed until a read answers again", () => {
	const { corpusStore, runtime } = loadedRuntime();
	corpusStore.invalidate("node-a");
	runtime.bodies.get("/one.md");
	assert.equal(runtime.unconfirmed.has("/one.md"), false, "a pending re-read is not a failure");
	corpusStore.receive({ type: "error", requestId: "read-1", code: "corpus-unavailable", message: "unavailable" });
	assert.equal(runtime.bodies.get("/one.md"), "first");
	assert.equal(runtime.unconfirmed.has("/one.md"), true);
	corpusStore.invalidate("node-a");
	runtime.bodies.get("/one.md");
	corpusStore.receive({ type: "corpus.document", requestId: "read-2", relativePath: "one.md", content: "second" } as CorpusDocumentMessage);
	assert.equal(runtime.bodies.get("/one.md"), "second");
	assert.equal(runtime.unconfirmed.has("/one.md"), false);
});
