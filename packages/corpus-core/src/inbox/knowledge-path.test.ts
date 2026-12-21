import {expect, it} from "vitest";
import {isKnowledgePath} from "./knowledge-path.ts";

it("recognizes only the reserved root segment across case and Windows spellings", () => {
	const paths: readonly (readonly [string, boolean])[] = [
		["_knowledge", true],
		["_Knowledge/x.md", true],
		["_KNOWLEDGE\\x.md", true],
		["_knowledge./x.md", true],
		["_knowledge /x.md", true],
		["_knowledgebase/x.md", false],
		["docs/_knowledge/x.md", false],
		["x/_knowledge", false],
	];
	for (const [path, reserved] of paths) {
		expect(isKnowledgePath(path), path).toBe(reserved);
	}
});
