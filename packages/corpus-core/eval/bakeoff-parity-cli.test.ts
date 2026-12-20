import {execFile} from "node:child_process";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {PARITY_PAIRS} from "./rerank-pool.ts";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
// node --import tsx, not .bin/tsx: on Windows .bin holds only tsx.CMD and tsx.ps1.

function scoreFile(nullAt: number | null): string {
	return Array.from({length: PARITY_PAIRS}, (_, index) => JSON.stringify({queryId: `q${index}`, chunk: `doc${index}.md#1`, score: index === nullAt ? null : 0.5})).join("\n");
}

describe("bakeoff rerank-parity", () => {
	let scratch = "";
	beforeEach(async () => {
		scratch = await mkdtemp(join(tmpdir(), "cairn-parity-cli-"));
	});
	afterEach(async () => {
		await rm(scratch, {recursive: true, force: true});
	});

	async function parity(vllm: string, reference: string): Promise<{code: number; output: string}> {
		await writeFile(join(scratch, "vllm.jsonl"), vllm);
		await writeFile(join(scratch, "reference.jsonl"), reference);
		try {
			const {stdout, stderr} = await execFileAsync(process.execPath, ["--import", "tsx", "eval/bakeoff.ts", "rerank-parity", "--vllm", join(scratch, "vllm.jsonl"), "--reference", join(scratch, "reference.jsonl")], {cwd: PACKAGE_DIR, windowsHide: true });
			return {code: 0, output: `${stdout}${stderr}`};
		} catch (error) {
			const failed = error as {code?: number; stdout?: string; stderr?: string};
			return {code: failed.code ?? -1, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`};
		}
	}

	it("passes two files that agree on every pair", async () => {
		const result = await parity(scoreFile(null), scoreFile(null));
		expect(result.code).toBe(0);
		expect(result.output).toMatch(/"passed": true/);
	});

	it("refuses a null score, which JSON writes for NaN, even when both files hold it for the same pair", async () => {
		const result = await parity(scoreFile(7), scoreFile(7));
		expect(result.code).not.toBe(0);
		expect(result.output).toMatch(/RERANKER_RESPONSE_INVALID: .*vllm\.jsonl:8 is not a \{queryId, chunk, score\} row/);
	});
});
