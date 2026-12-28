import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles.css";

import { AgentSurface } from "../src/features/agent/components/AgentSurface.tsx";
import { promptSubmitForAgent } from "../src/app/pages/agentSend.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";

/** Mounts a live working Codex AgentSurface wired through sendPromptForAgent and SendStateStore. */
export function mountWorkingDeliveryComposer(container: HTMLElement) {
  const store = new SendStateStore({ now: () => "2026-10-06T12:00:00.000Z" });
  const keyboardStore = new KeyboardStateStore();
  const sent: Array<Readonly<{ prompt: string; attachments: unknown; delivery: unknown }>> = [];
  const agent = {
    id: "terminal-codex",
    machine: "orbit",
    name: "codex-worker",
    sessionId: "session-codex",
    paneId: "pane-codex",
    parentId: null,
    parentAgentId: null,
    role: "lane" as const,
    agentKind: "codex" as const,
    questionId: null,
    occurrenceId: "occ-codex",
    liveness: "live" as const,
    assignment: "working" as const,
    quietSeconds: 0,
    asOf: "2026-10-06T12:00:00.000Z",
    feed: "live" as const,
  };
  const machineFeed = {
    machine: "orbit",
    os: "win32" as const,
    feed: "live" as const,
    since: "2026-10-06T12:00:00.000Z",
    promptAttachments: true,
  };
  const leaseState = { kind: "yours" as const, ownerId: "operator", epoch: 4, expiresAt: null, reason: null, requestId: null, asOf: null };
  let requestCounter = 0;
  const transport: SendTransportContextValue = {
    store,
    keyboardStore,
    sendInput: () => false,
    sendKeys: () => false,
    sendPrompt: (key, _epoch, text, attachments, delivery) => {
      requestCounter += 1;
      const requestId = `req-${String(requestCounter)}`;
      sent.push({ prompt: text, attachments, delivery });
      store.begin({
        requestId,
        kind: "prompt",
        nodeId: key.nodeId,
        sessionId: key.sessionId,
        text,
        ...(attachments === undefined ? {} : { attachments }),
        ...(delivery === undefined ? {} : { delivery }),
      });
      return true;
    },
    attachmentsNegotiated: () => true,
  };

  function WorkingSurface() {
    const [, setTick] = useState(0);
    useEffect(() => store.subscribe(() => setTick((value) => value + 1)), []);
    return createElement(AgentSurface, {
      agent,
      machineFeed,
      currentUser: "operator",
      leaseOwner: "operator",
      leaseState,
      sends: store.list(agent.machine, agent.sessionId),
      sendStore: store,
      attachmentsAvailable: true,
      terminal: { frameState: "attached", droppedOutput: false, paneContent: null, protocolError: null },
      onSendPrompt: promptSubmitForAgent(agent, agent.feed, machineFeed.os, leaseState, transport),
    });
  }

  createRoot(container).render(createElement(WorkingSurface));
  return {
    takeSent: () => sent.splice(0, sent.length),
    refuseWithDraft: (rows: readonly string[], clearable?: false) => {
      const lastId = `req-${String(requestCounter)}`;
      store.receive({
        type: "error",
        requestId: lastId,
        code: "operator-session-required",
        message: "Prompt not typed: Input line has text",
        inputLine: { rows: [...rows], ...(clearable === undefined ? {} : { clearable }) },
      });
    },
  };
}
