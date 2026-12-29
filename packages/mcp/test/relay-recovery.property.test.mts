import assert from "node:assert/strict";
import {test} from "node:test";

import type {CorpusRelayLocalRequest} from "@cairn/contract/fleet";
import fc from "fast-check";

import {exchangeCorpusRelay} from "../src/forward/relay-client.ts";
import {fakeRelay} from "./support.mts";

void test("relay calls preserve sent state and recover without replay across arbitrary outages", async () => {
	let drop = false;
	const relay = await fakeRelay(request => drop ? "close" : {relay: 1, operationId: request.operationId, sent: true, result: {outcome: "error", code: "not-canonical-machine", message: "The fixture refused this write."}});
	let listening = true;
	let operationNumber = 0;
	try {
		await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("healthy", "drop", "down"), {minLength: 1, maxLength: 12}), async states => {
			for (const state of [...states, "healthy"]) {
				if (state === "down" && listening) {
					await relay.stop();
					listening = false;
				} else if (state !== "down" && !listening) {
					await relay.start();
					listening = true;
				}
				drop = state === "drop";
				const operationId = `property:operation-${String(++operationNumber)}`;
				const request: CorpusRelayLocalRequest = {relay: 1, operationId, canonicalNodeId: "canonical", payload: {kind: "write", relativePath: "probe.md", content: "probe"}};
				const before = relay.requests.length;
				const result = await exchangeCorpusRelay({socketPath: relay.socketPath, nodeId: "member-node", canonicalNodeId: "canonical", replyTimeoutMilliseconds: 30_000}, request);
				assert.equal(relay.requests.length - before, state === "down" ? 0 : 1);
				if (state === "healthy") {
					assert.deepEqual(result, {ok: true, reply: {type: "error", code: "not-canonical-machine", message: "The fixture refused this write."}});
				} else {
					assert.equal(result.ok, false);
					if (result.ok) throw new Error("An unavailable relay cannot return a reply");
					assert.equal(result.sent, state === "drop");
					if (state === "down") assert.equal(result.code, "connector-relay-down");
				}
				if (state !== "down") assert.equal(relay.requests.at(-1)?.operationId, operationId);
			}
		}), {numRuns: 30});
	} finally {
		await relay.close();
	}
});
