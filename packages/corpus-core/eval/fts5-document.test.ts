import {rm} from "node:fs/promises";
import {afterEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "../src/corpus.ts";
import {DEFAULT_KEYWORD_SETTINGS, type KeywordHit} from "../src/search-keyword.ts";

import {openFts5Index, type Fts5BuildStats, type Fts5Granularity} from "./fts5-engine.ts";
import {scratchCorpus} from "./test-support.ts";

const FILLER = Object.fromEntries([...Array(10).keys()].map((index) => [`filler/note-${index}.md`, `# Filler ${index}\n\nGardening and weather, entry ${index}.\n`]));

// The two words sit in different sections of split.md and together in no section anywhere.
const SPLIT_ACROSS_SECTIONS = {
	...FILLER,
	"birds/split.md": "# Sightings\n\n## Morning\n\nA kestrel over the field.\n\n## Evening\n\nAn osprey over the lake.\n",
	"birds/repeated.md": "# Hawks\n\n## Notes\n\nkestrel kestrel kestrel kestrel, then the field again.\n",
};

const CONTROLS = {
	...FILLER,
	"notes/durability.md": "# Durability\n\nThe publisher calls fsync after each write.\n",
	"tickets/short.md": "# Short\n\nTracked in CAI-221 last week.\n",
	"tickets/long.md": "# Long\n\nTracked in CAI-2210 last week.\n",
	"notes/publisher.md": "# Publisher\n\nThe publisher keeps writes durable by renaming over the target.\n",
	"tickets/wiring.md": "# Wiring\n\nThe red test for CAI-2071 lives here.\n",
};

const roots: string[] = [];

afterEach(async () => {
	clearCorpusCache();
	await Promise.all(roots.splice(0).map((root) => rm(root, {recursive: true, force: true})));
});

async function withIndex<Result>(
	docs: Readonly<Record<string, string>>,
	granularity: Fts5Granularity,
	read: (search: (query: string) => KeywordHit[]) => Result,
): Promise<{stats: Fts5BuildStats; result: Result}> {
	const root = await scratchCorpus(docs);
	roots.push(root);
	const {index, close} = await openFts5Index(root, granularity);
	try {
		return {stats: index.stats, result: read((query) => index.reader.keywordSearch(index.generationId, query, DEFAULT_KEYWORD_SETTINGS))};
	} finally {
		close();
	}
}

describe("the whole-document FTS5 variant", () => {
	it("indexes one row per document and ranks by the whole document, where best chunk ranks by one section", async () => {
		const query = (search: (text: string) => KeywordHit[]) => search("kestrel osprey").map((hit) => hit.path).filter((path) => path.startsWith("birds/"));
		const whole = await withIndex(SPLIT_ACROSS_SECTIONS, "whole-document", query);
		expect(whole.stats).toMatchObject({documents: 12, textRows: 12, exactRows: 12});
		expect(whole.result).toEqual(["birds/split.md", "birds/repeated.md"]);
		const chunked = await withIndex(SPLIT_ACROSS_SECTIONS, "best-chunk", query);
		expect(chunked.stats.textRows).toBeGreaterThan(12);
		expect(chunked.result).toEqual(["birds/repeated.md", "birds/split.md"]);
	});

	it("holds the four D6 controls", async () => {
		const {result} = await withIndex(CONTROLS, "whole-document", (search) => ({
			stemming: search("fsyncs").map((hit) => hit.path),
			literal: search("CAI-221").filter((hit) => hit.exactRank !== null).map((hit) => hit.path),
			question: search("how does the publisher make writes durable").map((hit) => hit.path),
			punctuation: search("CAI-2071?").filter((hit) => hit.exactRank !== null).map((hit) => hit.path),
		}));
		expect(result.stemming).toEqual(["notes/durability.md"]);
		expect(result.literal).toEqual(["tickets/short.md"]);
		expect(result.question).toContain("notes/publisher.md");
		expect(result.punctuation).toEqual(["tickets/wiring.md"]);
	});
});
