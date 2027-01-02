import { StrictMode, useEffect, useRef, useState, useSyncExternalStore, useContext } from "react";

import { AgentSurface } from "./AgentSurface.tsx";
import { ComposerDraftReleaser } from "../composerDrafts.ts";
import type { AgentRow, DepartedAgent, FleetSnapshot, MachineFeed } from "../../../shared/fleet/model.ts";
import { FleetSourceProvider, type FleetSource } from "../../../shared/fleet/source.ts";
import type { LeaseState } from "../../lease/index.ts";
import { CancelWaitingContext, SendStateStore, canceledEdits, type CancelReply, type CanceledSend } from "../../send/index.ts";
import { Toaster } from "../../../shared/ui/index.ts";

/**
 * The composer's drafts across agent switches and feed events, with the app's own draft releaser
 * mounted above a page that can be left. Shared by the Storybook story and the dev-server test,
 * and free of Storybook imports so the dev server compiles only app modules for it.
 */

const machineFeed: MachineFeed = { machine: "orbit", feed: "live", since: null };
const leaseState: LeaseState = {
  kind: "yours",
  ownerId: "operator",
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: null,
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};
const baseAgent: AgentRow = {
  id: "draft-agent-a",
  name: "draft-agent-a",
  machine: "orbit",
  parentId: null,
  sessionId: "session-draft-a",
  paneId: "pane-draft-a",
  questionId: null,
  agentKind: "claude",
  liveness: "live",
  assignment: "waiting",
  quietSeconds: 12,
  asOf: null,
  feed: "live",
  occurrenceId: "occurrence-draft-a",
};
const agentA = baseAgent;
const agentB: AgentRow = {
  ...baseAgent,
  id: "draft-agent-b",
  name: "draft-agent-b",
  sessionId: "session-draft-b",
  paneId: "pane-draft-b",
  occurrenceId: "occurrence-draft-b",
};

/** A different terminal the feed lists in A's pane while it still keeps A for one more roster. */
const agentD: AgentRow = {
  ...baseAgent,
  id: "draft-agent-d",
  name: "draft-agent-d",
  sessionId: "session-draft-d",
  occurrenceId: "occurrence-draft-d",
};

/** The sidecar departs the record it holds now, so a departure names the row's current launch. */
function listedDeparture(snapshot: FleetSnapshot, agent: AgentRow, extra: Partial<DepartedAgent> = {}): DepartedAgent {
  return departureOf(snapshot.agents.find((listed) => listed.id === agent.id) ?? agent, extra);
}

function departureOf(agent: AgentRow, extra: Partial<DepartedAgent> = {}): DepartedAgent {
  return {
    machine: agent.machine,
    sessionId: agent.sessionId,
    agentId: agent.id,
    occurrenceId: agent.occurrenceId ?? "",
    name: agent.name,
    reason: "snapshot-absent",
    paneId: agent.paneId,
    ...extra,
  };
}

/** Each step is one feed event the sidecar can publish for agent A's pane. */
const feedEvents = {
  "A exits and a new agent starts in its pane": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: [
      // The same terminal and kind, still starting: only the exit tells it apart from A.
      { ...agentA, name: "draft-agent-c", sessionId: null, liveness: "starting", occurrenceId: "occurrence-draft-c" },
      ...snapshot.agents.filter((agent) => agent.paneId !== agentA.paneId),
    ],
    departures: [...snapshot.departures, listedDeparture(snapshot, agentA)],
  }),
  "The feed reconnects and lists A without its session": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.map((agent) => (agent.paneId === agentA.paneId
      ? { ...agent, sessionId: null, occurrenceId: "occurrence-draft-a-recovered" }
      : agent)),
  }),
  "A's session comes back": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.map((agent) => (agent.paneId === agentA.paneId
      ? { ...agent, sessionId: agentA.sessionId }
      : agent)),
  }),
  "The feed reconnects before A is listed": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.filter((agent) => agent.paneId !== agentA.paneId),
  }),
  "List A again": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: [{ ...agentA, occurrenceId: "occurrence-draft-a-relisted" }, ...snapshot.agents.filter((agent) => agent.paneId !== agentA.paneId)],
  }),
  "Run /clear in A": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.map((agent) => (agent.paneId === agentA.paneId
      ? { ...agent, sessionId: "session-draft-a-cleared", occurrenceId: "occurrence-draft-a-cleared" }
      : agent)),
    departures: [
      ...snapshot.departures,
      listedDeparture(snapshot, agentA, { replacedBy: { occurrenceId: "occurrence-draft-a-cleared", sessionId: "session-draft-a-cleared" } }),
    ],
  }),
  "The control leg is replaced and D is listed in A's pane beside A": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: [...snapshot.agents, agentD],
  }),
  "The next roster drops A": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.filter((agent) => agent.id !== agentA.id),
    departures: [...snapshot.departures, listedDeparture(snapshot, agentA)],
  }),
  "D exits": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.filter((agent) => agent.id !== agentD.id),
    departures: [...snapshot.departures, listedDeparture(snapshot, agentD)],
  }),
  "Close A's pane": (snapshot: FleetSnapshot): FleetSnapshot => ({
    ...snapshot,
    agents: snapshot.agents.filter((agent) => agent.paneId !== agentA.paneId),
    departures: [...snapshot.departures, listedDeparture(snapshot, agentA, { reason: "pane-closed" })],
  }),
} as const;

type FeedEventName = keyof typeof feedEvents;

/** A fleet source the fixture drives by hand, as the live source is driven by the sidecar. */
function useFixtureSource(snapshot: FleetSnapshot): FleetSource {
  const [source] = useState(() => {
    let current = snapshot;
    const listeners = new Set<(next: FleetSnapshot) => void>();
    return {
      snapshot: (): FleetSnapshot => current,
      subscribe: (listener: (next: FleetSnapshot) => void): (() => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      publish: (next: FleetSnapshot): void => {
        current = next;
        for (const listener of listeners) {
          listener(next);
        }
      },
    };
  });
  useEffect(() => {
    source.publish(snapshot);
  }, [snapshot, source]);
  return source;
}

/** The host refuses one send that is still waiting; a settled one takes no second answer. */
function refuse(store: SendStateStore, requestId: string): void {
  const message = store.get(requestId)?.attachmentCount === undefined
    ? "Failed to deliver session prompt to pane p1: Prompt not typed on machine orbit: a menu or question is open"
    : "Images could not be saved on the machine.";
  store.receive({ type: "error", requestId, code: "internal", message });
}

const PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpV0AAAAABJRU5ErkJggg==";

/** Stands in for the chat's Cancel buttons, which reach the message box the same way. */
function FixtureChat({ sent }: Readonly<{ sent: () => readonly CanceledSend[] }>): React.JSX.Element {
  const cancel = useContext(CancelWaitingContext);
  const editableIds = useSyncExternalStore(canceledEdits.subscribe, () => canceledEdits.ids(), () => []);
  return (
    <div>
      <span>Fixture chat</span>
      <button onClick={() => cancel?.current?.(sent())} type="button">Cancel A&apos;s sends</button>
      <button onClick={() => cancel?.current?.([{ sendId: "one", text: "first waiting" }])} type="button">Cancel one waiting</button>
      <button onClick={() => cancel?.current?.([{ sendId: "one", text: "first waiting" }, { sendId: "two", text: "second waiting", images: [PICTURE] }])} type="button">Cancel two waiting</button>
      <button onClick={() => cancel?.current?.([{ sendId: "five", text: "five pictures", images: Array.from({ length: 5 }, () => PICTURE) }, { sendId: "six", text: "no picture" }])} type="button">Cancel five pictures</button>
      <button onClick={() => {
        const first = sent()[0];
        if (first !== undefined) cancel?.current?.([{ sendId: first.sendId, text: first.text }]);
      }} type="button">Cancel A without pictures</button>
      {editableIds.map((sendId) => (
        <button data-fixture-edit={sendId} key={sendId} onClick={() => canceledEdits.edit(sendId)} type="button">Edit {sendId}</button>
      ))}
    </div>
  );
}

function ComposerDraftsPage(): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<FleetSnapshot>({
    agents: [agentA, agentB],
    feeds: [machineFeed],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  });
  const [openAgentId, setOpenAgentId] = useState<string | null>(agentA.id);
  const [promptUnavailable, setPromptUnavailable] = useState(false);
  const [confirmingKill, setConfirmingKill] = useState(false);
  const [sends, setSends] = useState<readonly string[]>([]);
  const [sendStore] = useState(() => new SendStateStore());
  const sentFromA = useRef<string[]>([]);
  const answerCancel = useRef<(reply: CancelReply) => void>(() => undefined);
  const [cancelAsked, setCancelAsked] = useState(false);
  const [cancelRequests, setCancelRequests] = useState(0);
  const [takenBack] = useState(() => () => sendStore.receivePage({ nodeId: agentA.machine, sessionId: agentA.sessionId ?? "",
    items: [{ kind: "you", itemId: "taken-back", revision: 1, recordedAt: "2026-12-27T10:00:00.000Z", text: "taken back", clip: { clipped: false }, abandoned: false, canceled: true, sends: sentFromA.current }] }));
  const source = useFixtureSource(snapshot);
  const openAgent = openAgentId === null ? undefined : snapshot.agents.find((agent) => agent.id === openAgentId);
  const readRecords = () => sendStore.list(openAgent?.machine ?? "", openAgent?.sessionId ?? "");
  const [subscribeSends] = useState(() => (listener: () => void) => sendStore.subscribe(listener));
  const sessionRecords = useSyncExternalStore(subscribeSends, readRecords, readRecords);
  const [asked, setAsked] = useState(false);
  const [cleared, setCleared] = useState<readonly (readonly string[])[]>([]);
  const holdClear = useRef(false);
  const answerHeldClear = useRef<(rows: readonly string[]) => void>(() => undefined);
  const [answered, setAnswered] = useState(false);
  const waitingFromA = (): string[] => sentFromA.current.filter((requestId) => sendStore.get(requestId)?.status === "sent");
  return (
    <FleetSourceProvider source={source}>
      <ComposerDraftReleaser />
      <Toaster />
      <div className="grid h-screen min-h-0 grid-rows-[auto_auto_minmax(0,1fr)]">
        <nav className="flex flex-wrap gap-2 p-2">
          {snapshot.agents.map((agent) => (
            <button key={agent.id} onClick={() => setOpenAgentId(agent.id)} type="button">{`Open ${agent.name}`}</button>
          ))}
          <button onClick={() => setOpenAgentId(null)} type="button">Go home</button>
          <button onClick={() => setPromptUnavailable(true)} type="button">Disable the composer</button>
          {(Object.keys(feedEvents) as FeedEventName[]).map((eventName) => (
            <button key={eventName} onClick={() => setSnapshot((current) => feedEvents[eventName](current))} type="button">{eventName}</button>
          ))}
          <button onClick={() => waitingFromA().forEach((requestId) => refuse(sendStore, requestId))} type="button">Refuse A's send</button>
          <button onClick={() => waitingFromA().slice(0, 1).forEach((requestId) => refuse(sendStore, requestId))} type="button">Refuse A's oldest send</button>
          <button onClick={() => waitingFromA().slice(-1).forEach((requestId) => refuse(sendStore, requestId))} type="button">Refuse A's newest send</button>
          <button onClick={() => waitingFromA().forEach((requestId) => sendStore.markRequestUnknown(requestId, "connection lost"))} type="button">Lose A's sends</button>
          <button onClick={() => setAsked(true)} type="button">Ask A a question</button>
          {/* Only once a Cancel is out: the other cases' phone layouts have no room for them. */}
          {cancelAsked ? (
            <>
              <button onClick={() => answerCancel.current({ cancel: "canceled", inputLine: { rows: [] } })} type="button">Answer the Cancel</button>
              <button onClick={() => answerCancel.current({ failed: "Cancel unconfirmed" })} type="button">Lose the Cancel answer</button>
              <button onClick={() => answerCancel.current({ failed: "Not sent" })} type="button">Answer the Cancel not sent</button>
              <output data-story-cancel-requests>{cancelRequests}</output>
              <button onClick={() => answerCancel.current({ cancel: "refused", inputLine: { rows: ["half a draft"] } })} type="button">Refuse the Cancel over line text</button>
              <button onClick={() => answerCancel.current({ cancel: "refused", inputLine: { unread: true } })} type="button">Refuse the Cancel over an unread line</button>
              <button onClick={() => answerCancel.current({ cancel: "unknown", inputLine: { unread: true } })} type="button">Lose the record, line unread</button>
              <button onClick={() => answerCancel.current({ cancel: "partly", inputLine: { rows: ["more than asked"] } })} type="button">Answer the Cancel partly</button>
              <button onClick={takenBack} type="button">The record shows A&apos;s sends taken back</button>
            </>
          ) : null}
          <button onClick={() => waitingFromA().forEach((requestId) => sendStore.receive({ type: "error", requestId, code: "operator-session-required",
            message: "Failed to deliver session prompt to pane p1: Prompt not typed on machine orbit: Input line has text",
            inputLine: { rows: ["half a draft"] } }))} type="button">Hold back A's send over line text</button>
        </nav>
        <button onClick={() => { holdClear.current = true; }} type="button">Hold the next clear reply</button>
        <button onClick={() => answerHeldClear.current(["typed since"])} type="button">Answer the held clear</button>
        <button onClick={() => answerHeldClear.current([])} type="button">Answer the held clear empty</button>
        {answered ? <output data-story-answered /> : null}
        <output className="p-2" data-story-sends>{sends.join("|")}</output>
        <output className="p-2" data-story-clears>{cleared.map((rows) => rows.join("/")).join("|")}</output>
        {openAgent === undefined ? <p data-fixture-home>Home</p> : (
          <AgentSurface
            agent={openAgent}
            attachmentsAvailable
            {...(confirmingKill ? { killState: "confirming" as const, killEvidence: { lastOutputAge: "1s", parent: "fixture", boundedWaitSeconds: 10 } } : {})}
            onKillRequest={() => setConfirmingKill(true)}
            onKillCancel={() => setConfirmingKill(false)}
            promptUnavailableReason={promptUnavailable ? "Open the queued question first" : undefined}
            currentUser="operator"
            leaseOwner="operator"
            leaseState={leaseState}
            machineFeed={machineFeed}
            sends={sessionRecords}
            sendStore={sendStore}
            // The first press finds other rows, the second fails, the third empties the line.
            onCancelWaiting={(sendIds) => {
              // A real send is answered by hand; the made-up ones at once.
              if (sendIds[0]?.startsWith("fixture-") === true) {
                setCancelAsked(true);
                setCancelRequests((count) => count + 1);
                return new Promise((resolve) => { answerCancel.current = resolve; });
              }
              return Promise.resolve(sendIds.length > 1 ? { cancel: "canceled", inputLine: { rows: [] } } : { cancel: "refused", inputLine: { rows: [] } });
            }}
            onClearLine={(rows) => {
              setCleared((previous) => [...previous, rows]);
              if (holdClear.current) {
                holdClear.current = false;
                // The next frame comes after the notice has handled the answer.
                return new Promise((resolve) => { answerHeldClear.current = (rows) => { resolve({ rows }); requestAnimationFrame(() => setAnswered(true)); }; });
              }
              return cleared.length === 1 ? Promise.reject(new Error("socket gone")) : Promise.resolve(cleared.length === 0 ? { rows: ["typed since"] } : { rows: [] });
            }}
            question={asked && openAgent.id === agentA.id ? { id: "fixture-question", acceptsText: true } : null}
            onAnswer={(_questionId, answer) => setSends((previous) => [...previous, `answer:${answer}`])}
            terminal={{
              frameState: "attached",
              droppedOutput: false,
              paneContent: <div tabIndex={0}>terminal</div>,
              protocolError: null,
              chat: { tabLabel: "Chat", initialView: "terminal", render: () => <FixtureChat sent={() => sentFromA.current.map((sendId) => ({ sendId, text: sendStore.get(sendId)?.text ?? "" }))} /> },
            }}
            onSendPrompt={(prompt, attachments) => {
              setSends((previous) => [...previous, `${openAgent.name}:${prompt}:${String(attachments?.length ?? 0)} images`]);
              const requestId = `fixture-${openAgent.paneId}-${String(sends.length + 1)}`;
              sendStore.begin({
                requestId,
                kind: "prompt",
                nodeId: openAgent.machine,
                sessionId: openAgent.sessionId ?? "",
                text: prompt,
                ...(attachments === undefined ? {} : { attachments }),
              });
              if (openAgent.paneId === agentA.paneId) sentFromA.current.push(requestId);
              return { requestId };
            }}
          />
        )}
      </div>
    </FleetSourceProvider>
  );
}

/** The app renders under StrictMode; a development build replays mount effects under it. */
export function ComposerDraftsFixture(): React.JSX.Element {
  return (
    <StrictMode>
      <ComposerDraftsPage />
    </StrictMode>
  );
}
