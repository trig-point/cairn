import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BUILT_IN_LAUNCH_MODELS } from "@cairn/contract";
import { repairModels, type ReviewCompany } from "@cairn/contract/review-panel";
import { repairClosing, storedRepairFindings, type PanelRunRead, type RepairAnswer, type RepairFinding, type RepairReady, type RepairReceipt,
  type RepairRecord, type RepairStart } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { countHead, roundPayloads, runRepositories } from "./panel-runs.ts";
import { queryLastRounds } from "./report-rounds.ts";
import { GOOGLE_REPAIR_AUTHOR_MODELS, modelName, type ReviewCount } from "./review-count.ts";
import { changeOneReviewRow } from "./write-round.ts";

const table = "review_repair_receipt";
const definition = `CREATE TABLE ${table} (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  body_json TEXT NOT NULL,
  PRIMARY KEY (repository, pr, head)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Repair receipt table is incompatible");

export type RepairWriteResult = { readonly ok: true; readonly status: "recorded" | "already_recorded"; readonly result: "pass" | "fail"; readonly receipt: RepairReceipt }
  | { readonly ok: false; readonly code: "REPAIR_REFUSED"; readonly problems: string[] };

const COMPANY_NAMES: readonly (readonly [RegExp, ReviewCompany])[] = [
  [/^(?:gpt|codex)-/u, "openai"], [/^claude-/u, "anthropic"], [/^gemini-/u, "google"], [/^glm-/u, "zhipu"], [/^deepseek-/u, "deepseek"],
  [/^kimi-/u, "moonshot"], [/^minimax-/u, "minimax"], [/^ember-/u, "ember"], [/^qwen/u, "alibaba"], [/^muse-/u, "meta"], [/^grok-/u, "xai"], [/^mimo-/u, "xiaomi"],
];
/** Also without the key a gateway puts before the name and the speed after it. */
const plainName = (model: string) => modelName(model.trim().replace(/^.*\//u, "").replace(/-(?:fast|priority|flex)$/iu, ""));
const companyOf = (name: string) => COMPANY_NAMES.find(([pattern]) => pattern.test(name))?.[1];
const knownNames = [...new Set([...repairModels.map(({ model }) => model), ...Object.values(BUILT_IN_LAUNCH_MODELS).flat(), ...GOOGLE_REPAIR_AUTHOR_MODELS])].sort();

/** Which models wrote the repair, or why a name cannot be used. */
function readAuthors(authors: readonly string[]) {
  const names = authors.filter((author) => author !== "person").map(plainName);
  const known = new Set(knownNames.map(plainName));
  const unclear = authors.find((author) => {
    if (author === "person") return false;
    const name = plainName(author);
    return companyOf(name) === undefined || (!known.has(name) && !/\d/u.test(name));
  });
  if (unclear !== undefined) return { cause: `"${unclear}" is no full model name. Known names: ${knownNames.join(", ")}` };
  // A name nobody knows here could be any model of its company.
  const barred = new Set(names.filter((name) => !known.has(name)).map(companyOf));
  const own = new Set(names.map(companyOf));
  const wrote = (model: string) => names.includes(plainName(model)) || barred.has(companyOf(plainName(model)));
  return { wrote, sharesCompany: (model: string) => own.has(companyOf(plainName(model))) };
}

const wordOf = ({ result, missing }: Pick<ReviewCount, "result" | "missing">) => `${result}${missing.length > 0 ? `: ${missing.join("; ")}` : ""}`;

/** What a head's own stored runs say. Only a head without any goes on to the review before it. */
function ownReview(database: DatabaseSync, { repository, commit, targetBranch }: { repository: string; commit: string; targetBranch?: string | undefined },
  required: readonly ReviewCompany[]): Extract<RepairAnswer, { result: "not-needed" | "not-checked" }> | undefined {
  const { count, stored } = countHead(database, { repository, head: commit, targetBranch }, required);
  if (count.result === "passed") return { result: "not-needed" };
  return stored ? { result: "not-checked", cause: `this commit's own review is ${wordOf(count)}` } : undefined;
}

type Basis = Omit<RepairReady, "result" | "models"> & { readonly repository: string };

/** The newest recorded review of the pull request and its findings, or why no repair of it can be checked. */
function readBasis(database: DatabaseSync, repository: string, pr: number, required: readonly ReviewCompany[]): Basis | { readonly cause: string } {
  const round = queryLastRounds(database, [{ repository, number: pr }])[0]?.round;
  if (!round) return { cause: "no recorded review of this pull request" };
  const { count } = countHead(database, { repository, head: round.commit }, required);
  const { mergeBase, targetBranch } = count;
  if (count.result !== "passed" || mergeBase === undefined || targetBranch === undefined) return { cause: `the review of ${round.commit} is ${wordOf(count)}` };
  const findings = roundPayloads(database, repository, round.commit).flatMap((payload) => storedRepairFindings.parse(payload.findings))
    .map(({ id, summary, severity, locations, assessment, critical, touches = [] }): RepairFinding => ({ id: id.trim(), severity, places: locations, summary,
      state: assessment === "false_positive" || assessment === "hallucination" ? "closed"
        : severity === "low" && critical !== true && touches.length === 0 ? "optional" : "open" }));
  if (new Set(findings.map(({ id }) => id)).size !== findings.length) return { cause: `two findings of the review of ${round.commit} have the same ID` };
  const review = { reviewed: round.commit, mergeBase, targetBranch, findings };
  return { repository: runRepositories(database, repository)[0]!, ...review, reviewDigest: createHash("sha256").update(JSON.stringify(review)).digest("hex") };
}

function receiptsOf(database: DatabaseSync, repository: string, head: string): RepairReceipt[] {
  if (!tableExists(database)) return [];
  const rows = database.prepare(`SELECT body_json FROM main.${table} WHERE repository IN (SELECT value FROM json_each(?)) AND head = ? ORDER BY pr`)
    .all(JSON.stringify(runRepositories(database, repository)), head) as { body_json: string }[];
  return rows.map(({ body_json }) => JSON.parse(body_json) as RepairReceipt);
}

/** What stands for one head: a review of its own, or a receipt whose review is still the same; undefined when there is neither. */
function answerFor(database: DatabaseSync, asked: { repository: string; commit: string; targetBranch?: string | undefined },
  required: readonly ReviewCompany[], pr?: number): RepairAnswer | undefined {
  const own = ownReview(database, asked, required);
  if (own !== undefined) return own;
  const receipts = receiptsOf(database, asked.repository, asked.commit).filter((receipt) => (pr === undefined || receipt.pr === pr)
    && (asked.targetBranch === undefined || receipt.targetBranch === asked.targetBranch));
  // Two pull requests can share a head; a fail of either stands.
  const receipt = receipts.find(({ result }) => result === "fail") ?? receipts[0];
  if (receipt === undefined) return undefined;
  const basis = readBasis(database, asked.repository, receipt.pr, required);
  if ("cause" in basis) return { result: "not-checked", cause: basis.cause, receipt };
  return basis.reviewDigest === receipt.reviewDigest ? { result: receipt.result, receipt }
    : { result: "not-checked", cause: "the review or its findings changed after the check; push a new commit or review this one", receipt };
}

/** The answer of one commit's read. A store that cannot be read is never an answer about the repair. */
export function readRepair(database: DatabaseSync, asked: Extract<PanelRunRead, { commit: string }>, required: readonly ReviewCompany[] = []): RepairAnswer {
  try { return answerFor(database, asked, required) ?? { result: "not-checked", cause: "no check of this commit is stored" }; }
  catch (error) { return { result: "not-read", cause: error instanceof Error ? error.message : String(error) }; }
}

/** Everything a computer needs to check a repair, with the models that may do it, another company first. */
export function startRepair(database: DatabaseSync, asked: RepairStart, required: readonly ReviewCompany[] = []): RepairAnswer | RepairReady {
  const authors = readAuthors(asked.authors);
  if ("cause" in authors) return { result: "not-checked", cause: authors.cause };
  const standing = answerFor(database, { repository: asked.repository, commit: asked.head }, required, asked.pr);
  if (standing !== undefined) return standing;
  const basis = readBasis(database, asked.repository, asked.pr, required);
  if ("cause" in basis) return { result: "not-checked", cause: basis.cause };
  const unknown = asked.moved.find(({ finding }) => !basis.findings.some(({ id }) => id === finding));
  if (unknown !== undefined) return { result: "not-checked", cause: `the review has no finding ${unknown.finding}` };
  const models = repairModels.map(({ model }) => model).filter((model) => asked.startable.includes(model) && !authors.wrote(model))
    .sort((left, right) => Number(authors.sharesCompany(left)) - Number(authors.sharesCompany(right)));
  if (models.length === 0) return { result: "not-checked", cause: "this computer can start no model that isn't an author" };
  const { reviewed, mergeBase, targetBranch, findings, reviewDigest } = basis;
  return { result: "ready", reviewed, mergeBase, targetBranch, findings, reviewDigest, models };
}

/** Stores the one receipt of a head. The answer is judged here again, and of two checks that end together the fail stays. */
export function recordRepairWithin(database: DatabaseSync, machine: string, check: RepairRecord, receivedAt: string,
  required: readonly ReviewCompany[] = []): RepairWriteResult {
  const refused = (problem: string): RepairWriteResult => ({ ok: false, code: "REPAIR_REFUSED", problems: [problem] });
  const authors = readAuthors(check.authors);
  if ("cause" in authors) return refused(authors.cause);
  if (!repairModels.some(({ model }) => model === check.askedModel)) return refused(`${check.askedModel} is no model that reads repairs`);
  if ([check.askedModel, check.observedModel ?? check.askedModel].some(authors.wrote)) return refused("the model that answered is an author");
  const closing = repairClosing(check.text);
  if (closing === undefined) return refused("the answer has no closing line");
  const own = ownReview(database, { repository: check.repository, commit: check.head }, required);
  if (own?.result === "not-checked") return refused(own.cause);
  const basis = readBasis(database, check.repository, check.pr, required);
  if ("cause" in basis) return refused(basis.cause);
  const stored = receiptsOf(database, check.repository, check.head).find(({ pr }) => pr === check.pr);
  if ([check, stored ?? check].some(({ reviewDigest }) => reviewDigest !== basis.reviewDigest)) return refused("the review or its findings changed after the check");
  if (stored !== undefined && (stored.result === "fail" || closing.result === "pass")) return { ok: true, status: "already_recorded", result: stored.result, receipt: stored };
  if ("finding" in closing && (check.moved.some(({ finding }) => finding === closing.finding)
    || !basis.findings.some(({ id, state }) => id === closing.finding && state === "open"))) return refused(`${closing.finding} is no open finding that must be fixed`);
  const receipt: RepairReceipt = { ...check, reviewed: basis.reviewed, repository: stored?.repository ?? basis.repository, targetBranch: basis.targetBranch, result: closing.result, machine, receivedAt };
  if (!tableExists(database)) database.exec(definition);
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${table} VALUES (?, ?, ?, ?)`), receipt.repository, receipt.pr, receipt.head, JSON.stringify(receipt));
  return { ok: true, status: "recorded", result: closing.result, receipt };
}
