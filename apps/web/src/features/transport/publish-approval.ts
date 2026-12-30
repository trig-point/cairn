import { PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, PERSON_CHECK_REFUSED, PERSON_CHECK_UNCHANGED, SWITCH_CORPUS_APPROVAL, type CorpusApprovalMessage, type CorpusApprovalResultMessage, type ServerMessage } from "@cairn/contract";
import type { confirmPerson } from "../person-check/index.ts";
import { createClientRequestId } from "./hello.ts";

type Target = { nodeId: string; controlEpoch: string };
type Policy = { rootId: string; approvalRequired: boolean; unproved?: string };

export type PublishApprovalReading = { notice?: string } & (
  | { kind: "unavailable" | "loading" | "failed" | "sign-in"; approvalRequired: true; reason?: string }
  | ({ kind: "ready" | "saving" } & Policy));

export const unavailablePublishApproval: PublishApprovalReading = { kind: "unavailable", approvalRequired: true };

export interface PublishApprovalControl {
  activate: () => () => void;
  read: () => PublishApprovalReading;
  subscribe: (listener: () => void) => () => void;
  save: (approvalRequired: boolean, confirm?: typeof confirmPerson) => void;
  refresh: () => void;
}

const stoppedNotice = (enrolled: boolean | undefined) => enrolled ? PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED : PERSON_CHECK_UNCHANGED;

const replyTimeoutMs = 35_000;

function readingOf(result: CorpusApprovalResultMessage["result"]): PublishApprovalReading {
  if (result.outcome === "state") {
    const { rootId, approvalRequired, unproved } = result;
    return { kind: "ready", rootId, approvalRequired, ...(unproved === undefined ? {} : { unproved }) };
  }
  if (result.outcome === "operator-session-required") return { kind: "sign-in", approvalRequired: true };
  const reason = "reason" in result ? result.reason : undefined;
  return { kind: "failed", approvalRequired: true, ...(reason === undefined ? {} : { reason }) };
}

export function createPublishApproval(send: (payload: string) => boolean) {
  const listeners = new Set<() => void>();
  let reading: PublishApprovalReading = unavailablePublishApproval;
  let target: Target | undefined;
  let active = false;
  let saveToken = 0;
  let readingVersion = 0;
  let staleNotice: string | undefined;
  let pending: { requestId: string; op: "read" | "save"; next: PublishApprovalReading; enrolled?: boolean; timer: ReturnType<typeof setTimeout> } | undefined;

  function publish(next: PublishApprovalReading): void {
    readingVersion += 1;
    reading = staleNotice === undefined ? next : { ...next, notice: staleNotice };
    listeners.forEach(listener => listener());
  }

  function clearPending(): void {
    clearTimeout(pending?.timer);
    pending = undefined;
  }

  function refresh(): void {
    if (!active || target === undefined || pending !== undefined) return;
    issue({ op: "read" }, { kind: "loading", approvalRequired: true });
  }

  function issue(request: CorpusApprovalMessage["request"], next: PublishApprovalReading, enrolled = false): void {
    if (target === undefined) return;
    const requestId = createClientRequestId("publish-approval");
    const message: CorpusApprovalMessage = { type: "corpus.approval", requestId, ...target, request };
    const timer = setTimeout(() => {
      clearPending();
      if (!active) return;
      if (request.op === "save") refresh();
      else publish({ kind: "failed", approvalRequired: true });
    }, replyTimeoutMs);
    pending = { requestId, op: request.op, timer, next, enrolled };
    publish(next);
    try {
      if (send(JSON.stringify(message))) return;
    } catch {
      // The socket can close between admission and send.
    }
    clearPending();
    publish({ kind: "failed", approvalRequired: true });
  }

  const control: PublishApprovalControl = {
    activate() {
      active = true;
      refresh();
      return () => {
        active = false;
        saveToken += 1;
        staleNotice = undefined;
        publish(unavailablePublishApproval);
      };
    },
    read: () => reading,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    save(approvalRequired, confirm) {
      if (target === undefined || reading.kind !== "ready" || approvalRequired === reading.approvalRequired) return;
      staleNotice = undefined;
      const token = ++saveToken;
      const previous = reading;
      const current = target;
      const fields = { rootId: previous.rootId, approvalRequired, saveId: globalThis.crypto.randomUUID() };
      const saving = { kind: "saving", rootId: previous.rootId, approvalRequired: previous.approvalRequired,
        ...(previous.unproved === undefined ? {} : { unproved: previous.unproved }) } as const;
      if (confirm === undefined) { issue({ op: "save", ...fields }, saving); return; }
      const version = readingVersion + 1;
      publish(saving);
      const text = approvalRequired ? "Confirm requiring approval for agent documents." : "Confirm publishing agent documents without approval.";
      const { nodeId, controlEpoch } = current;
      const { rootId, saveId } = fields;
      void confirm(text, SWITCH_CORPUS_APPROVAL, { nodeId, controlEpoch, rootId, saveId, approvalRequired }).then(result => {
        if (!active || token !== saveToken) return;
        if (readingVersion !== version) {
          staleNotice = result.kind === "cancelled" ? result.notice : stoppedNotice(result.enrolled);
          publish(reading);
          return;
        }
        if (result.kind === "cancelled") publish({ ...previous, notice: result.notice });
        else issue({ op: "save", ...fields, ...(result.proof === undefined ? {} : { personProof: result.proof }) },
          result.notice === undefined ? saving : { ...saving, notice: result.notice }, result.enrolled);
      }, (error: unknown) => {
        console.warn("Could not confirm corpus approval", error);
        if (token === saveToken && readingVersion === version) publish({ ...previous, notice: PERSON_CHECK_UNCHANGED });
      });
    },
    refresh,
  };

  function receive(message: ServerMessage): boolean {
    if (message.type === "error") {
      if (pending === undefined || message.requestId !== pending.requestId) return false;
      const { op } = pending;
      clearPending();
      if (!active) return true;
      if (op === "save") refresh();
      else publish({ kind: "failed", approvalRequired: true });
      return true;
    }
    if (message.type !== "corpus.approval.result") return false;
    if (target === undefined || message.nodeId !== target.nodeId || message.controlEpoch !== target.controlEpoch
      || pending === undefined || message.requestId !== pending.requestId) return true;
    const { op, next, enrolled } = pending;
    clearPending();
    if (!active) return true;
    const { result } = message;
    if (op === "save" && result.outcome === "unknown") refresh();
    else if (op === "save" && next.kind === "saving" && result.outcome === "refused" && result.reason === PERSON_CHECK_REFUSED) {
      publish({ ...next, kind: "ready", notice: stoppedNotice(enrolled) });
    } else if (next.notice !== undefined) publish({ ...readingOf(result), notice: next.notice });
    else publish(readingOf(result));
    return true;
  }

  return {
    control,
    receive,
    observe(next: Target | undefined) {
      if (target?.nodeId === next?.nodeId && target?.controlEpoch === next?.controlEpoch) return;
      clearPending();
      staleNotice = undefined;
      target = next;
      if (next === undefined) publish(unavailablePublishApproval);
      else refresh();
    },
    disconnect() {
      saveToken += 1;
      staleNotice = undefined;
      clearPending();
      target = undefined;
      publish(unavailablePublishApproval);
    },
  };
}
