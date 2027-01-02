import { DatabaseSync } from "node:sqlite";
import { DESIGN_DECISION_TICKET_LIMIT_MS, parsePullRequestRef, type DesignDecisionProofState } from "@cairn/contract";
import { DESIGN_DECISION_PROOFS_SUFFIX } from "@cairn/contract/host-state-list";
import type { Lift, MergeStopSubject } from "@cairn/contract/lifted-stops";
import { decisionHash, decisionText, type designDecisionCompliance } from "./design-decision-compliance.ts";
import { openDesignDecisionProofs, type designDecisionCandidates, type FollowsReading } from "./design-decision-candidate-store.ts";
import type { CheckedDesignDecision, readDesignDecisionsInForce } from "./design-decision-store.ts";
import type { chooseTicketConnection } from "./linear-ticket-lookup.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import type { LinkReads } from "./tracked-work-drivers.ts";
import type { LinearDriver } from "./tracked-work-linear.ts";
import { LIGHT_BATCH, OPEN_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { pullDiff, readPullHead } from "./tracked-work-read-pull.ts";
import type { readDeliveredDecisionVerdict } from "./design-decision-delivery.ts";
import { refKey } from "./tracked-work-state.ts";

type Choose = (team: string) => ReturnType<typeof chooseTicketConnection>;
type MergeResults = Awaited<ReturnType<GitHubMergeReader["readMerges"]>>["reads"];
type Reader = Pick<LinearDriver, "readTicket" | "readDecisionTicketStates" | "readLinks">;
type Pull = NonNullable<ReturnType<typeof parsePullRequestRef>>;
type Merged = Pull & { head: string; merge: string; mergedAt: string };
type Inventory = { issue: string; canceled: boolean; pulls: readonly Merged[]; mismatches: ReadonlySet<string>; readAt: number; current: () => boolean };
type VerifyOutcome = Readonly<{ kind: "verified"; matches: readonly FollowsReading[] }>
  | Readonly<{ kind: "mismatch"; candidates: readonly FollowsReading[] }> | Readonly<{ kind: "retry" }> | Readonly<{ kind: "unreadable" }>;
const LINK_REQUEST_LIMIT = 6, UNREADABLE_PULL_LIMIT = 500;
const teamOf = (key: string) => key.slice(0, key.lastIndexOf("-"));
const selectsProof = `SELECT models FROM proofs WHERE decision_id = ? AND repository = ? AND pull_number = ? AND head_sha = ?
  AND merge_commit_sha = ? AND ticket_key = ? AND issue_id = ? AND decision_revision = ? AND decision_hash = ? AND merged_at = ?`;
const mismatchKey = (decisionId: string, revision: string, hash: string, pull: Merged) =>
  `${decisionId}\0${revision}\0${hash}\0${pull.repository}#${pull.number}\0${pull.head}\0${pull.merge}`;

export function designDecisionProofs(options: {
  statePath: string; held: () => boolean; decisions: () => ReturnType<typeof readDesignDecisionsInForce>;
  candidates: Pick<ReturnType<typeof designDecisionCandidates>, "get">;
  github: Pick<GitHubMergeReader, "readMerges" | "freshSource" | "names"> | undefined;
  delivery: ReturnType<typeof readDeliveredDecisionVerdict>; authors: (pull: Pull) => readonly string[];
  models: ReturnType<typeof designDecisionCompliance>["pullModels"]; lifts: (subject: MergeStopSubject) => readonly Lift[];
  diagnostics: (error: unknown) => void; now?: () => number;
}) {
  const path = options.statePath + DESIGN_DECISION_PROOFS_SUFFIX, open = () => openDesignDecisionProofs(path);
  const inventories = new Map<string, Inventory>(), attempts = new Map<string, number>();
  const deferred = new Set<string>(), unreadablePulls = new Set<string>();
  const now = options.now ?? Date.now;
  let running = false;
  const use = <Value>(openDb: () => DatabaseSync, work: (db: DatabaseSync) => Value): Value => { const db = openDb(); try { return work(db); } finally { db.close(); } };
  const select = (decision: CheckedDesignDecision, key: string, issue: string, pull: Merged) => [decision.entry.id, pull.repository, pull.number, pull.head, pull.merge, key, issue, decision.entry.writtenAt, decisionHash(decisionText(decision)), pull.mergedAt];
  const inRevision = (decision: CheckedDesignDecision, candidate: FollowsReading) => decision.entry.id === candidate.decisionId && decision.entry.writtenAt === candidate.revision && decisionHash(decisionText(decision)) === candidate.decisionHash;
  const rememberUnreadable = (key: string) => { if (unreadablePulls.size >= UNREADABLE_PULL_LIMIT) unreadablePulls.delete(unreadablePulls.values().next().value!); unreadablePulls.add(key); };
  const saveProofs = (key: string, issue: string, pull: Merged, matches: readonly FollowsReading[], live: readonly CheckedDesignDecision[]) => {
    if (!matches.length) return;
    use(open, db => {
      const insert = db.prepare("INSERT OR IGNORE INTO proofs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of matches.filter(c => live.some(d => inRevision(d, c)) && options.models(options.authors(pull), c.models))) {
        insert.run(r.decisionId, pull.repository, pull.number, pull.head, pull.merge, key, issue, r.revision, r.decisionHash, r.mergeBase, r.textHash, JSON.stringify(r.models), r.readAt, pull.mergedAt);
      }
    });
  };
  function status(decision: CheckedDesignDecision, key: string): DesignDecisionProofState {
    const inventory = inventories.get(key);
    if (options.held() || inventory === undefined || now() - inventory.readAt >= OPEN_LINKS_INTERVAL_MS || !inventory.current()) return "unread";
    if (inventory.pulls.length === 0) return inventory.canceled ? "canceled" : "missing";
    const hash = decisionHash(decisionText(decision));
    try {
      return use(() => new DatabaseSync(path, { readOnly: true }), db => {
        const has = db.prepare(selectsProof);
        let allVerified = true, mismatched = false;
        for (const pull of inventory.pulls) {
          const row = has.get(...select(decision, key, inventory.issue, pull));
          if (row && options.models(options.authors(pull), JSON.parse(String(row.models)) as FollowsReading["models"])) continue;
          allVerified = false;
          if (inventory.mismatches.has(mismatchKey(decision.entry.id, decision.entry.writtenAt, hash, pull))) mismatched = true;
        }
        return allVerified ? "verified" : mismatched ? "mismatch" : "missing";
      });
    } catch (error) { options.diagnostics(error); return "unread"; }
  }
  function inventory(issue: string, canceled: boolean, linked: ReturnType<LinkReads["get"]>, current: () => boolean, reads: MergeResults): Omit<Inventory, "mismatches"> | undefined {
    if (linked?.outcome !== "read" || !current()) return undefined;
    const pulls: Merged[] = [];
    for (const { prRef } of linked.snapshot.links) {
      const result = reads.get(refKey(prRef))?.result;
      if (result?.outcome !== "read" || result.snapshot.state === "open") return undefined;
      if (result.snapshot.state !== "merged") continue;
      const requested = parsePullRequestRef(prRef.externalId), { headOid: head, deliveredRevision: merge, repositoryRef } = result.snapshot;
      if (requested === undefined || !head || result.sourceChangedAt === null) return undefined;
      pulls.push({ repository: repositoryRef.externalId, number: requested.number, head: head.toLowerCase(), merge: merge.toLowerCase(), mergedAt: result.sourceChangedAt });
    }
    return { issue, canceled, pulls, current, readAt: now() };
  }
  async function verify(pull: Merged, decisions: readonly CheckedDesignDecision[], github: NonNullable<typeof options.github>, signal: AbortSignal): Promise<VerifyOutcome> {
    const names = github.names(), repositories = names.linkOf(pull.repository)?.names ?? [pull.repository];
    const readings = repositories.map(repository => options.candidates.get({ ...pull, repository }, []));
    if (!readings.every(rows => rows !== undefined)) return { kind: "retry" };
    const candidates = readings.flat().filter(c => Date.parse(c.readAt) < Date.parse(pull.mergedAt) && decisions.some(d => inRevision(d, c)));
    if (!candidates.length) return { kind: "verified", matches: [] };
    const repository = names.present(pull.repository), [owner, name] = repository.split("/") as [string, string];
    const source = github.freshSource(owner, signal, "readiness-background");
    const head = await readPullHead(source, owner, name, pull.number, false, true);
    const mergedHead = head.kind === "read" ? head.value.head.toLowerCase() : undefined;
    if (signal.aborted || head.kind !== "read" || head.value.state !== "MERGED" || mergedHead !== pull.head) return { kind: "retry" };
    const { titleBodyDigest, base, baseTip } = head.value;
    const comparison = await pullDiff(source, repository, mergedHead, baseTip);
    if (comparison === undefined || comparison.lines.kind !== "read" || comparison.fileCount === undefined || baseTip === undefined) return { kind: "retry" };
    const subject = { kind: "merge", repository: pull.repository, number: pull.number, commit: mergedHead, targetBranch: base } as const, mergedMs = Date.parse(pull.mergedAt);
    const lifted = repositories.flatMap(repo => options.lifts({ ...subject, repository: repo })).filter(l => Date.parse(l.at) <= mergedMs && (l.takenBack === undefined || Date.parse(l.takenBack.at) > mergedMs));
    const latest = new Map(candidates.filter(c => c.branch === base && c.textHash === titleBodyDigest && comparison.mergeBase === c.mergeBase)
      .sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt)).map(c => [c.decisionId, c]));
    const matches = [...latest.values()].filter(c => options.models(options.authors(pull), c.models) && !lifted.some(l => l.reasons.some(({ reason }) => reason.kind === "design-decision" && reason.decisionId === c.decisionId)));
    if (!matches.length) return { kind: "verified", matches: [] };
    const deliveryKey = `${repository}#${pull.number}:${mergedHead}:${pull.merge}:${comparison.mergeBase}`;
    if (unreadablePulls.has(deliveryKey)) return { kind: "unreadable" };
    const delivered = await options.delivery(repository, { head: mergedHead, merge: pull.merge }, comparison.mergeBase, comparison.fileCount, signal);
    if (delivered === "verified") return { kind: "verified", matches };
    if (delivered === "mismatch") return { kind: "mismatch", candidates: matches };
    if (delivered === "unreadable") { rememberUnreadable(deliveryKey); return { kind: "unreadable" }; }
    return { kind: "retry" };
  }
  async function reconcileTicket(key: string, decisions: readonly CheckedDesignDecision[], found: Omit<Inventory, "mismatches"> | undefined, github: NonNullable<typeof options.github>, signal: AbortSignal): Promise<"done" | "retry" | "unreadable"> {
    if (found === undefined || signal.aborted) { inventories.delete(key); return "retry"; }
    inventories.delete(key);
    const mismatches = new Set<string>();
    let unreadable = false;
    for (const pull of found.pulls) {
      if (options.held() || signal.aborted || !found.current()) return "retry";
      const missing = use(open, db => { const has = db.prepare(selectsProof); return decisions.filter(d => has.get(...select(d, key, found.issue, pull)) === undefined); });
      if (missing.length === 0) continue;
      const outcome = await verify(pull, missing, github, signal);
      if (outcome.kind === "retry" || options.held() || signal.aborted || !found.current()) return "retry";
      if (outcome.kind === "unreadable") { unreadable = true; continue; }
      if (outcome.kind === "mismatch") { for (const c of outcome.candidates) mismatches.add(mismatchKey(c.decisionId, c.revision, c.decisionHash, pull)); continue; }
      const live = options.decisions();
      if (live.kind !== "read") return "retry";
      saveProofs(key, found.issue, pull, outcome.matches, live.decisions);
    }
    if (unreadable) return "unreadable";
    if (!signal.aborted && !options.held() && found.current()) inventories.set(key, { ...found, mismatches });
    return "done";
  }
  async function reconcileGroup(group: string[], reader: Reader, decisions: readonly CheckedDesignDecision[], choose: Choose, github: NonNullable<typeof options.github>, shutdown: AbortSignal) {
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(DESIGN_DECISION_TICKET_LIMIT_MS)]), start = now();
    const { reads } = await reader.readDecisionTicketStates(group, signal);
    const issues = new Map(group.flatMap(key => { const a = reads.get(key); return a?.kind === "read" && (a.state === "completed" || a.state === "canceled") && a.issueId ? [[key, { issue: a.issueId, canceled: a.state === "canceled" }]] : []; }));
    const links: ReadonlyMap<string, NonNullable<ReturnType<LinkReads["get"]>>> = signal.aborted || !issues.size ? new Map()
      : await reader.readLinks([...new Set([...issues.values()].map(({ issue }) => issue))], signal, true, LINK_REQUEST_LIMIT);
    const refs = new Map([...links.values()].flatMap(link => link.outcome === "read" ? link.snapshot.links.map(({ prRef }) => [refKey(prRef), prRef] as const) : []));
    const gitSignal = AbortSignal.any([shutdown, AbortSignal.timeout(DESIGN_DECISION_TICKET_LIMIT_MS)]);
    const merges: MergeResults = gitSignal.aborted || !refs.size ? new Map() : (await github.readMerges([...refs.values()], gitSignal)).reads;
    for (const key of group) {
      const current = () => { const choice = choose(teamOf(key)); return "reader" in choice && choice.reader === reader; };
      const ticket = issues.get(key), link = ticket && links.get(ticket.issue);
      const delayed = signal.aborted || gitSignal.aborted || (link?.outcome === "failed" && link.failure === "request-budget");
      attempts.set(key, start);
      if (delayed) deferred.add(key); else deferred.delete(key);
      if (shutdown.aborted) return;
      if (delayed && ticket && link?.outcome === "read" && inventories.get(key)?.current()) continue;
      const found = ticket && !delayed ? inventory(ticket.issue, ticket.canceled, link, current, merges) : undefined;
      const proofSignal = AbortSignal.any([shutdown, AbortSignal.timeout(DESIGN_DECISION_TICKET_LIMIT_MS)]);
      const outcome = await reconcileTicket(key, decisions.filter(({ entry }) => entry.tickets.includes(key)), found, github, proofSignal)
        .catch(error => { inventories.delete(key); options.diagnostics(error); return "retry" as const; });
      if (proofSignal.aborted || outcome === "retry") deferred.add(key);
    }
  }
  async function reconcile(choose: Choose, shutdown: AbortSignal) {
    const github = options.github;
    if (options.held()) { unreadablePulls.clear(); return; }
    if (running || shutdown.aborted || github === undefined) return;
    running = true;
    try {
      const current = options.decisions();
      if (current.kind !== "read") { inventories.clear(); attempts.clear(); deferred.clear(); unreadablePulls.clear(); return; }
      const keys = new Set(current.decisions.flatMap(({ entry }) => entry.tickets));
      for (const key of inventories.keys()) if (!keys.has(key)) inventories.delete(key);
      for (const key of attempts.keys()) if (!keys.has(key)) { attempts.delete(key); deferred.delete(key); }
      const attemptedAt = (key: string) => attempts.get(key) ?? -Infinity;
      const due = [...keys].filter(key => now() - attemptedAt(key) >= OPEN_LINKS_INTERVAL_MS / 2)
        .sort((l, r) => attemptedAt(l) - attemptedAt(r) || Number(deferred.has(r)) - Number(deferred.has(l)));
      const readers = due.flatMap(key => { const c = choose(teamOf(key)); return "reader" in c && "readDecisionTicketStates" in c.reader && "readLinks" in c.reader ? [{ key, reader: c.reader }] : []; });
      const reader = readers[0]?.reader as Reader | undefined;
      if (reader !== undefined) await reconcileGroup(readers.filter(e => e.reader === reader).slice(0, LIGHT_BATCH).map(({ key }) => key), reader, current.decisions, choose, github, shutdown);
    } catch (error) { inventories.clear(); options.diagnostics(error); }
    finally { running = false; }
  }
  return { status, reconcile };
}
