import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BUILT_IN_LAUNCH_MODELS } from "@cairn/contract";
import { repairModels, type ReviewCompany } from "@cairn/contract/review-panel";
import { isOpenAndSerious, repairClosing, storedRepairFindings, type PanelRunRead, type RepairAnswer, type RepairFinding, type RepairFindingRef,
  type RepairMoveGround, type RepairReady, type RepairReceipt, type RepairRecord, type RepairStart } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { commitRunPullRequests, countHead, runRepositories, runTargetBranches } from "./panel-runs.ts";
import { readCommitRounds, readPullRequestRounds, type PullRequestRound } from "./report-rounds.ts";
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
const normalizeText = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ");
const sameLocations = (left: readonly string[], right: readonly string[]) => {
  const sorted = (items: readonly string[]) => [...new Set(items.map(normalizeText).filter(Boolean))].sort();
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
};

type ParsedFinding = ReturnType<typeof storedRepairFindings.parse>[number];
type BasisFinding = RepairFinding & Readonly<{
  critical: boolean | undefined;
  touches: readonly string[] | undefined;
  assessment: ParsedFinding["assessment"];
}>;
type NormalizedMove = Readonly<{ name: string; commit: string; round: string; id: string; ticket: string; ground?: RepairMoveGround }>;
type ResolvedMoves = Readonly<{ normalized: readonly NormalizedMove[]; closedByMove: ReadonlySet<string> }>;
type Basis = Readonly<{
  kind: "ready";
  repository: string;
  reviewed: string;
  mergeBase: string;
  targetBranch: string;
  findings: readonly BasisFinding[];
  publicFindings: readonly RepairFinding[];
  moved: ResolvedMoves;
  reviewDigest: string;
}> | Readonly<{ kind: "not-needed" }> | Readonly<{ kind: "not-checked"; cause: string }>;

function roundForTargetBranch(round: PullRequestRound, targetBranch: string, branches: ReturnType<typeof runTargetBranches>): boolean {
  const rawRuns = round.payload.runs;
  const runs = Array.isArray(rawRuns) ? rawRuns as readonly { machine: string; runId: string }[] : [];
  if (runs.length > 0) return runs.some(({ machine, runId }) => branches.byRun.get(JSON.stringify([machine, runId])) === targetBranch);
  const commitBranches = branches.byCommit.get(round.commit);
  return commitBranches === undefined || commitBranches.has(targetBranch);
}

function sameFinding(left: ParsedFinding, right: ParsedFinding): boolean {
  if (normalizeText(left.summary) !== normalizeText(right.summary)) return false;
  return left.id.trim() === right.id.trim() || sameLocations(left.locations, right.locations);
}

function answeredByLater(finding: ParsedFinding, laterRounds: readonly (readonly ParsedFinding[])[]): ParsedFinding | undefined {
  for (const laterFindings of laterRounds) {
    const match = laterFindings.find((candidate) =>
      (candidate.assessment === "false_positive" || candidate.assessment === "hallucination") && sameFinding(finding, candidate));
    if (match !== undefined) return match;
  }
  return undefined;
}

function entryForFinding(commit: string, roundKey: string, finding: ParsedFinding, isBasis: boolean,
  later: readonly (readonly ParsedFinding[])[]): Omit<BasisFinding, "name"> | undefined {
  const answered = answeredByLater(finding, later);
  const closed = answered !== undefined || finding.assessment === "false_positive" || finding.assessment === "hallucination";
  const serious = !closed && isOpenAndSerious(finding);
  if (!isBasis) {
    if (!serious) return undefined;
    return { commit, round: roundKey, id: finding.id.trim(), severity: finding.severity, places: finding.locations,
      summary: finding.summary, state: "open", serious: true, critical: finding.critical, touches: finding.touches, assessment: finding.assessment };
  }
  if (answered !== undefined) return undefined;
  const state = closed ? "closed" : !serious && finding.severity === "low" ? "optional" : "open";
  const reason = closed ? finding.reason?.trim() || undefined : undefined;
  return { commit, round: roundKey, id: finding.id.trim(), severity: finding.severity, places: finding.locations,
    summary: finding.summary, state, serious, ...(reason !== undefined && { reason }),
    critical: finding.critical, touches: finding.touches, assessment: finding.assessment };
}

function commitFindings(commit: string, rounds: readonly PullRequestRound[], isBasis: boolean): Omit<BasisFinding, "name">[] {
  const parsedRounds = rounds.map((round) => storedRepairFindings.parse(round.payload.findings ?? []));
  const entries: Omit<BasisFinding, "name">[] = [];
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex += 1) {
    const roundKey = rounds[roundIndex]!.key;
    const later = parsedRounds.slice(roundIndex + 1);
    for (const finding of parsedRounds[roundIndex]!) {
      const entry = entryForFinding(commit, roundKey, finding, isBasis, later);
      if (entry !== undefined) entries.push(entry);
    }
  }
  return entries;
}

function collectFindings(rounds: readonly PullRequestRound[], basisCommit: string): BasisFinding[] {
  const byCommit = new Map<string, PullRequestRound[]>();
  for (const round of rounds) {
    const group = byCommit.get(round.commit) ?? [];
    group.push(round);
    byCommit.set(round.commit, group);
  }
  const items: Omit<BasisFinding, "name">[] = [];
  for (const [commit, group] of byCommit) items.push(...commitFindings(commit, group, commit === basisCommit));
  return items.map((item, index) => ({ ...item, name: `F${String(index + 1)}` }));
}

function resolveMoveTarget(finding: string, findings: readonly BasisFinding[]): BasisFinding | { readonly cause: string } {
  const byName = findings.find((entry) => entry.name === finding);
  if (byName !== undefined) return byName;
  const byId = findings.filter((entry) => entry.id === finding);
  if (byId.length === 1) return byId[0]!;
  if (byId.length > 1) {
    return { cause: `finding ID ${finding} matches more than one finding (${byId.map(({ name }) => name).join(", ")}); use its short name` };
  }
  return { cause: `the review has no finding ${finding}` };
}

function moveProblem(target: BasisFinding, ground: RepairMoveGround | undefined, seen: ReadonlySet<string>): string | undefined {
  if (seen.has(target.name)) return `finding ${target.name} is listed in --moved more than once`;
  if (target.state !== "closed" && target.critical === true) return `critical finding ${target.name} (${target.id}) cannot be moved to a ticket`;
  if (target.serious && ground === undefined) return `serious finding ${target.name} (${target.id}) needs a ground with --moved: old, not-live or low`;
  return undefined;
}

function resolveMoved(moved: RepairStart["moved"], findings: readonly BasisFinding[]): ResolvedMoves | { readonly cause: string } {
  const seen = new Set<string>();
  const normalized: NormalizedMove[] = [];
  const closedByMove = new Set<string>();
  for (const entry of moved) {
    const target = resolveMoveTarget(entry.finding, findings);
    if ("cause" in target) return target;
    const problem = moveProblem(target, entry.ground, seen);
    if (problem !== undefined) return { cause: problem };
    seen.add(target.name);
    const ground = target.serious ? entry.ground : undefined;
    if (!target.serious) closedByMove.add(target.name);
    normalized.push({ name: target.name, commit: target.commit, round: target.round, id: target.id,
      ticket: entry.ticket, ...(ground !== undefined && { ground }) });
  }
  const order = new Map(findings.map(({ name }, index) => [name, index]));
  normalized.sort((left, right) => (order.get(left.name) ?? 0) - (order.get(right.name) ?? 0));
  return { normalized, closedByMove };
}

const toPublicFinding = ({ name, commit, round, id, severity, places, summary, state, serious, reason }: BasisFinding): RepairFinding =>
  ({ name, commit, round, id, severity, places, summary, state, serious, ...(reason !== undefined && { reason }) });

const digestFinding = ({ name, commit, round, id, severity, places, summary, state, serious, critical, touches, assessment, reason }: BasisFinding) =>
  ({ name, commit, round, id, severity, places, summary, state, serious, critical: critical ?? null, touches: touches ?? null,
    assessment: assessment ?? null, reason: reason ?? null });

type BasisQuestion = Readonly<{ repository: string; pr: number; head: string; targetBranch: string; moved: RepairStart["moved"] }>;

type SelectedBasis = Readonly<{ kind: "selected"; reviewed: string; mergeBase: string; findings: BasisFinding[] }>
  | Readonly<{ kind: "not-needed" }> | Readonly<{ kind: "not-checked"; cause: string }>;

function selectBasis(database: DatabaseSync, asked: BasisQuestion, headCount: ReturnType<typeof countHead>["count"],
  allRounds: readonly PullRequestRound[], branchRounds: readonly PullRequestRound[], required: readonly ReviewCompany[]): SelectedBasis {
  const { repository, head, targetBranch } = asked;
  if (headCount.targetBranch === targetBranch && headCount.result === "passed" && headCount.mergeBase !== undefined) {
    const findings = collectFindings(branchRounds, head);
    return findings.some(({ serious }) => serious)
      ? { kind: "selected", reviewed: head, mergeBase: headCount.mergeBase, findings }
      : { kind: "not-needed" };
  }
  const latest = branchRounds.at(-1);
  if (latest === undefined) {
    return { kind: "not-checked", cause: allRounds.length === 0 ? "no recorded review of this pull request" : `no recorded review of this pull request for ${targetBranch}` };
  }
  const basisCount = countHead(database, { repository, head: latest.commit, targetBranch }, required).count;
  if (basisCount.result !== "passed" || basisCount.mergeBase === undefined || basisCount.targetBranch !== targetBranch) {
    return { kind: "not-checked", cause: `the review of ${latest.commit} is ${wordOf(basisCount)}` };
  }
  const seen = new Set(branchRounds.map(({ key }) => key));
  const extraBasis = readCommitRounds(database, repository, latest.commit).filter((round) => !seen.has(round.key));
  const basisBranches = extraBasis.length === 0 ? undefined : runTargetBranches(database, repository, [latest.commit]);
  const combined = basisBranches === undefined ? branchRounds
    : [...branchRounds, ...extraBasis.filter((round) => roundForTargetBranch(round, targetBranch, basisBranches))]
      .sort((left, right) => left.at - right.at || left.recordedAt.localeCompare(right.recordedAt) || left.key.localeCompare(right.key));
  return { kind: "selected", reviewed: latest.commit, mergeBase: basisCount.mergeBase, findings: collectFindings(combined, latest.commit) };
}

function readBasis(database: DatabaseSync, asked: BasisQuestion, required: readonly ReviewCompany[]): Basis {
  const { repository, pr, head, targetBranch, moved } = asked;
  const headCount = countHead(database, { repository, head, targetBranch }, required).count;
  const headHasRun = headCount.targetBranch === targetBranch;
  if (headHasRun && headCount.result !== "passed") {
    return { kind: "not-checked", cause: `this commit's own review is ${wordOf(headCount)}` };
  }
  const allRounds = readPullRequestRounds(database, repository, pr, headHasRun ? head : undefined);
  const branches = runTargetBranches(database, repository, [...new Set(allRounds.map(({ commit }) => commit))]);
  const branchRounds = allRounds.filter((round) => roundForTargetBranch(round, targetBranch, branches));
  const selected = selectBasis(database, asked, headCount, allRounds, branchRounds, required);
  if (selected.kind !== "selected") return selected;
  const resolved = resolveMoved(moved, selected.findings);
  if ("cause" in resolved) return { kind: "not-checked", cause: resolved.cause };
  const digestPayload = { reviewed: selected.reviewed, mergeBase: selected.mergeBase, targetBranch, ownReview: selected.reviewed === head,
    findings: selected.findings.map(digestFinding), moved: resolved.normalized };
  return {
    kind: "ready", repository: runRepositories(database, repository)[0] ?? repository, reviewed: selected.reviewed,
    mergeBase: selected.mergeBase, targetBranch, findings: selected.findings, publicFindings: selected.findings.map(toPublicFinding),
    moved: resolved, reviewDigest: createHash("sha256").update(JSON.stringify(digestPayload)).digest("hex"),
  };
}

function receiptsOf(database: DatabaseSync, repository: string, head: string): RepairReceipt[] {
  if (!tableExists(database)) return [];
  const rows = database.prepare(`SELECT body_json FROM main.${table} WHERE repository IN (SELECT value FROM json_each(?)) AND head = ? ORDER BY pr`)
    .all(JSON.stringify(runRepositories(database, repository)), head) as { body_json: string }[];
  return rows.map(({ body_json }) => JSON.parse(body_json) as RepairReceipt);
}

function hasOwnSeriousFinding(database: DatabaseSync, repository: string, commit: string, targetBranch: string,
  receipts: readonly RepairReceipt[], required: readonly ReviewCompany[]): boolean {
  const commitRounds = readCommitRounds(database, repository, commit);
  const branches = runTargetBranches(database, repository, [commit]);
  const branchCommitRounds = commitRounds.filter((round) => roundForTargetBranch(round, targetBranch, branches));
  if (collectFindings(branchCommitRounds, commit).some(({ serious }) => serious)) return true;
  const pullRequests = new Set<number>([
    ...commitRounds.flatMap(({ pr }) => pr === null ? [] : [pr]),
    ...commitRunPullRequests(database, repository, commit),
    ...receipts.filter((receipt) => receipt.targetBranch === targetBranch).map(({ pr }) => pr),
  ]);
  for (const pr of pullRequests) {
    if (readBasis(database, { repository, pr, head: commit, targetBranch, moved: [] }, required).kind === "ready") return true;
  }
  return false;
}

function checkReceipt(database: DatabaseSync, repository: string, commit: string, receipt: RepairReceipt,
  required: readonly ReviewCompany[]): { readonly valid: true; readonly receipt: RepairReceipt } | { readonly valid: false; readonly cause: string; readonly receipt: RepairReceipt } {
  const basis = readBasis(database, { repository, pr: receipt.pr, head: commit, targetBranch: receipt.targetBranch, moved: receipt.moved ?? [] }, required);
  if (basis.kind === "not-checked") return { valid: false, cause: basis.cause, receipt };
  if (basis.kind === "not-needed" || basis.reviewDigest !== receipt.reviewDigest) {
    return { valid: false, cause: "the review or its findings changed after the check", receipt };
  }
  return { valid: true, receipt };
}

/** What stands for one head: a valid receipt, a passed review with no open serious findings, or why it is not checked. */
function answerFor(database: DatabaseSync, asked: { repository: string; commit: string; targetBranch?: string | undefined },
  required: readonly ReviewCompany[]): RepairAnswer {
  const { count, stored } = countHead(database, { repository: asked.repository, head: asked.commit, targetBranch: asked.targetBranch }, required);
  const hasOwnRun = asked.targetBranch === undefined ? stored : count.targetBranch === asked.targetBranch;
  if (hasOwnRun && count.result !== "passed") return { result: "not-checked", cause: `this commit's own review is ${wordOf(count)}` };
  const branch = asked.targetBranch ?? count.targetBranch;
  const receipts = receiptsOf(database, asked.repository, asked.commit)
    .filter((receipt) => branch === undefined || receipt.targetBranch === branch);
  const checked = receipts.map((receipt) => checkReceipt(database, asked.repository, asked.commit, receipt, required));
  // Two pull requests can share a head; a valid fail stands over a pass.
  const valid = checked.filter((item): item is { readonly valid: true; readonly receipt: RepairReceipt } => item.valid);
  const chosen = valid.find(({ receipt }) => receipt.result === "fail") ?? valid[0];
  if (chosen !== undefined) return { result: chosen.receipt.result, receipt: chosen.receipt };
  if (hasOwnRun && count.result === "passed" && count.targetBranch !== undefined) {
    if (!hasOwnSeriousFinding(database, asked.repository, asked.commit, count.targetBranch, receipts, required)) {
      return { result: "not-needed" };
    }
  }
  const stale = checked.find((item) => !item.valid);
  if (stale !== undefined) return { result: "not-checked", cause: stale.cause, receipt: stale.receipt };
  return { result: "not-checked", cause: "no check of this commit is stored" };
}

/** The answer of one commit's read. A store that cannot be read is never an answer about the repair. */
export function readRepair(database: DatabaseSync, asked: Extract<PanelRunRead, { commit: string }>, required: readonly ReviewCompany[] = []): RepairAnswer {
  try { return answerFor(database, asked, required); }
  catch (error) { return { result: "not-read", cause: error instanceof Error ? error.message : String(error) }; }
}

/** Everything a computer needs to check a repair, with the models that may do it, another company first. */
export function startRepair(database: DatabaseSync, asked: RepairStart, required: readonly ReviewCompany[] = []): RepairAnswer | RepairReady {
  const authors = readAuthors(asked.authors);
  if ("cause" in authors) return { result: "not-checked", cause: authors.cause };
  const basis = readBasis(database, asked, required);
  if (basis.kind === "not-needed") return { result: "not-needed" };
  if (basis.kind === "not-checked") return { result: "not-checked", cause: basis.cause };
  const stored = receiptsOf(database, asked.repository, asked.head).find(({ pr }) => pr === asked.pr);
  if (stored !== undefined && stored.targetBranch === asked.targetBranch && stored.reviewDigest === basis.reviewDigest) {
    return { result: stored.result, receipt: stored };
  }
  const models = repairModels.map(({ model }) => model).filter((model) => asked.startable.includes(model) && !authors.wrote(model))
    .sort((left, right) => Number(authors.sharesCompany(left)) - Number(authors.sharesCompany(right)));
  if (models.length === 0) return { result: "not-checked", cause: "this computer can start no model that isn't an author" };
  return { result: "ready", reviewed: basis.reviewed, mergeBase: basis.mergeBase, targetBranch: basis.targetBranch,
    findings: basis.publicFindings, reviewDigest: basis.reviewDigest, models };
}

const receiptFindings = (findings: readonly BasisFinding[]): RepairFindingRef[] =>
  findings.map(({ name, commit, round, id }) => ({ name, commit, round, id }));

function recordProblem(check: RepairRecord, basis: Extract<Basis, { kind: "ready" }>,
  closing: NonNullable<ReturnType<typeof repairClosing>>): string | undefined {
  if (check.reviewDigest !== basis.reviewDigest) return "the review or its findings changed after the check";
  if (basis.reviewed === check.head && "file" in closing) return "only not-fixed may be answered when the head has its own passed review";
  if ("finding" in closing && !basis.findings.some(({ name, state }) =>
    name === closing.finding && state === "open" && !basis.moved.closedByMove.has(name))) {
    return `${closing.finding} is no open finding that must be fixed`;
  }
  return undefined;
}

/** Stores the one receipt of a head. The answer is judged here again, and of two checks for the same digest the fail stays. */
export function recordRepairWithin(database: DatabaseSync, machine: string, check: RepairRecord, receivedAt: string,
  required: readonly ReviewCompany[] = []): RepairWriteResult {
  const refused = (problem: string): RepairWriteResult => ({ ok: false, code: "REPAIR_REFUSED", problems: [problem] });
  const authors = readAuthors(check.authors);
  if ("cause" in authors) return refused(authors.cause);
  if (!repairModels.some(({ model }) => model === check.askedModel)) return refused(`${check.askedModel} is no model that reads repairs`);
  if ([check.askedModel, check.observedModel ?? check.askedModel].some(authors.wrote)) return refused("the model that answered is an author");
  const closing = repairClosing(check.text);
  if (closing === undefined) return refused("the answer has no closing line");
  const basis = readBasis(database, check, required);
  if (basis.kind === "not-needed") return refused("no check is needed for this commit");
  if (basis.kind === "not-checked") return refused(basis.cause);
  const problem = recordProblem(check, basis, closing);
  if (problem !== undefined) return refused(problem);
  const stored = receiptsOf(database, check.repository, check.head).find(({ pr }) => pr === check.pr);
  const sameReceipt = stored !== undefined && stored.targetBranch === check.targetBranch && stored.reviewDigest === basis.reviewDigest;
  if (sameReceipt && (stored.result === "fail" || closing.result === "pass")) {
    return { ok: true, status: "already_recorded", result: stored.result, receipt: stored };
  }
  const receipt: RepairReceipt = {
    ...check, reviewed: basis.reviewed, repository: stored?.repository ?? basis.repository, targetBranch: basis.targetBranch,
    findings: receiptFindings(basis.findings), result: closing.result, machine, receivedAt,
  };
  if (!tableExists(database)) database.exec(definition);
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${table} VALUES (?, ?, ?, ?)`), receipt.repository, receipt.pr, receipt.head, JSON.stringify(receipt));
  return { ok: true, status: "recorded", result: closing.result, receipt };
}
