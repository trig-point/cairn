import type { CorpusApprovalMessage, ServerMessage } from "@cairn/contract";

type CorpusApprovalResultMessage = Extract<ServerMessage, { type: "corpus.approval.result" }>;
import { createClientRequestId } from "./hello.ts";

type Target = { nodeId: string; controlEpoch: string };
type Policy = { rootId: string; approvalRequired: boolean; unproved?: string };

export type PublishApprovalReading =
  | { kind: "unavailable" | "loading" | "failed" | "sign-in"; approvalRequired: true; reason?: string }
  | ({ kind: "ready" | "saving" } & Policy);

export const unavailablePublishApproval: PublishApprovalReading = { kind: "unavailable", approvalRequired: true };

export interface PublishApprovalControl {
  activate: () => () => void;
  read: () => PublishApprovalReading;
  subscribe: (listener: () => void) => () => void;
  save: (approvalRequired: boolean) => void;
  refresh: () => void;
}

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
  let pending: { requestId: string; op: "read" | "save"; timer: ReturnType<typeof setTimeout> } | undefined;

  function publish(next: PublishApprovalReading): void {
    reading = next;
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

  function issue(request: CorpusApprovalMessage["request"], next: PublishApprovalReading): void {
    if (target === undefined) return;
    const requestId = createClientRequestId("publish-approval");
    const message: CorpusApprovalMessage = { type: "corpus.approval", requestId, ...target, request };
    const timer = setTimeout(() => {
      clearPending();
      if (!active) return;
      if (request.op === "save") refresh();
      else publish({ kind: "failed", approvalRequired: true });
    }, replyTimeoutMs);
    pending = { requestId, op: request.op, timer };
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
        publish(unavailablePublishApproval);
      };
    },
    read: () => reading,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    save(approvalRequired) {
      if (reading.kind !== "ready" || approvalRequired === reading.approvalRequired) return;
      const { rootId } = reading;
      issue({ op: "save", rootId, approvalRequired, saveId: globalThis.crypto.randomUUID() }, { kind: "saving", rootId, approvalRequired: reading.approvalRequired });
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
    const { op } = pending;
    clearPending();
    if (!active) return true;
    const { result } = message;
    if (op === "save" && result.outcome === "unknown") refresh();
    else publish(readingOf(result));
    return true;
  }

  return {
    control,
    receive,
    observe(next: Target | undefined) {
      if (target?.nodeId === next?.nodeId && target?.controlEpoch === next?.controlEpoch) return;
      clearPending();
      target = next;
      if (next === undefined) publish(unavailablePublishApproval);
      else refresh();
    },
    disconnect() {
      clearPending();
      target = undefined;
      publish(unavailablePublishApproval);
    },
  };
}
