/*
 * Converts the June spike's 105 queries into the v1 set (design D1: dev only). The answer key names
 * each directed query's target documents for the mechanical easy or hard rule; it is never copied
 * as labels, because task 1.4 pools and grades afresh.
 */
import {z} from "zod";

import {EvalError} from "./errors.ts";
import type {EvalQuery} from "./inputs.ts";
import {difficultySignals, mechanicalDifficulty, type JuneProvenance} from "./query-check.ts";

const answerKeySchema = z.strictObject({
	id: z.number().int().positive(),
	relevant: z.array(z.strictObject({path: z.string(), grade: z.number().int().min(0).max(2)})).min(1),
});
const deflatSchema = z.strictObject({target: z.string(), query: z.string().min(1)});

export interface JuneInputs {
	readonly directedTsv: string;
	readonly answerKeyJsonl: string;
	readonly deflatJsonl: string;
}

export interface JuneSet {
	readonly queries: EvalQuery[];
	readonly provenance: JuneProvenance[];
}

function nonEmptyLines(text: string): string[] {
	return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function parseJson<Schema extends z.ZodType>(schema: Schema, line: string, where: string): z.infer<Schema> {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch (error) {
		throw new EvalError("MALFORMED_LINE", `${where} is not JSON: ${(error as Error).message}`);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new EvalError("INVALID_QUERY", `${where}: ${parsed.error.message}`);
	return parsed.data;
}

/** A directed query's targets: its grade-2 documents, or every relevant one when none is grade 2. */
function directedTargets(relevant: readonly {path: string; grade: number}[]): string[] {
	const answers = relevant.filter((entry) => entry.grade === 2).map((entry) => entry.path);
	return answers.length > 0 ? answers : relevant.map((entry) => entry.path);
}

function tagsFor(text: string, targets: readonly string[], documents: ReadonlyMap<string, string>): string[] {
	const tags = [mechanicalDifficulty(difficultySignals(text, targets, documents)), "june"];
	if (targets.some((path) => !documents.has(path))) tags.push("missing-target");
	return tags;
}

export function convertJune(inputs: JuneInputs, documents: ReadonlyMap<string, string>): JuneSet {
	const targetsById = new Map<number, string[]>();
	nonEmptyLines(inputs.answerKeyJsonl).forEach((line, index) => {
		const row = parseJson(answerKeySchema, line, `answer-key.jsonl:${index + 1}`);
		if (targetsById.has(row.id)) throw new EvalError("INVALID_QUERY", `answer-key.jsonl:${index + 1} repeats id ${row.id}`);
		targetsById.set(row.id, directedTargets(row.relevant));
	});
	const queries: EvalQuery[] = [];
	const provenance: JuneProvenance[] = [];
	nonEmptyLines(inputs.directedTsv).forEach((line, index) => {
		const [idText, text] = line.split("\t");
		const targets = targetsById.get(Number(idText));
		if (text === undefined || text.trim().length === 0 || targets === undefined) {
			throw new EvalError("INVALID_QUERY", `queries.tsv:${index + 1} has no text or no answer-key row`);
		}
		const id = `june-d-${String(queries.length + 1).padStart(2, "0")}`;
		queries.push({id, query: text.trim(), split: "dev", tags: tagsFor(text, targets, documents)});
		provenance.push({id, set: "june", june_source: `queries.tsv:${index + 1}`, targets});
	});
	nonEmptyLines(inputs.deflatJsonl).forEach((line, index) => {
		const row = parseJson(deflatSchema, line, `deflat-queries.jsonl:${index + 1}`);
		const id = `june-f-${String(index + 1).padStart(2, "0")}`;
		queries.push({id, query: row.query.trim(), split: "dev", tags: tagsFor(row.query, [row.target], documents)});
		provenance.push({id, set: "june", june_source: `deflat-queries.jsonl:${index + 1}`, targets: [row.target]});
	});
	return {queries, provenance};
}
