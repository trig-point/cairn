import { createHash } from "node:crypto";
import { DESIGN_DECISION_NOTICES_SUFFIX } from "@cairn/contract/host-state-list";
import { normalizeTicketKey, type WorkflowCategory } from "@cairn/contract/tracked-work";
import { openWalStore } from "./director-inbox.ts";
import type { readDesignDecisionsInForce } from "./design-decision-store.ts";
import type { chooseTicketConnection } from "./linear-ticket-lookup.ts";
import type { NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import type { LinearDriver } from "./tracked-work-linear.ts";
import { isOpen } from "./tracked-work-state.ts";

type States = Map<string, WorkflowCategory | "not-found">;
type Choose = (team: string) => ReturnType<typeof chooseTicketConnection>;
type ReadStates = Pick<LinearDriver, "readDecisionTicketStates">;
const schema = "CREATE TABLE IF NOT EXISTS notices (decision_id TEXT PRIMARY KEY, tickets_hash TEXT NOT NULL) STRICT";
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

export function designDecisionNotices({ statePath, decisions, director, reports, diagnostics }: Readonly<{
  statePath: string;
  decisions: () => ReturnType<typeof readDesignDecisionsInForce>;
  director: () => NoticeTarget | undefined;
  reports: Pick<ReportPrompts, "submitNotice">;
  diagnostics: (error: unknown) => void;
}>) {
  const pending = new Map<string, { hash: string }>();
  let wanted = new Map<string, string>(), reading = false;
  function withStore<Value>(run: (db: ReturnType<typeof openWalStore>) => Value): Value {
    const db = openWalStore(statePath + DESIGN_DECISION_NOTICES_SUFFIX, "design decision notices", schema);
    try { return run(db); } finally { db.close(); }
  }
  function send(id: string, hash: string, signal: AbortSignal) {
    const target = director();
    if (target === undefined || pending.has(id)) return;
    const attempt = { hash };
    pending.set(id, attempt);
    function finish(outcome: ReportOutcome) {
      if (pending.get(id) !== attempt || outcome === "possibly-written") return;
      try {
        if (outcome === "written") withStore(db => db.prepare("INSERT OR REPLACE INTO notices VALUES (?, ?)").run(id, attempt.hash));
        pending.delete(id);
      } catch (error) { diagnostics(error); }
    }
    try {
      reports.submitNotice(target, `Automated notice: nobody builds this design decision (${JSON.stringify(id)}).`, {
        wanted: () => {
          try {
            if (signal.aborted || pending.get(id) !== attempt || wanted.get(id) !== hash) return false;
            const current = decisions(), pane = director();
            return pane?.nodeId === target.nodeId && pane.sessionId === target.sessionId && pane.occurrenceId === target.occurrenceId &&
              current.kind === "read" && current.decisions.some(({ entry }) => entry.id === id && ticketsHash(entry.tickets) === hash);
          } catch (error) { diagnostics(error); return false; }
        },
        written: () => finish("written"),
        settled: finish,
      });
    } catch (error) { pending.delete(id); diagnostics(error); }
  }

  return async (choose: Choose, signal: AbortSignal) => {
    if (reading || signal.aborted) return;
    reading = true;
    try {
      const first = decisions();
      if (first.kind !== "read") { wanted.clear(); return; }
      const keys = first.decisions.flatMap(({ entry }) => entry.tickets);
      if (keys.length === 0) { wanted.clear(); return; }
      const states = await readStates(keys, choose, signal);
      if (signal.aborted) return;
      const current = decisions(), next = new Map<string, string>();
      if (current.kind !== "read") { wanted.clear(); return; }
      const compared = new Map(first.decisions.map(({ entry }) => [entry.id, ticketsHash(entry.tickets)]));
      withStore(db => {
        for (const { entry: { id, tickets } } of current.decisions) {
          if (tickets.length === 0) continue;
          const hash = ticketsHash(tickets);
          if (compared.get(id) !== hash) continue;
          const answers = tickets.map(key => states.get(key));
          if (answers.some(state => state !== undefined && state !== "not-found" && isOpen(state))) {
            db.prepare("DELETE FROM notices WHERE decision_id = ?").run(id);
            pending.delete(id);
          } else if (answers.every(state => state === "canceled" || state === "not-found") &&
            db.prepare("SELECT 1 FROM notices WHERE decision_id = ?").get(id) === undefined) next.set(id, hash);
        }
      });
      wanted = next;
      for (const [id, hash] of next) send(id, hash, signal);
    } catch (error) { wanted.clear(); diagnostics(error); }
    finally { reading = false; }
  };
}
