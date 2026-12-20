import assert from "node:assert/strict";
import {test} from "node:test";

import {frameText} from "../src/forward/publication-client.ts";

void test("frameText decodes a Buffer, an ArrayBuffer and a fragmented Buffer list", () => {
	const text = "{\"type\":\"corpus.written\"}";
	const bytes = Buffer.from(text, "utf8");
	assert.equal(frameText(bytes), text);
	assert.equal(frameText(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), text);
	assert.equal(frameText([bytes.subarray(0, 7), bytes.subarray(7)]), text);
});
