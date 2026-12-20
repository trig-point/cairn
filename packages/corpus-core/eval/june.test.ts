import {describe, expect, it} from "vitest";

import {convertJune} from "./june.ts";

const DOCUMENTS = new Map([
	["_global/coffee/2026-05-01-espresso-guide.md", "# Espresso dialing\n\nGrind finer when shots run fast.\n"],
	["_global/coffee/2026-05-02-kettle-notes.md", "# Kettle\n\nThe kettle holds 1.2 litres.\n"],
]);

const INPUTS = {
	directedTsv: "1\tespresso grind advice\n2\thow big is the water boiler\n",
	answerKeyJsonl: [
		'{"id": 1, "relevant": [{"path": "_global/coffee/2026-05-01-espresso-guide.md", "grade": 2}, {"path": "_global/coffee/2026-05-02-kettle-notes.md", "grade": 1}]}',
		'{"id": 2, "relevant": [{"path": "_global/coffee/gone.md", "grade": 1}]}',
	].join("\n"),
	deflatJsonl: '{"target": "_global/coffee/2026-05-02-kettle-notes.md", "query": "how much water fits in the boiler"}\n',
};

describe("the June conversion", () => {
	it("keeps every query, numbers directed and de-flattered ones apart, and puts all in dev", () => {
		const june = convertJune(INPUTS, DOCUMENTS);
		expect(june.queries.map((query) => [query.id, query.split])).toEqual([
			["june-d-01", "dev"],
			["june-d-02", "dev"],
			["june-f-01", "dev"],
		]);
		expect(june.provenance.map((row) => row.june_source)).toEqual(["queries.tsv:1", "queries.tsv:2", "deflat-queries.jsonl:1"]);
	});

	it("targets a directed query's grade-2 documents, or every relevant one when none is grade 2", () => {
		const june = convertJune(INPUTS, DOCUMENTS);
		expect(june.provenance.map((row) => row.targets)).toEqual([
			["_global/coffee/2026-05-01-espresso-guide.md"],
			["_global/coffee/gone.md"],
			["_global/coffee/2026-05-02-kettle-notes.md"],
		]);
	});

});
