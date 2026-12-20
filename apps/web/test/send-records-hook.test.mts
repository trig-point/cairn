import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";

import {
  SendProvider,
  type SendKey,
  type SendTransportContextValue,
  useKeyboardOutcome,
} from "../src/features/send/hooks/useSendState.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { useSendRecords } from "../src/features/send/hooks/useSendState.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";

function RecordList({ sendKey }: { readonly sendKey: SendKey }): ReactElement {
  const records = useSendRecords(sendKey);
  return createElement("output", null, records.map((record) => record.id).join(","));
}

function KeyboardOutcome({ sendKey }: { readonly sendKey: SendKey }): ReactElement {
  const outcome = useKeyboardOutcome(sendKey);
  return createElement(
    "output",
    null,
    `${String(outcome.pendingCount)}:${outcome.lastOutcome?.kind ?? "none"}`,
  );
}

void test("send records use the current session key on the first render", () => {
  const store = new SendStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  store.begin({
    requestId: "send-a",
    kind: "prompt",
    nodeId: "machine-a",
    sessionId: "session-a",
    text: "session a",
  });
  store.begin({
    requestId: "send-b",
    kind: "prompt",
    nodeId: "machine-a",
    sessionId: "session-b",
    text: "session b",
  });
  const sendTransport: SendTransportContextValue = {
    store,
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => true,
    sendKeys: () => true,
    sendPrompt: () => true,
  };

  const renderFor = (sendKey: SendKey): string => renderToString(
    createElement(
      SendProvider,
      {
        value: sendTransport,
        children: createElement(RecordList, { sendKey }),
      },
    ),
  );

  const sessionAOutput = renderFor({ nodeId: "machine-a", sessionId: "session-a" });
  const sessionBOutput = renderFor({ nodeId: "machine-a", sessionId: "session-b" });
  assert.match(sessionAOutput, /send-a/u);
  assert.doesNotMatch(sessionAOutput, /send-b/u);
  assert.match(sessionBOutput, /send-b/u);
  assert.doesNotMatch(sessionBOutput, /send-a/u);
});

void test("keyboard outcome uses the current session key on the first render", () => {
  const keyboardStore = new KeyboardStateStore({
    now: () => "2026-09-20T17:30:00.000Z",
    scheduleDeadline: () => () => undefined,
  });
  const sessionAKey = { nodeId: "machine-a", sessionId: "session-a" } as const;
  const sessionBKey = { nodeId: "machine-a", sessionId: "session-b" } as const;
  keyboardStore.begin("keyboard-a", sessionAKey);
  keyboardStore.begin("keyboard-b", sessionBKey);
  keyboardStore.receive({
    type: "keys.accepted",
    requestId: "keyboard-b",
    ...sessionBKey,
  });
  const sendTransport: SendTransportContextValue = {
    store: new SendStateStore(),
    keyboardStore,
    sendInput: () => true,
    sendKeys: () => true,
    sendPrompt: () => true,
  };
  const renderFor = (sendKey: SendKey): string => renderToString(
    createElement(
      SendProvider,
      {
        value: sendTransport,
        children: createElement(KeyboardOutcome, { sendKey }),
      },
    ),
  );

  assert.match(renderFor(sessionAKey), />1:none</u);
  assert.match(renderFor(sessionBKey), />0:accepted</u);
});
