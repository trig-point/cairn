import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BUILT_IN_LAUNCH_MODELS, companyOf, plainName } from "@cairn/contract";
import { repairModels, type ReviewCompany } from "@cairn/contract/review-panel";
import { isOpenAndSerious, repairClosing, storedRepairFindings, type MergeReview, type MergeReviewsInput, type PanelRunRead, type RepairAnswer, type RepairFinding, type RepairFindingRef,
  type RepairMoveGround, type RepairReady, type RepairReceipt, type RepairRecord, type RepairStart } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { commitRunPullRequests, countHead, countedRoundPayload, countStoredRuns, readRepositoryRuns, runRepositories, runTargetBranches, unrecordedPullRequestRuns } from "./panel-runs.ts";
import { mergeDisplayRound, payloadRunKeys, readCommitRounds, readPullRequestRounds, readRepositoryRounds, type PullRequestRound } from "./report-rounds.ts";
import { GOOGLE_REPAIR_AUTHOR_MODELS, type ReviewCount } from "./review-count.ts";
import type { StampedHold } from "./round/payload.ts";
import { changeOneReviewRow } from "./write-round.ts";
import { aidbReviewFields } from "./aidb-review-publication.ts";

const table = "review_repair_receipt";
const definition = `CREATE TABLE ${table} (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  body_json TEXT NOT NULL,
  PRIMARY KEY (repository, pr, head)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Repair receipt table is incompatible");
const archive = "review_repair_receipt_history";
const archiveDefinition = `CREATE TABLE ${archive} (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  body_json TEXT NOT NULL
) STRICT`;
const archiveExists = (database: DatabaseSync) => exactTableExists(database, archive, archiveDefinition, "Repair receipt history is incompatible");

export type RepairWriteResult = { readonly ok: true; readonly status: "recorded" | "already_recorded"; readonly result: "pass" | "fail"; readonly receipt: RepairReceipt }
  | { readonly ok: false; readonly code: "REPAIR_REFUSED"; readonly problems: string[] };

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
  const runs = payloadRunKeys(round.payload);
  if (runs.length > 0) return runs.some((run) => branches.byRun.get(run) === targetBranch);
  const commitBranches = branches.byCommit.get(round.commit);
  return commitBranches === undefined || commitBranches.has(targetBranch);
}

function sameFinding(left: ParsedFinding, right: ParsedFinding): boolean {
  if (normalizeText(left.summary) !== normalizeText(right.summary)) return false;
  return left.id.trim() === right.id.trim() || sameLocations(left.locations, right.locations);
}

const isRefuted = ({ assessment }: ParsedFinding) => assessment === "false_positive" || assessment === "hallucination";

function answeredByLater(finding: ParsedFinding, laterRounds: readonly (readonly ParsedFinding[])[]) {
  return (finding.critical !== true || isRefuted(finding)) &&
    laterRounds.some((list) => list.some((candidate) => isRefuted(candidate) && sameFinding(finding, candidate)));
}

function entryForFinding(commit: string, roundKey: string, finding: ParsedFinding, isBasis: boolean,
  later: readonly (readonly ParsedFinding[])[]): Omit<BasisFinding, "name"> | undefined {
  const answered = answeredByLater(finding, later);
  const closed = answered || isRefuted(finding);
  const serious = !closed && isOpenAndSerious(finding);
  if (!isBasis) {
    if (!serious) return undefined;
    return { commit, round: roundKey, id: finding.id.trim(), severity: finding.severity, places: finding.locations,
      summary: finding.summary, state: "open", serious: true, critical: finding.critical, touches: finding.touches, assessment: finding.assessment };
  }
  if (answered) return undefined;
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

type BasisQuestion = Readonly<{ repository: string; pr: number; head: string; targetBranch: string; moved: RepairStart["moved"];
  mergeBase?: string; headDiff?: RepairStart["headDiff"] }>;

type SelectedBasis = Readonly<{ kind: "selected"; reviewed: string; mergeBase: string; findings: BasisFinding[] }>
  | Readonly<{ kind: "not-needed" }> | Readonly<{ kind: "not-checked"; cause: string }>;

const runKey = ({ machine, runId }: { machine: string; runId: string }) => JSON.stringify([machine, runId]);

function repositoryReview(database: DatabaseSync, repository: string, scope: readonly { number: number; head: string }[], at?: string) {
  const numbers = [...new Set(scope.map(({ number }) => number))];
  const commits = [...new Set([...scope.map(({ head }) => head),
    ...readPullRequestRounds(database, repository, numbers, at)])];
  const { runs: allRuns, spellings: names, setUp: allSetUp } = readRepositoryRuns(database, repository, commits, numbers);
  const cutoff = at === undefined ? Infinity : Date.parse(at);
  const runs = allRuns.filter((run) => at === undefined || Date.parse(run.receivedAt) <= cutoff && Date.parse(run.at) <= cutoff);
  const setUp = (time: string) => allSetUp(time).filter((report) => at === undefined || Date.parse(report.receivedAt) <= cutoff);
  const spellings = new Set(names);
  const rounds = readRepositoryRounds(database, names, [...new Set([...commits, ...runs.map(({ commit }) => commit)])], at)
    .filter((round) => at === undefined || round.at <= cutoff);
  const byCommit = Map.groupBy(runs, ({ commit }) => commit);
  const branches = { byRun: new Map(runs.map((run) => [runKey(run), run.targetBranch])),
    byCommit: new Map([...byCommit].map(([commit, group]) => [commit, new Set(group.map(({ targetBranch }) => targetBranch))])) };
  const named = rounds.flatMap(({ pr, payload }) => pr === null ? [] : payloadRunKeys(payload).map((key) => ({ key, pr })));
  const recordedNumbers = Map.groupBy(named, ({ key }) => key);
  const pullNumbers = new Map(runs.flatMap((run) => run.pullRequest === undefined ? []
    : [[runKey(run), spellings.has(run.pullRequest.repository) ? run.pullRequest.number : null] as const]));
  return { runs, rounds, byCommit, branches, recordedNumbers, pullNumbers, spellings, setUp, repository: names[0] ?? repository };
}
type RepositoryReview = ReturnType<typeof repositoryReview>;

function pullReview(stored: RepositoryReview, { number, head, targetBranch, mergeBase }: MergeReviewsInput["pullRequests"][number],
  required: readonly ReviewCompany[]) {
  const onPull = (key: string) => stored.recordedNumbers.get(key)?.some(({ pr }) => pr === number) ?? stored.pullNumbers.get(key) === number;
  const compatible = (key: string) => onPull(key) || (!stored.recordedNumbers.has(key) && !stored.pullNumbers.has(key));
  const owns = ({ pr, payload }: PullRequestRound) => pr === number || (pr === null && payloadRunKeys(payload).some(onPull));
  const branch = (round: PullRequestRound) => roundForTargetBranch(round, targetBranch, stored.branches);
  const own = stored.rounds.filter(owns);
  const ownBranch = own.filter(branch);
  const scoped = stored.rounds.filter((round) => (branch(round) || (mergeBase !== undefined && round.commit === head)) && (owns(round) ||
    (round.pr === null && payloadRunKeys(round.payload).every(compatible))));
  const countRounds = new Map([...Map.groupBy(scoped, ({ commit }) => commit)]
    .map(([commit, rounds]) => [commit, rounds.map(({ payload }) => countedRoundPayload(payload))]));
  const roundsFor = (commit: string) => countRounds.get(commit) ?? [];
  const count = (commit: string) => countStoredRuns((stored.byCommit.get(commit) ?? []).filter((run) => compatible(runKey(run))),
    roundsFor(commit), { targetBranch, ...(commit === head && { mergeBase }) }, required, stored.setUp);
  const headReading = count(head);
  const reviewRounds = (commit: string) => scoped.filter((round) => round.commit === commit || owns(round));
  const branchRounds = headReading.at === undefined ? ownBranch : reviewRounds(head);
  return { headReading, count, own, ownBranch, branchRounds, reviewRounds, roundsFor };
}

type PullReview = ReturnType<typeof pullReview>;

function selectBasis({ head, targetBranch }: BasisQuestion, reading: PullReview, previouslyReviewed?: string): SelectedBasis {
  const { headReading, branchRounds, reviewRounds, count } = reading;
  const headCount = headReading.count;
  if (headCount.result === "passed" && previouslyReviewed !== undefined && previouslyReviewed !== head) {
    const prior = count(previouslyReviewed).count;
    if (prior.result === "passed" && prior.mergeBase !== undefined && reading.ownBranch.some(({ commit }) => commit === previouslyReviewed)) {
      return { kind: "selected", reviewed: previouslyReviewed, mergeBase: prior.mergeBase, findings: collectFindings(reviewRounds(previouslyReviewed), previouslyReviewed) };
    }
  }
  if (headReading.at !== undefined) {
    if (headCount.result !== "passed" || headCount.mergeBase === undefined) {
      return { kind: "not-checked", cause: `this commit's own review is ${wordOf(headCount)}` };
    }
    const findings = collectFindings(branchRounds, head);
    return findings.some(({ serious }) => serious)
      ? { kind: "selected", reviewed: head, mergeBase: headCount.mergeBase, findings }
      : { kind: "not-needed" };
  }
  const latest = branchRounds.findLast(({ commit }) => count(commit).at !== undefined);
  if (latest === undefined) {
    const display = branchRounds.at(-1);
    if (display !== undefined) return { kind: "not-checked", cause: `the review of ${display.commit} is ${wordOf(count(display.commit).count)}` };
    return { kind: "not-checked", cause: reading.own.length === 0 ? "no recorded review of this pull request" : `no recorded review of this pull request for ${targetBranch}` };
  }
  const basisCount = count(latest.commit).count;
  if (basisCount.result !== "passed" || basisCount.mergeBase === undefined) {
    return { kind: "not-checked", cause: `the review of ${latest.commit} is ${wordOf(basisCount)}` };
  }
  return { kind: "selected", reviewed: latest.commit, mergeBase: basisCount.mergeBase, findings: collectFindings(reviewRounds(latest.commit), latest.commit) };
}

function completeBasis(asked: BasisQuestion, selected: SelectedBasis, repository: string): Basis {
  if (selected.kind !== "selected") return selected;
  const resolved = resolveMoved(asked.moved, selected.findings);
  if ("cause" in resolved) return { kind: "not-checked", cause: resolved.cause };
  const { head, targetBranch } = asked;
  const headMergeBase = asked.headDiff?.mergeBase ?? asked.mergeBase;
  if (headMergeBase !== undefined && selected.reviewed === head && selected.mergeBase !== headMergeBase) {
    return { kind: "not-checked", cause: "the head was reviewed against another merge base" };
  }
  const digestPayload = { reviewed: selected.reviewed, mergeBase: selected.mergeBase, targetBranch, ownReview: selected.reviewed === head,
    ...(headMergeBase !== undefined && { head, pr: asked.pr, headMergeBase }),
    findings: selected.findings.map(digestFinding), moved: resolved.normalized };
  return {
    kind: "ready", repository, reviewed: selected.reviewed, mergeBase: selected.mergeBase, targetBranch,
    findings: selected.findings, publicFindings: selected.findings.map(toPublicFinding), moved: resolved,
    reviewDigest: createHash("sha256").update(JSON.stringify(digestPayload)).digest("hex"),
  };
}

function readBasis(database: DatabaseSync, asked: BasisQuestion, required: readonly ReviewCompany[]): Basis {
  const stored = repositoryReview(database, asked.repository, [{ number: asked.pr, head: asked.head }]);
  const reading = pullReview(stored, { ...asked, number: asked.pr, ...(asked.headDiff && { mergeBase: asked.headDiff.mergeBase }) }, required);
  return completeBasis(asked, selectBasis(asked, reading), stored.repository);
}

function readReceipts(database: DatabaseSync, names: readonly string[], heads: readonly string[], at?: string): RepairReceipt[] {
  if (!tableExists(database)) return [];
  const read = (source: string) => database.prepare(`SELECT repository, body_json FROM main.${source} WHERE repository IN (SELECT value FROM json_each(?))
    AND head IN (SELECT value FROM json_each(?)) ORDER BY pr`)
    .all(JSON.stringify(names), JSON.stringify(heads)).map(({ repository, body_json }) => {
      const receipt = JSON.parse(body_json as string) as RepairReceipt;
      if (receipt.repository !== repository) throw new Error("The repair receipt names a different repository");
      return receipt;
    });
  const current = read(table);
  if (at === undefined) return current;
  return [...current, ...archiveExists(database) ? read(archive) : []]
    .filter((receipt) => Date.parse(receipt.receivedAt) <= Date.parse(at))
    .sort((left, right) => Date.parse(right.receivedAt) - Date.parse(left.receivedAt));
}

const receiptsOf = (database: DatabaseSync, repository: string, head: string) =>
  readReceipts(database, runRepositories(database, repository), [head]);

function mergeFindings(rounds: readonly PullRequestRound[], basis: Basis, receipt: RepairReceipt | undefined): MergeReview["findings"] {
  return [...Map.groupBy(rounds, ({ commit }) => commit)].flatMap(([commit, active]) => {
    const parsed = active.map(({ payload }) => storedRepairFindings.parse(payload.findings ?? []));
    return active.flatMap(({ key: round, payload }, index) => parsed[index]!.flatMap((entry) => {
      if (answeredByLater(entry, parsed.slice(index + 1))) return [];
      const declaredWrong = isRefuted(entry);
      if (declaredWrong && parsed.slice(0, index).some((list) => list.some((earlier) =>
        earlier.critical === true && !isRefuted(earlier) && sameFinding(entry, earlier)))) return [];
      const { id: rawId, locations: places, reason, ...finding } = entry;
      const id = rawId.trim();
      const named = receipt?.findings?.find((ref) => ref.commit === commit && ref.round === round && ref.id === id);
      const moved = basis.kind === "ready" ? basis.moved.normalized.find((move) => move.commit === commit && move.round === round && move.id === id)
        : named === undefined ? undefined : receipt?.moved?.find((move) => move.finding === named.name);
      const by = payload.adjudicator;
      return [{ ...finding, commit, round, id, places, ...(moved && { ticket: moved.ticket, ground: moved.ground }),
        ...(declaredWrong && { declaredWrong: { by: typeof by === "string" ? by : null, reason: reason?.trim() || "No reason recorded" } }) }];
    }));
  });
}

const fileSet = (files: readonly string[] | undefined) => files === undefined ? undefined : JSON.stringify([...new Set(files)].sort());

function repairForMerge(basis: Basis, receipt: RepairReceipt | undefined, failure: string | undefined,
  { repository, mergeBase, headFiles }: MergeReviewsInput["pullRequests"][number]): MergeReview["repair"] {
  if (failure !== undefined) return { result: "not-read", cause: failure };
  if (basis.kind === "not-needed") return { result: "not-needed" };
  if (receipt === undefined) return { result: "not-checked", cause: basis.kind === "not-checked" ? basis.cause : "no check of this commit is stored" };
  const { reviewed, reviewDigest, result } = receipt;
  const saved = { ...receipt, repository, findings: [...(receipt.findings ?? [])], moved: [...(receipt.moved ?? [])] };
  if (basis.kind === "not-checked") return { result: "not-checked", cause: basis.cause, receipt: saved };
  if (basis.reviewDigest !== reviewDigest || basis.reviewed !== reviewed ||
    (mergeBase !== undefined && receipt.headDiff?.mergeBase !== mergeBase) ||
    (receipt.headDiff !== undefined && receipt.basisMergeBase !== basis.mergeBase) ||
    (headFiles !== undefined && fileSet(headFiles) !== fileSet(receipt.headDiff?.files))) {
    return { result: "not-checked", cause: "the review or its findings changed after the check", receipt: saved };
  }
  return { result, receipt: saved };
}

function basisCoverage(count: ReviewCount | undefined, files: readonly string[] | undefined) {
  if (count?.result !== "passed" || !files?.every((file) => count.readFiles?.includes(file))) return {};
  const { size, usableCount, fullMissing } = count;
  if (size !== "full" && size !== "quick") return {};
  return { size, ...(usableCount !== undefined && { usableCount }), ...(size === "quick" && { fullMissing: [...fullMissing ?? []] }) };
}

function proofOf(database: DatabaseSync, count: ReviewCount, rounds: readonly PullRequestRound[]): MergeReview["proof"] {
  const { commit, mergeBase, version, files, excludedPaths, creditedRuns } = count;
  if (commit === undefined || mergeBase === undefined || excludedPaths === undefined || creditedRuns === undefined) return undefined;
  const credited = new Set(creditedRuns.map(runKey));
  const round = rounds.filter(({ commit: head, payload }) => head === commit && payloadRunKeys(payload).some((key) => credited.has(key)))
    .sort((left, right) => right.at - left.at).at(0);
  const { reviewServiceVersion, aidbReview } = round === undefined ? {} : aidbReviewFields(database,
    { round_key: round.key, review_service_version: round.serviceVersion }, round.payload);
  return { reviewed: commit, mergeBase, version, files, excludedPaths, runs: creditedRuns,
    ...(reviewServiceVersion !== undefined && { reviewServiceVersion }), ...(aidbReview !== undefined && { aidbReview }) };
}

function mergeProofs(database: DatabaseSync, headCount: ReviewCount, basisCount: ReviewCount | undefined,
  head: string, rounds: readonly PullRequestRound[], at?: string) {
  if (at !== undefined) return {};
  const proof = proofOf(database, headCount, rounds);
  const basisProof = basisCount !== undefined && basisCount.commit !== head ? proofOf(database, basisCount, rounds) : undefined;
  return { ...(proof !== undefined && { proof }), ...(basisProof !== undefined && { basisProof }) };
}

function mergeReview(database: DatabaseSync, asked: MergeReviewsInput["pullRequests"][number], stored: RepositoryReview,
  required: readonly ReviewCompany[], receipts: RepairReceipt[], failure: string | undefined, at?: string): MergeReview {
  const { repository, head, number, targetBranch } = asked;
  const latest = receipts.find((item) => item.head === head && item.pr === number && (at !== undefined || item.targetBranch === targetBranch));
  const receipt = latest?.targetBranch === targetBranch ? latest : undefined;
  const reading = pullReview(stored, asked, required);
  const { headReading, roundsFor } = reading;
  const headDiff = asked.mergeBase !== undefined && asked.headFiles !== undefined ? { mergeBase: asked.mergeBase, files: asked.headFiles } : undefined;
  const question = { ...asked, pr: number, moved: receipt?.moved ?? [], headDiff };
  const previouslyReviewed = receipt?.headDiff !== undefined && receipt.headDiff.mergeBase === asked.mergeBase ? receipt.reviewed : undefined;
  const selected = selectBasis(question, reading, previouslyReviewed);
  const basis = completeBasis(question, selected, stored.repository);
  const reviewed = selected.kind === "selected" ? selected.reviewed : selected.kind === "not-needed" ? head : undefined;
  const after = reviewed === undefined ? undefined : reviewed === head ? headReading.reviewAt : reading.count(reviewed).reviewAt;
  const reviewRounds = reviewed === undefined ? reading.branchRounds : reading.reviewRounds(reviewed);
  const rounds = asked.mergeBase === undefined ? reviewRounds : [...new Map([...reviewRounds,
    ...reading.own.filter((round) => round.commit === head)].map((round) => [round.key, round])).values()];
  const repair = repairForMerge(basis, receipt, failure, asked);
  const basisCount = repair.result === "pass" ? reading.count(repair.receipt.reviewed).count : undefined;
  return { ...asked,
    ...mergeProofs(database, headReading.count, basisCount, head, rounds, at),
    round: mergeDisplayRound(reading.ownBranch, head, headReading, stored.runs),
    headCount: { ...headReading.count, missing: [...headReading.count.missing], openHolds: [...headReading.count.openHolds],
      ...(headReading.count.fullMissing !== undefined && { fullMissing: [...headReading.count.fullMissing] }),
      unrecordedRuns: [...headReading.count.unrecordedRuns],
      reviewers: headReading.count.reviewers.map((reviewer) => ({ ...reviewer, reasons: [...reviewer.reasons] })) },
    repair,
    basis: reviewed === undefined ? null : { reviewed, ...(basis.kind === "ready" && { reviewDigest: basis.reviewDigest }),
      ...basisCoverage(basisCount, headDiff?.files) },
    newerRuns: after === undefined ? [] : unrecordedPullRequestRuns(database, { repository, number }, { ...stored, rounds: roundsFor, targetBranch, after }),
    findings: mergeFindings(rounds, basis, receipt),
    declinedHolds: rounds.filter(({ commit }) => commit === (reviewed ?? head)).flatMap(({ commit, payload }) =>
      ((payload.declinedHolds ?? []) as StampedHold[]).map((hold) => ({ ...hold, commit }))),
  };
}

export function readMergeReviews(database: DatabaseSync, { pullRequests }: MergeReviewsInput, required: readonly ReviewCompany[] = [], at?: string): MergeReview[] {
  const answers = new Map<MergeReviewsInput["pullRequests"][number], MergeReview>();
  for (const [repository, group] of Map.groupBy(pullRequests, ({ repository }) => repository.toLowerCase())) {
    const stored = repositoryReview(database, repository, group, at);
    let receipts: RepairReceipt[] = [];
    let failure: string | undefined;
    try {
      receipts = readReceipts(database, [...stored.spellings], [...new Set(group.map(({ head }) => head))], at);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    for (const asked of group) answers.set(asked, mergeReview(database, asked, stored, required, receipts, failure, at));
  }
  return pullRequests.map((asked) => answers.get(asked)!);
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
  const basis = readBasis(database, { repository, pr: receipt.pr, head: commit, targetBranch: receipt.targetBranch,
    moved: receipt.moved ?? [], headDiff: receipt.headDiff }, required);
  if (basis.kind === "not-checked") return { valid: false, cause: basis.cause, receipt };
  if (basis.kind === "not-needed" || basis.reviewDigest !== receipt.reviewDigest ||
    (receipt.headDiff !== undefined && receipt.basisMergeBase !== basis.mergeBase)) {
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
  if (stored !== undefined && stored.targetBranch === asked.targetBranch && stored.reviewDigest === basis.reviewDigest &&
    fileSet(stored.headDiff?.files) === fileSet(asked.headDiff?.files)) {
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
  if (check.headDiff !== undefined && (check.basisMergeBase !== basis.mergeBase || check.reviewed !== basis.reviewed)) {
    return "the check names a different review basis";
  }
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
  const sameReceipt = stored !== undefined && stored.targetBranch === check.targetBranch && stored.reviewDigest === basis.reviewDigest &&
    fileSet(stored.headDiff?.files) === fileSet(check.headDiff?.files);
  if (sameReceipt && (stored.result === "fail" || closing.result === "pass")) {
    return { ok: true, status: "already_recorded", result: stored.result, receipt: stored };
  }
  const receipt: RepairReceipt = {
    ...check, reviewed: basis.reviewed, repository: stored?.repository ?? basis.repository, targetBranch: basis.targetBranch,
    findings: receiptFindings(basis.findings), result: closing.result, machine, receivedAt,
  };
  if (!tableExists(database)) database.exec(definition);
  if (stored !== undefined) {
    if (!archiveExists(database)) database.exec(archiveDefinition);
    changeOneReviewRow(database.prepare(`INSERT INTO main.${archive} SELECT * FROM main.${table} WHERE repository = ? AND pr = ? AND head = ?`),
      stored.repository, stored.pr, stored.head);
  }
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${table} VALUES (?, ?, ?, ?)`), receipt.repository, receipt.pr, receipt.head, JSON.stringify(receipt));
  return { ok: true, status: "recorded", result: closing.result, receipt };
}
