import { createHash } from "node:crypto";
import { DESIGN_DECISION_NOTICES_SUFFIX } from "@cairn/contract/host-state-list";
import { normalizeTicketKey, type WorkflowCategory } from "@cairn/contract/tracked-work";
import { openWalStore } from "./director-inbox.ts";
import type { readDesignDecisionsInForce } from "./design-decision-store.ts";
import type { chooseTicketConnection } from "./linear-ticket-lookup.ts";
import type { NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import type { LinearDriver } from "./tracked-work-linear.ts";
import { isOpen } from "./tracked-work-state.ts";
import type { CrewNoticeResult, CrewNoticeSubject } from "./crew-notice.ts";

type States = Map<string, WorkflowCategory | "not-found">;
type Wanted = Readonly<{ hash: string; kind: "send" | "wait" }>;
type Choose = (team: string) => ReturnType<typeof chooseTicketConnection>;
type ReadStates = Pick<LinearDriver, "readDecisionTicketStates">;
const schema = "CREATE TABLE IF NOT EXISTS notices (decision_id TEXT NOT NULL, tickets_hash TEXT NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('written', 'possibly-written')), PRIMARY KEY (decision_id, tickets_hash)) STRICT";
const ticketsHash = (keys: readonly string[]) => createHash("sha256").update(JSON.stringify([...new Set(keys)].sort())).digest("hex");

async function readStates(keys: readonly string[], choose: Choose, signal: AbortSignal): Promise<States> {
  const groups = new Map<ReadStates, string[]>();
  const readerFor = (key: string) => {
    const choice = choose(key.slice(0, key.lastIndexOf("-")));
    if ("reader" in choice && "readDecisionTicketStates" in choice.reader) return choice.reader as ReadStates;
    return undefined;
  };
  for (const key of new Set(keys)) {
    if (normalizeTicketKey(key) !== key) continue;
    const reader = readerFor(key);
    if (reader !== undefined) {
      const group = groups.get(reader) ?? [];
      group.push(key);
      groups.set(reader, group);
    }
  }
  const states: States = new Map();
  await Promise.all([...groups].map(async ([reader, group]) => {
    const { reads } = await reader.readDecisionTicketStates(group, signal);
    for (const key of group) {
      const answer = reads.get(key);
      if (answer?.kind === "read" && readerFor(key) === reader) states.set(key, answer.state);
    }
  }));
  return states;
}

export function designDecisionNotices({ statePath, decisions, recipients, reports, diagnostics }: Readonly<{
  statePath: string;
  decisions: () => ReturnType<typeof readDesignDecisionsInForce>;
  recipients: (subject: CrewNoticeSubject) => CrewNoticeResult;
  reports: Pick<ReportPrompts, "submitNotice">;
  diagnostics: (error: unknown) => void;
}>) {
  const pending = new Map<string, { id: string }>();
  const receipts = new Map<string, { id: string; hash: string; outcome: ReportOutcome }>();
  const logged = new Map<string, string>();
  let wanted = new Map<string, Wanted>(), reading = false;
  function waitForReads() {
    for (const [id, entry] of wanted) wanted.set(id, { ...entry, kind: "wait" });
  }
  function withStore<Value>(run: (db: ReturnType<typeof openWalStore>) => Value): Value {
    const db = openWalStore(statePath + DESIGN_DECISION_NOTICES_SUFFIX, "design decision notices", schema);
    try { return run(db); } finally { db.close(); }
  }
  function save(db: ReturnType<typeof openWalStore>) {
    for (const [key, { id, hash, outcome }] of receipts) {
      if (outcome === "not-written") db.prepare("DELETE FROM notices WHERE decision_id = ? AND tickets_hash = ? AND outcome = 'possibly-written'").run(id, hash);
      else db.prepare("UPDATE notices SET outcome = ? WHERE decision_id = ? AND tickets_hash = ?").run(outcome, id, hash);
      receipts.delete(key);
    }
  }
  function prune(db: ReturnType<typeof openWalStore>, active: Set<string>) {
    db.prepare("DELETE FROM notices WHERE decision_id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify([...active]));
    for (const [key, receipt] of receipts) if (!active.has(receipt.id)) receipts.delete(key);
    for (const [key, attempt] of pending) if (!active.has(attempt.id)) pending.delete(key);
    for (const id of logged.keys()) if (!active.has(id)) logged.delete(id);
  }
  function logMissing(id: string, hash: string, targets: CrewNoticeResult) {
    if (targets.crew !== undefined || targets.director !== undefined || logged.get(id) === hash) return;
    const why = targets.unread ? "crew information unreadable" : targets.unknown ? "no receiver available"
      : targets.directed ? "director unavailable" : "foreign crew unavailable";
    logged.set(id, hash); diagnostics(`Design decision ${id}: notice not sent, ${why}`);
  }
  function send(id: string, hash: string, subject: CrewNoticeSubject, audience: "crew" | "director", target: NoticeTarget,
    unknown: boolean, signal: AbortSignal) {
    const savedHash = audience === "crew" ? `${hash}:crew` : hash;
    const key = JSON.stringify([id, savedHash]), attempt = { id };
    function finish(outcome: ReportOutcome) {
      if (pending.get(key) !== attempt) return;
      pending.delete(key);
      if (outcome === "possibly-written") return;
      receipts.set(key, { id, hash: savedHash, outcome });
      try { withStore(save); } catch (error) { diagnostics(error); }
    }
    try {
      if (pending.has(key) || receipts.has(key)) return;
      if (withStore(db => db.prepare("INSERT OR IGNORE INTO notices VALUES (?, ?, 'possibly-written')").run(id, savedHash).changes) === 0) return;
      pending.set(key, attempt);
      reports.submitNotice(target, `Automated notice: nobody builds this design decision (${JSON.stringify(id)}).${unknown ? " No crew could be determined." : ""}`, {
        wanted: () => {
          try {
            const currentWanted = wanted.get(id);
            if (signal.aborted || pending.get(key) !== attempt || currentWanted?.hash !== hash) return false;
            const current = decisions();
            if (current.kind !== "read") return "wait";
            const entry = current.decisions.find(decision => decision.entry.id === id)?.entry;
            if (entry === undefined || ticketsHash(entry.tickets) !== hash || entry.node !== subject.node || entry.writtenBy !== subject.name) return false;
            const reading = recipients({ node: entry.node, name: entry.writtenBy, tickets: entry.tickets });
            if (reading.unread) return "wait";
            const pane = reading[audience];
            if (pane?.nodeId !== target.nodeId || pane.sessionId !== target.sessionId) return false;
            return currentWanted.kind === "wait" ? "wait" : true;
          } catch (error) { diagnostics(error); return "wait"; }
        },
        written: () => finish("written"),
        settled: finish,
      });
    } catch (error) { if (pending.get(key) === attempt) pending.delete(key); diagnostics(error); }
  }

  return async (choose: Choose, signal: AbortSignal) => {
    if (reading || signal.aborted) return;
    reading = true;
    try {
      const first = decisions();
      if (first.kind !== "read") { waitForReads(); return; }
      const keys = first.decisions.flatMap(({ entry }) => entry.tickets);
      const states = await readStates(keys, choose, signal);
      if (signal.aborted) return;
      const current = decisions(), next = new Map<string, Wanted>();
      if (current.kind !== "read") { waitForReads(); return; }
      const compared = new Map(first.decisions.map(({ entry }) => [entry.id, ticketsHash(entry.tickets)]));
      withStore(db => {
        prune(db, new Set(current.decisions.map(({ entry }) => entry.id)));
        save(db);
        for (const { entry: { id, tickets } } of current.decisions) {
          if (tickets.length === 0) continue;
          const hash = ticketsHash(tickets);
          if (compared.get(id) !== hash) continue;
          const answers = tickets.map(key => states.get(key));
          if (answers.some(state => state !== undefined && state !== "not-found" && isOpen(state))) {
            db.prepare("DELETE FROM notices WHERE decision_id = ?").run(id);
            for (const [key, attempt] of pending) if (attempt.id === id) pending.delete(key);
          } else if (answers.every(state => state === "canceled" || state === "not-found")) next.set(id, { hash, kind: "send" });
          else if (answers.some(state => state === undefined) && wanted.get(id)?.hash === hash) next.set(id, { hash, kind: "wait" });
        }
      });
      wanted = next;
      for (const [id, { hash, kind }] of next) {
        if (kind === "wait") continue;
        try {
          if (withStore(db => db.prepare("SELECT 1 FROM notices WHERE decision_id = ? AND tickets_hash = ? AND EXISTS (SELECT 1 FROM notices WHERE decision_id = ? AND tickets_hash = ?)").get(id, hash, id, `${hash}:crew`)) !== undefined) continue;
          const entry = current.decisions.find(decision => decision.entry.id === id)!.entry;
          const subject = { node: entry.node, name: entry.writtenBy, tickets: entry.tickets };
          const targets = recipients(subject);
          if (targets.crew !== undefined) send(id, hash, subject, "crew", targets.crew, false, signal);
          if (targets.director !== undefined && (targets.crew?.nodeId !== targets.director.nodeId || targets.crew.sessionId !== targets.director.sessionId))
            send(id, hash, subject, "director", targets.director, targets.unknown, signal);
          logMissing(id, hash, targets);
        } catch (error) { diagnostics(error); }
      }
    } catch (error) { waitForReads(); diagnostics(error); }
    finally { reading = false; }
  };
}
