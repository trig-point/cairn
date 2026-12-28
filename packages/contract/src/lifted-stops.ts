/** Why a ticket's start is held, as the host reads it. Each one that holds has an identity or says it has none. */
export type StartReason = Readonly<{ holds: boolean }> & (
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket?: string | undefined }>
  | Readonly<{ kind: "wait"; words: string; where: "plan"; repository: string; change: string; task: string }>
  | Readonly<{ kind: "wait"; words: string; where: "description" }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId?: string | undefined; ticket: string }>
  | Readonly<{ kind: "finished" }>);

/** What a lift covers. Never display text or a time, so the same reason read again is the same one. */
export type StopReason =
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket: string | null }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId: string }>
  | Readonly<{ kind: "wait"; where: "plan"; repository: string; change: string; task: string; words: string }>
  | Readonly<{ kind: "wait"; where: "description"; words: string }>
  | Readonly<{ kind: "design-decision"; decisionId: string; line: string }>;

/** What is held. The half for commits joins here. */
export type StopSubject = Readonly<{ kind: "start"; connectionId: string; issueId: string }>;

/** Undefined for what nobody can lift: a finished ticket holds nothing, and a blocker known only by its key can't be told apart. */
export function stopReasonOf(reason: StartReason): StopReason | undefined {
  switch (reason.kind) {
    case "plan-task":
      return { kind: "plan-task", repository: reason.repository, change: reason.change, task: reason.task, ticket: reason.ticket ?? null };
    case "blocker":
      return reason.issueId === undefined ? undefined : { kind: "blocker", connectionId: reason.connectionId, issueId: reason.issueId };
    case "wait":
      return reason.where === "description" ? { kind: "wait", where: "description", words: reason.words }
        : { kind: "wait", where: "plan", repository: reason.repository, change: reason.change, task: reason.task, words: reason.words };
    case "finished":
      return undefined;
  }
}

/** One string for each distinct reason. */
export function stopReasonKey(reason: StopReason): string {
  switch (reason.kind) {
    case "plan-task": return JSON.stringify([reason.kind, reason.repository, reason.change, reason.task, reason.ticket]);
    case "blocker": return JSON.stringify([reason.kind, reason.connectionId, reason.issueId]);
    case "wait":
      return reason.where === "description" ? JSON.stringify([reason.kind, reason.where, reason.words])
        : JSON.stringify([reason.kind, reason.where, reason.repository, reason.change, reason.task, reason.words]);
    case "design-decision": return JSON.stringify([reason.kind, reason.decisionId, reason.line.replace(/\s+/g, " ").trim()]);
  }
}

export const stopSubjectKey = ({ kind, connectionId, issueId }: StopSubject): string => JSON.stringify([kind, connectionId, issueId]);

export type CoveringLift = Readonly<{
  id: string; by: string; reasons: readonly Readonly<{ reason: StopReason }>[]; takenBack?: unknown;
}>;

/** What still holds and who lifted the rest. `lifts` are those of one subject, oldest first. */
export function reasonsLeft<Lift extends CoveringLift>(reasons: readonly StartReason[], lifts: readonly Lift[]):
  Readonly<{ left: StartReason[]; lifted: Readonly<{ reason: StartReason; lift: Lift }>[] }> {
  const covering = new Map<string, Lift>();
  for (const lift of lifts) {
    if (lift.takenBack !== undefined) continue;
    for (const { reason } of lift.reasons) covering.set(stopReasonKey(reason), lift);
  }
  const left: StartReason[] = [];
  const lifted: { reason: StartReason; lift: Lift }[] = [];
  for (const reason of reasons) {
    const identity = stopReasonOf(reason);
    const lift = identity === undefined ? undefined : covering.get(stopReasonKey(identity));
    if (lift === undefined) left.push(reason);
    else lifted.push({ reason, lift });
  }
  return { left, lifted };
}
