import assert from "node:assert/strict";
import { createElement, type ComponentType, type ReactNode } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { renderPreSessionAgentCenter } from "../src/app/pages/AgentPage.tsx";
import { KillStateStore } from "../src/features/kill/state.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type Center = (input: Record<string, unknown>) => ReturnType<typeof renderPreSessionAgentCenter>;
let pageModule!: { renderPreSessionAgentCenter: Center };
let killModule!: { KillProvider: ComponentType<{ value: unknown; children: ReactNode }> };

before(async function setupStuckPageModules() {
  [pageModule, killModule] = await loadWebSsrModules([
    "/src/app/pages/AgentPage.tsx",
    "/src/features/kill/hooks/useKillState.ts",
  ]) as [typeof pageModule, typeof killModule];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

function page(startingSeconds: number): string {
  const nothing = (): void => undefined;
  const kills = { store: new KillStateStore({ now: () => "2026-12-23T00:00:00.000Z" }), sendKill: () => false };
  const center = pageModule.renderPreSessionAgentCenter({
    agent: {
      id: "term-claude", name: "claude-lane", machine: "orbit", parentId: null, sessionId: null,
      paneId: "w1:p1", questionId: null, liveness: "starting", assignment: "waiting",
      quietSeconds: null, asOf: null, feed: "live", occurrenceId: "occurrence-claude", startingSeconds,
    },
    kill: { canKill: true, busy: false, notice: null },
    onKill: nothing,
    normalKill: { record: undefined, owned: "none", request: nothing, confirm: nothing, cancel: nothing },
    forget: { canForget: true, busy: false, notice: null },
    onForget: nothing,
    machineFeed: { machine: "orbit", feed: "live", since: null },
    leaseState: { kind: "yours", epoch: 1, expiresAt: "2030-01-01T00:00:00.000Z" },
    leaseTransport: { store: { ownerId: "operator" } },
    sendTransport: {},
    terminalPane: {
      frameState: "live", droppedOutput: false, protocolError: null, notConnected: false, retry: nothing,
      paneContent: createElement("pre", { "data-pane": "" }, "Do you trust this folder?"),
      keyRow: createElement("div", { "data-key-row": "" }),
    },
    stopControl: { outcome: null, pendingCount: 0, refusalReason: undefined },
    canAct: true,
    occurrenceSendRecords: [],
    phoneBack: { onBack: nothing, backCount: 0 },
  });
  return renderToStaticMarkup(createElement(killModule.KillProvider, { value: kills, children: center.element }));
}

void test("a starting agent past 120 seconds keeps its terminal and keys, with Kill and Forget", () => {
  const markup = page(300);
  assert.match(markup, /data-pane="">Do you trust this folder\?/);
  assert.match(markup, /data-key-row=""/);
  assert.match(markup, /starting for 5m/);
  assert.equal(markup.match(/>Kill</g)?.length, 1);
  assert.match(markup, />Forget</);
  assert.doesNotMatch(markup, /No terminal for this agent/);
});
