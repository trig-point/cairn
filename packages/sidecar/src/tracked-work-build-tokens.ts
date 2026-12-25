import { SUPPORTED_AGENT_KINDS } from "@cairn/contract";
import { MAX_SESSION_TOKENS_SESSIONS, MAX_SESSION_TOKENS_SPANS, type SessionTokens, type SessionTokensQuery, type UplinkActionName } from "@cairn/contract/fleet";
import { BUILD_SESSION_GAPS, type BuildSession, type BuildSessionGap, type Observation, type StoredSnapshot } from "@cairn/contract/tracked-work";
import { BUILD_TOKEN_GAPS, NUMBER_MIN_DURATIONS, type BuildTokenGap, type BuildTokenRow, type BuildTokens } from "@cairn/contract/tracked-work-page";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { SessionTicketRow, SessionTicketStore } from "./session-ticket-store.ts";
import { BUILD_TOKENS_DEADLINE_MS, BUILD_TOKENS_FINAL_AFTER_MS, BUILD_TOKENS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { pullKey, tokenMedian, unmeasuredState, type MergedPull, type MergedWindow } from "./tracked-work-review-tokens.ts";

type BuildSnapshot = StoredSnapshot<"build-tokens">;
type BuildPull = BuildSnapshot["pullRequests"][number];
type BuildRead = Observation<"build-tokens">;
type Span = [from: number, to: number];

/** One request to one machine: its answers in the asked order, or why it has none. `off` means that nothing was sent. */
export type AskSessionTokens = (nodeId: string, sessions: readonly SessionTokensQuery[]) => Promise<readonly SessionTokens[] | "off" | "failed">;
export type BuildTokenSources = Readonly<{ sessions: Pick<SessionTicketStore, "forTickets" | "forSession">; ask: AskSessionTokens }>;

/** Asks over the machine's own connector, like the reads of a permission switch. */
export function sessionTokensAsker({ authority, capabilitiesFor }: Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">; capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
}>): AskSessionTokens {
  return async (nodeId, sessions) => {
    if (!(capabilitiesFor(nodeId) ?? []).includes("agent.sessions.tokens")) return "off";
    // A read holds no lease, so the caller carries no owner and never raises the fence.
    const caller = { sessionKey: { nodeId, sessionId: "tracked-work.build-tokens" }, ownerId: "tracked-work.build-tokens", epoch: 0 };
    const outcome = authority.dispatch(nodeId, caller, "agent.sessions.tokens", { sessions }, { deadline: Deadline.after(BUILD_TOKENS_DEADLINE_MS, monotonicNowMs), mutation: false });
    if (outcome.kind === "refused") return "off";
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok" && settlement.result.sessions.length === sessions.length ? settlement.result.sessions : "failed";
  };
}

/** What is left of a span outside the ones already taken. */
const outside = (span: Span, taken: readonly Span[]): Span[] => taken.reduce<Span[]>((left, [from, to]) => left.flatMap(([start, end]): Span[] =>
  to <= start || from >= end ? [[start, end]] : [[start, Math.min(from, end)], [Math.max(to, start), end]]).filter(([start, end]) => start < end), [span]);

/** In time order, with those that touch made one, since a machine refuses spans that overlap or go back. */
function joined(spans: readonly Span[]): Span[] {
  const result: Span[] = [];
  for (const [from, to] of [...spans].sort(([first], [second]) => first - second)) {
    const last = result.at(-1);
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else result.push([from, to]);
  }
  return result;
}

/** The sessions of one ticket up to the merge, from its rows in the order of the table, which holds also after a clock went back. */
function sessionsUpTo(mergedAt: number, rows: readonly SessionTicketRow[], hadUnknownTime: (sessionId: string) => boolean): BuildSession[] {
  const held = rows.filter(({ firstSeenMs }) => firstSeenMs < mergedAt);
  const session = (nodeId: string, agentKind: string | null, sessionId: string | null, spans: Span[], gap: BuildSessionGap | null, unknownTime = false): BuildSession =>
    ({ nodeId, agentKind, sessionId, spans, counts: null, gap, unknownTime, final: false, askedAt: null });
  const unnamed = new Map(held.filter(({ sessionId }) => sessionId === null).map((row) => [JSON.stringify([row.nodeId, row.name]), row]));
  const named = Map.groupBy(held.filter(({ sessionId }) => sessionId !== null), ({ sessionId }) => sessionId!);
  return [...[...unnamed.values()].map(({ nodeId, agentKind }) => session(nodeId, agentKind, null, [], "no-session-id")), ...[...named].flatMap(([sessionId, own]) => {
    const unknownTime = hadUnknownTime(sessionId);
    const agentKind = own.findLast((row) => row.agentKind !== null)?.agentKind ?? null;
    const taken: Span[] = [];
    const byNode = new Map<string, Span[]>();
    for (const { nodeId, firstSeenMs, lastSeenMs } of own) {
      // A moved session's file holds its earlier time too, so a time that one machine is asked for is never asked of another.
      const left = lastSeenMs > firstSeenMs ? outside([firstSeenMs, Math.min(lastSeenMs, mergedAt)], taken) : [];
      taken.push(...left);
      byNode.set(nodeId, [...byNode.get(nodeId) ?? [], ...left]);
    }
    if (taken.length === 0) return [session(own[0]!.nodeId, agentKind, sessionId, [], "seen-once", unknownTime)];
    return [...byNode].flatMap(([nodeId, spans]) => {
      const inOrder = joined(spans);
      return Array.from({ length: Math.ceil(inOrder.length / MAX_SESSION_TOKENS_SPANS) }, (_slot, index) =>
        session(nodeId, agentKind, sessionId, inOrder.slice(index * MAX_SESSION_TOKENS_SPANS, (index + 1) * MAX_SESSION_TOKENS_SPANS), null, unknownTime));
    });
  })];
}

/** Takes over what is known. An answer for other spans still counts, but no longer as the whole. */
function withAnswers(sessions: readonly BuildSession[], before: readonly BuildSession[]): BuildSession[] {
  const partOf = (all: readonly BuildSession[]) => {
    const parts = new Map<string, number>();
    return all.map((entry) => {
      const name = JSON.stringify([entry.nodeId, entry.sessionId]);
      const part = parts.get(name) ?? 0;
      parts.set(name, part + 1);
      return [`${name}${part}`, entry] as const;
    });
  };
  const known = new Map(partOf(before));
  return partOf(sessions).map(([name, entry]) => {
    const last = known.get(name);
    if (last === undefined || entry.spans.length === 0) return entry;
    const same = JSON.stringify(last.spans) === JSON.stringify(entry.spans);
    return { ...entry, counts: last.counts, askedAt: last.askedAt, final: same && last.final, gap: same || last.counts === null ? last.gap : last.gap ?? "partial" };
  });
}

/** Each merged pull request with one ticket and that ticket's sessions, with the answers known so far; null when the session table cannot be read. */
export function buildSessionsOf(merged: readonly MergedPull[], keysOf: (ticket: Extract<MergedPull["ticket"], { key: string }>) => readonly string[], { sessions }: BuildTokenSources, before: BuildSnapshot | null): BuildPull[] | null {
  const known = new Map(before?.pullRequests.map((pull) => [pullKey(pull), pull]));
  const pullOf = new Map(merged.flatMap((pull) => "gap" in pull.ticket ? [] : keysOf(pull.ticket).map((key) => [key.toUpperCase(), pullKey(pull)] as const)));
  const rows = sessions.forTickets([...pullOf.keys()]);
  if (rows.kind === "unavailable") return null;
  const byPull = Map.groupBy(rows.rows, ({ reading }) => reading.kind === "ticket" ? pullOf.get(reading.key) : undefined);
  const pulls: BuildPull[] = [];
  for (const { repository, number, mergedAt, ticket } of merged) {
    const key = pullKey({ repository, number });
    const last = known.get(key);
    // A doubt about the ticket can pass, so the answers stay stored while it lasts.
    if ("gap" in ticket || mergedAt === null) {
      if (last !== undefined) pulls.push(last);
      continue;
    }
    const mergedMs = Date.parse(mergedAt);
    let readable = true;
    const found = sessionsUpTo(mergedMs, byPull.get(key) ?? [], (sessionId) => {
      const all = sessions.forSession(sessionId);
      readable &&= all.kind === "read";
      return all.kind === "read" && all.rows.some(({ reading, firstSeenMs, lastSeenMs }) => reading.kind === "unknown" && firstSeenMs < mergedMs && lastSeenMs > firstSeenMs);
    });
    if (!readable) return null;
    pulls.push({ repository, number, sessions: withAnswers(found, last?.sessions ?? []) });
  }
  return pulls;
}

const isAskable = (kind: string | null): kind is SessionTokensQuery["kind"] => (SUPPORTED_AGENT_KINDS as readonly (string | null)[]).includes(kind);

function answered(session: BuildSession, answer: SessionTokens | "off" | "failed", askedAt: string): BuildSession {
  if (answer === "off") return { ...session, gap: "machine-off" };
  if (answer === "failed") return { ...session, gap: "not-reached", askedAt };
  if (answer.state === "not-counted") return { ...session, gap: answer.reason, askedAt };
  const { newInput, cachedInput, output, partial } = answer;
  return { ...session, counts: { newInput, cachedInput, output }, gap: partial === true ? "partial" : null, askedAt,
    final: partial !== true && Date.parse(askedAt) - session.spans.at(-1)![1] >= BUILD_TOKENS_FINAL_AFTER_MS };
}

/**
 * Asks about every session that is due, each machine on its own and one request after the other. After a request
 * without an answer the rest of that machine waits for the next read, so a silent one delays the others only once.
 */
export async function askBuildSessions(pulls: readonly BuildPull[], ask: AskSessionTokens, now: () => Date, signal: AbortSignal, diagnostics: (message: unknown) => void): Promise<BuildSnapshot> {
  const at = now().getTime();
  const answers = new Map<BuildSession, BuildSession>();
  const due: (readonly [BuildSession, SessionTokensQuery])[] = [];
  for (const session of pulls.flatMap(({ sessions }) => sessions)) {
    const { agentKind: kind, sessionId, spans, final, askedAt } = session;
    if (final || sessionId === null || spans.length === 0 || (askedAt !== null && at - Date.parse(askedAt) < BUILD_TOKENS_INTERVAL_MS)) continue;
    if (isAskable(kind)) due.push([session, { kind, sessionId, spans: spans.map(([from, to]) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })) }]);
    else answers.set(session, { ...session, gap: "no-reader" });
  }
  await Promise.all([...Map.groupBy(due, ([{ nodeId }]) => nodeId)].map(async ([nodeId, wanted]) => {
    for (let start = 0; start < wanted.length && !signal.aborted; start += MAX_SESSION_TOKENS_SESSIONS) {
      const batch = wanted.slice(start, start + MAX_SESSION_TOKENS_SESSIONS);
      const askedAt = now().toISOString();
      const answer = await ask(nodeId, batch.map(([, query]) => query)).catch((error: unknown) => {
        diagnostics(error);
        return "failed" as const;
      });
      for (const [index, [session]] of batch.entries()) answers.set(session, answered(session, typeof answer === "string" ? answer : answer[index]!, askedAt));
      if (answer === "failed") break;
    }
  }));
  return { pullRequests: pulls.map((pull) => ({ ...pull, sessions: pull.sessions.map((session) => answers.get(session) ?? session) })) };
}

const confirmedBuild = (read: BuildRead | undefined) => read !== undefined && "latest" in read && read.confirmed?.outcome === "read" ? read.confirmed : null;

const NO_COUNTS = { newInput: null, cachedInput: null, output: null };
type Session = Readonly<{ gap: BuildSessionGap | null }>;
type Row = Readonly<{ row: BuildTokenRow; sessions: readonly Session[] }>;

function rowOf({ ticket, mergedAt }: MergedPull, stored: BuildPull | undefined): Row {
  const none = (gap: BuildTokenGap): Row => ({ row: { gap, sessions: 0, inFull: 0, notInFull: [], ...NO_COUNTS }, sessions: [] });
  if ("gap" in ticket) return none(ticket.gap);
  if (mergedAt === null) return none("merge-time-not-known");
  if (stored === undefined) return none("not-read");
  if (stored.sessions.length === 0) return none("no-session");
  // A moved session has an entry for each machine and is still one session.
  const sessions = [...Map.groupBy(stored.sessions, (entry) => entry.sessionId ?? entry).values()].map((parts): Session => ({
    gap: parts.find(({ gap }) => gap !== null)?.gap ?? (parts.some(({ counts }) => counts === null) ? "not-reached" : parts.some(({ unknownTime }) => unknownTime) ? "ticket-unknown" : null) }));
  const counts = stored.sessions.flatMap((entry) => entry.counts ?? []);
  const sum = (key: "newInput" | "cachedInput" | "output") => counts.reduce((total, entry) => total + entry[key], 0);
  const gaps = new Set(sessions.map(({ gap }) => gap));
  return { sessions, row: { gap: counts.length === 0 ? "no-counts" : null, sessions: sessions.length, inFull: sessions.filter(({ gap }) => gap === null).length,
    notInFull: BUILD_SESSION_GAPS.filter((gap) => gaps.has(gap)),
    ...(counts.length === 0 ? NO_COUNTS : { newInput: sum("newInput"), cachedInput: sum("cachedInput"), output: sum("output") }) } };
}

function rowReader(read: BuildRead | undefined): (pull: MergedPull) => Row {
  const stored = new Map(confirmedBuild(read)?.snapshot.pullRequests.map((pull) => [pullKey(pull), pull]));
  return (pull) => rowOf(pull, stored.get(pullKey(pull)));
}

/** Gives the build counts of one merged pull request for the list, or undefined before the machines were ever asked. */
export function buildRowReader(read: BuildRead | undefined): (pull: MergedPull) => BuildTokenRow | undefined {
  if (read === undefined || !("latest" in read)) return () => undefined;
  const rowFor = rowReader(read);
  return (pull) => rowFor(pull).row;
}

/** What the build sessions of the window's merged pull requests took, from the stored answers only. Undefined before the machines were ever asked. */
export function buildTokensOf(read: BuildRead | undefined, { merged, noAccess: mergeNoAccess, notRead: mergeNotRead, incomplete: mergesIncomplete }: MergedWindow, now: number): BuildTokens | undefined {
  if (read === undefined || !("latest" in read)) return undefined;
  const last = confirmedBuild(read);
  const rows = merged.map(rowReader(read));
  const pulls = Map.groupBy(rows, ({ row }) => row.gap);
  const sessions = Map.groupBy(rows.flatMap((entry) => entry.sessions), ({ gap }) => gap);
  const measured = (pulls.get(null) ?? []).map(({ row }) => row);
  const notRead = pulls.get("not-read")?.length ?? 0;
  const old = last === null || now - Date.parse(last.startedAt) > 2 * BUILD_TOKENS_INTERVAL_MS;
  const total = rows.length;
  const shared = { measured: measured.length, total,
    leftOut: BUILD_TOKEN_GAPS.flatMap((gap) => { const left = pulls.get(gap); return left === undefined ? [] : [{ gap, pullRequests: left.length }]; }),
    sessions: rows.reduce((sum, { row }) => sum + row.sessions, 0), inFull: sessions.get(null)?.length ?? 0,
    notInFull: BUILD_SESSION_GAPS.flatMap((gap) => { const left = sessions.get(gap); return left === undefined ? [] : [{ gap, sessions: left.length }]; }),
    mergeNoAccess, mergeNotRead, incomplete: mergesIncomplete || (total > 0 && (old || read.latest.outcome === "failed" || notRead > 0 || pulls.has("links-not-read"))), readAt: total === 0 ? null : last?.readAt ?? null };
  if (measured.length < NUMBER_MIN_DURATIONS) return { state: unmeasuredState(shared, notRead), ...shared };
  const atLeast = measured.some((row) => row.inFull < row.sessions);
  return { state: "measured", newInput: tokenMedian(measured, "newInput", atLeast), cachedInput: tokenMedian(measured, "cachedInput", atLeast), output: tokenMedian(measured, "output", atLeast), ...shared };
}
