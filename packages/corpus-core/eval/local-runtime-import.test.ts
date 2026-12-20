/*
 * onnxruntime-node 1.30 and fastembed's 1.21 in one process abort at exit (exit 134 or 139), so
 * registering the local engines must not load the runtime; only opening a local runtime may.
 */
import {describe, expect, it, vi} from "vitest";

const {runtimeImported} = vi.hoisted(() => ({runtimeImported: vi.fn()}));

vi.mock("onnxruntime-node", () => {
	runtimeImported();
	return {env: {versions: {node: "mocked"}}, InferenceSession: {create: () => Promise.reject(new Error("mocked"))}, Tensor: class {}};
});

describe("loading the engine registry", () => {
	it("does not import onnxruntime-node", async () => {
		const engines = await import("./engines.ts");
		expect(engines.engineNames()).toContain("local-bge-small-en-v1.5-chunks-400-d384");
		expect(runtimeImported).not.toHaveBeenCalled();
	});

});
