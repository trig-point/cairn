import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

import { createBundleStalenessCheck} from "../src/bundle-staleness.ts";
import {createForwardWrite} from "../src/forward/forward-write.ts";

function prunedBundle() {
	const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "mcp-pruned-bundle-")));
	const loaded = join(root, "server-loaded.mjs");
	const replacement = join(root, "server-new.mjs");
	const entry = join(root, "server.mjs");
	fs.writeFileSync(loaded, "loaded bytes");
	fs.writeFileSync(replacement, "replacement bytes");
	fs.linkSync(loaded, entry);
	const check = createBundleStalenessCheck("real-build", loaded);
	assert.equal(check().kind, "current");
	fs.unlinkSync(entry);
	fs.linkSync(replacement, entry);
	fs.unlinkSync(loaded);
	return {root, loaded, entry, check};
}

void test("a pruned loaded bundle refuses local writes with stale-bundle", async () => {
	const {root, check} = prunedBundle();
	try {
		const forward = createForwardWrite({
			resolveRoute: () => Promise.resolve({route: "local", reason: "canonical fixture"}),
			exchange: () => {throw new Error("A local refusal must not reach the relay");},
			log: () => {throw new Error("A local refusal must not log a forward");},
		}, check);
		const result = await forward("aidb_write", {content: "refused bytes", operation_id: "pruned:loaded-bundle"});
		assert.equal(result.outcome, "failed");
		assert.ok(result.outcome === "failed");
		assert.equal(result.code, "stale-bundle");
		assert.equal(result.message, "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup.");
		assert.equal(result.reply?.code, "stale-bundle");
	} finally {
		fs.rmSync(root, {recursive: true, force: true});
	}
});
