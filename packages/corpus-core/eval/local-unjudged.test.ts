import {describe, expect, it} from "vitest";

import {BakeoffError} from "./bakeoff-errors.ts";
import {collectUnjudged} from "./bakeoff-unjudged.ts";
import type {EngineSession, Rankings} from "./engine-types.ts";
import type {EvalQuery} from "./inputs.ts";
import {resolveLocalConfiguration, type LocalConfiguration} from "./local-engine.ts";
import {rankLocalSources} from "./local-unjudged.ts";

const QUERIES: readonly EvalQuery[] = [
	{id: "q-001", query: "first query", split: "dev", tags: []},
	{id: "q-002", query: "second query", split: "test", tags: []},
];

const BGE = resolveLocalConfiguration("local-bge-small-en-v1.5-chunks-400-d384");
const GEMMA = resolveLocalConfiguration("local-embeddinggemma-300m-whole-d768");

interface FakeSessions {
	readonly open: (configuration: LocalConfiguration) => Promise<EngineSession>;
	readonly closed: string[];
	readonly asked: string[];
}

function fakeSessions(rank: (configuration: LocalConfiguration, query: string) => Rankings): FakeSessions {
	const closed: string[] = [];
	const asked: string[] = [];
	return {
		closed,
		asked,
		open: (configuration) =>
			Promise.resolve({
				documentCount: 3,
				embedding: null,
				rank: (query) => {
					asked.push(`${configuration.name} ${query}`);
					return Promise.resolve(rank(configuration, query));
				},
				close: () => {
					closed.push(configuration.name);
					return Promise.resolve();
				},
			}),
	};
}

describe("ranking the local configurations for the unjudged pool", () => {
	it("ranks every query once with each configuration, in order, and closes each session", async () => {
		const sessions = fakeSessions((configuration, query) => ({semantic: [`${configuration.adapter.name}/${query}.md`]}));
		const sources = await rankLocalSources([BGE, GEMMA], QUERIES, sessions.open, () => undefined);
		expect(sources.map((source) => source.name)).toEqual([BGE.name, GEMMA.name]);
		expect(sources[1].rankings.get("q-002")).toEqual(["local-embeddinggemma-300m/second query.md"]);
		expect(sessions.asked).toEqual([`${BGE.name} first query`, `${BGE.name} second query`, `${GEMMA.name} first query`, `${GEMMA.name} second query`]);
		expect(sessions.closed).toEqual([BGE.name, GEMMA.name]);
	});

	it("feeds the GPU rig's pooling, which keeps each unlabeled pair once with every configuration's rank", async () => {
		const sessions = fakeSessions((configuration) => ({semantic: configuration === BGE ? ["a.md", "b.md"] : ["b.md", "c.md"]}));
		const sources = await rankLocalSources([BGE, GEMMA], QUERIES.slice(0, 1), sessions.open, () => undefined);
		const pool = collectUnjudged({
			queries: QUERIES.slice(0, 1),
			sources,
			labels: [{queryId: "q-001", doc: "a.md", grade: 2}],
			corpusManifestDigest: "sha256:corpus",
			queriesDigest: "sha256:queries",
			reportFor: (name) => `${name}/manifest.json`,
			createdAt: "2026-10-08T00:00:00.000Z",
		});
		expect(pool?.pairs.map((pair) => [pair.doc, pair.ranks])).toEqual([
			["b.md", {[BGE.name]: 2, [GEMMA.name]: 1}],
			["c.md", {[GEMMA.name]: 2}],
		]);
	});

	it("refuses a session that returns no semantic ranking, naming the configuration and query, and still closes it", async () => {
		const sessions = fakeSessions((configuration) => (configuration === GEMMA ? {} : {semantic: ["a.md"]}));
		const failure = rankLocalSources([BGE, GEMMA], QUERIES, sessions.open, () => undefined);
		await expect(failure).rejects.toBeInstanceOf(BakeoffError);
		await expect(failure).rejects.toThrow(new RegExp(`${GEMMA.name} returned no semantic ranking for q-001`));
		expect(sessions.closed).toEqual([BGE.name, GEMMA.name]);
	});

});
