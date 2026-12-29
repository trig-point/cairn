import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { noteChangedField, noteFieldFocus, reloadForBuild, resetChangedFields } from "../src/app/updateReload.ts";
import { AskReply } from "../src/app/pages/OperatorAsksPage.tsx";
import { AgentSurface } from "../src/features/agent/components/AgentSurface.tsx";
import { ComposerDrafts, keepComposerDrafts } from "../src/features/agent/composerDrafts.ts";
import { DraftImageList } from "../src/features/send/draftImages.ts";

const agent = {
  id: "terminal-1",
  machine: "orbit",
  name: "worker",
  sessionId: "session-1",
  paneId: "pane-1",
  parentId: null,
  parentAgentId: null,
  role: "lane" as const,
  agentKind: "claude" as const,
  questionId: "q-1",
  occurrenceId: "occ-1",
  liveness: "live" as const,
  assignment: "question" as const,
  quietSeconds: 0,
  asOf: "2026-10-06T12:00:00.000Z",
  feed: "live" as const,
};

const machineFeed = {
  machine: "orbit",
  os: "darwin" as const,
  feed: "live" as const,
  since: "2026-10-06T12:00:00.000Z",
};

const leaseState = { kind: "yours" as const, ownerId: "operator", epoch: 1, expiresAt: null, reason: null, requestId: null, asOf: null };

export function mountUpdateReloadSurface(container: HTMLElement) {
  resetChangedFields();
  sessionStorage.clear();
  let reloads = 0;

  function Harness() {
    const [reply, setReply] = useState("");
    const [selectedOption, setSelectedOption] = useState<{ choice: string; updatedAt: string }>();
    useEffect(() => {
      const focus = (event: Event): void => noteFieldFocus(event.target);
      const change = (event: Event): void => noteChangedField(event.target);
      document.addEventListener("focusin", focus, true);
      document.addEventListener("input", change, true);
      document.addEventListener("change", change, true);
      return () => {
        document.removeEventListener("focusin", focus, true);
        document.removeEventListener("input", change, true);
        document.removeEventListener("change", change, true);
      };
    }, []);
    return createElement("div", null,
      createElement(AgentSurface, {
        agent,
        machineFeed,
        currentUser: "operator",
        leaseOwner: "operator",
        leaseState,
        question: { id: "q-1" },
        terminal: { frameState: "attached", droppedOutput: false, paneContent: null, protocolError: null },
        onSendPrompt: () => true,
        onAnswer: () => "ans-1",
      }),
      createElement(AskReply, {
        ask: { options: ["Proceed", "Hold"], updatedAt: "2026-10-06T12:00:00.000Z" },
        reply,
        setReply,
        selectedOption,
        setSelectedOption,
        disabled: false,
        submit: () => undefined,
      }),
    );
  }

  const root = createRoot(container);
  root.render(createElement(Harness));
  return {
    tryReload: (revision: string) => reloadForBuild(revision, {
      storage: sessionStorage,
      isOpen: () => false,
      keepDrafts: keepComposerDrafts,
      reload: () => { reloads += 1; },
    }),
    reloads: () => reloads,
    restoreKeptText: () => {
      const after = new ComposerDrafts(() => new DraftImageList({ create: () => "blob:test", revoke: () => undefined }));
      after.restore(sessionStorage);
      return after.draftFor(agent).text;
    },
    unmount: () => { root.unmount(); resetChangedFields(); },
  };
}
