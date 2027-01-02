import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { DESIGN_DECISION_END, DESIGN_DECISION_KEEP, END_DESIGN_DECISION, ASK_TEXT_MAX_CHARS, fleetParentRefFromWire, fleetParentRefKey, REVIEW_ROUND_QUESTIONS, OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH, type AskOperation, type DirectorSnapshot, type InputLineRows, type OperatorAsk } from "@cairn/contract";
import { useSendTransport } from "../../features/send/index.ts";
import { useLeaseTransport } from "../../features/lease/index.ts";
import { InputLineNotice } from "../../features/agent/index.ts";
import { clearLineForAgent } from "./agentSend.ts";
import { PromptContent } from "@cairn/chat-view/sentImages";
import { Button } from "../../shared/ui/button.tsx";
import { Shell } from "../layout/Shell.tsx";
import { easternTime } from "../../shared/easternTime.ts";
import { ASK_POLL_MILLISECONDS, STARTUP_ASK_POLL_MILLISECONDS, askQueryKey, useAskList, useAskSession } from "../operator-asks.tsx";
import { OperatorText } from "./OperatorText.tsx";
import { LiveAgents } from "../LiveAgents.tsx";
import { agentRoleRefs } from "../../shared/fleet/agent-roles.ts";
import { applyFeeds, dropUnreachable, useFleetSnapshot } from "../../features/fleet/index.ts";
import { machineRosterComplete } from "../../shared/fleet/derive.ts";
import type { FleetSnapshot } from "../../shared/fleet/model.ts";
import { AskCommand } from "./AskCommand.tsx";
import { listOrchestrators } from "../../features/parent/state.ts";
import { orchestratorNames } from "../../features/tracked-work/index.ts";
import { AskStopLane } from "./AskStopLane.tsx";
import { Stops } from "../../features/lifted-stops/index.tsx";
import { DesignDecisionList } from "./DesignDecisionList.tsx";
import { preparedAnswer, runEnded } from "./askCommandModel.ts";
import { confirmPerson } from "../../features/person-check/index.ts";
import type { OperatorAskClient } from "../../features/transport/index.ts";
import { AttachImageButton, AttachmentStrip, imageInputHandlers, refusePhoto } from "../../features/agent/components/PromptAttachments.tsx";
import { DraftImageList, encodedBatch, type DraftImageSnapshot } from "../../features/send/index.ts";

const lateReceiptPollWindowMs = 30_000;
const lateReceiptPollStarts = new WeakMap<object, { attempt: string; startedAt: number }>();
const detailPath = `${OPERATOR_ASKS_PATH}/$askId` as const;
const checkpointTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
});

export function AskPage({ title, children, back }: {
  title: string; children: ReactNode; back?: typeof OPERATOR_ASKS_PATH | typeof OPERATOR_ANSWERS_PATH;
}): React.JSX.Element {
  const fleet = useFleetSnapshot().data;
  const snapshot = useMemo(() => fleet === undefined ? undefined : dropUnreachable(applyFeeds(fleet)), [fleet]);
  return <Shell backToAgents railless center={(<LiveAgents snapshot={snapshot}>
    <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-5 px-5 py-8">
      {back !== undefined && <Link className="text-ink-2 underline" to={back}>{back === OPERATOR_ASKS_PATH ? "Back to asks" : "Back to answers"}</Link>}
      <h1 className="m-0 break-words text-step-3 font-semibold">{title}</h1>
      {children}
    </div>
  </LiveAgents>)} />;
}

function AskMetadata({ ask }: { ask: Pick<OperatorAsk, "crew" | "machine" | "createdAt" | "status"> }): React.JSX.Element {
  return <p className="m-0 break-words text-ink-2">
    {ask.crew} ({ask.machine}) · <time dateTime={ask.createdAt}>{easternTime.format(new Date(ask.createdAt))} ET</time> · <span className="capitalize">{ask.status}</span>
  </p>;
}

function useAskDetail(askId: string, enabled = true) {
  const { client, connection } = useAskSession();
  return useQuery({ queryKey: [...askQueryKey(connection), "detail", askId], enabled: enabled && connection !== 0 && client !== undefined, retry: false,
    refetchInterval: query => {
      const ask = query.state.data?.ask;
      // The sidecar moves and withdraws these, and tells no open page.
      if (ask?.status === "open" && ask.startup !== undefined) return STARTUP_ASK_POLL_MILLISECONDS;
      if (ask?.run !== undefined && !runEnded(ask.run)) return 1_000;
      if (ask?.reviewReceipt === "pending") return 1_000;
      if (ask?.delivery === "sending" || ask?.directorDelivery?.delivery === "sending") return 1_000;
      if (ask === undefined || (ask.delivery !== "unconfirmed" && ask.directorDelivery?.delivery !== "unconfirmed")) {
        lateReceiptPollStarts.delete(query);
        return false;
      }
      const attempt = JSON.stringify([ask.updatedAt, ask.deliveryCheckedAt, ask.directorDelivery?.deliveryCheckedAt]);
      const now = performance.now();
      const firstSeen = lateReceiptPollStarts.get(query);
      if (firstSeen?.attempt !== attempt) {
        lateReceiptPollStarts.set(query, { attempt, startedAt: now });
        return 1_000;
      }
      return now - firstSeen.startedAt < lateReceiptPollWindowMs ? 1_000 : false;
    },
    queryFn: async () => {
      const result = await client?.request({ action: "get", id: askId });
      if (result?.kind !== "detail") throw new Error("Ask unavailable");
      return result;
    },
  });
}

function deliveryStatus(delivery: OperatorAsk["delivery"]): string {
  switch (delivery) {
    case "delivered": return "Sent";
    case "sending": return "Sending";
    case "unconfirmed": return "Delivery unconfirmed";
    default: return "Not delivered";
  }
}

function ReviewRoundDetails({ ask }: { ask: OperatorAsk }): React.JSX.Element | null {
  const scope = ask.reviewRound;
  if (scope === undefined) return null;
  return <>
    <p>{scope.repository} · PR #{scope.pr} · Round {scope.round} · Checkpoint {scope.checkpoint === 0 ? "None"
      : <time dateTime={new Date(scope.checkpoint).toISOString()}>{checkpointTime.format(scope.checkpoint)} ET</time>}</p>
    <dl className="grid gap-3">
      {REVIEW_ROUND_QUESTIONS.map((question, index) => <div key={question}>
        <dt className="font-semibold">{question}</dt>
        <dd className="whitespace-pre-wrap break-words">{ask.reviewAnswers?.[index]}</dd>
      </div>)}
    </dl>
    {ask.reviewReceipt !== undefined && <p role="status">{reviewReceiptStatus(ask.reviewReceipt)}</p>}
  </>;
}

function reviewReceiptStatus(status: NonNullable<OperatorAsk["reviewReceipt"]>): string {
  switch (status) {
    case "pending": return "Saving approval";
    case "saved": return "Approval saved";
    case "unavailable": return "Approval unavailable";
    case "already-approved": return "Round already approved";
  }
}

/** The text that held this answer back in one agent's input line, with the same button the chat has. */
function AskInputLine({ machine, pane, agentName, inputLine: saved }: {
  machine: string; pane: string | undefined; agentName: string | undefined;
  inputLine: NonNullable<OperatorAsk["deliveryInputLine"]>;
}): React.JSX.Element | null {
  const [inputLine, setInputLine] = useState<InputLineRows | undefined>(saved);
  const fleet = useFleetSnapshot().data;
  const sendTransport = useSendTransport();
  const { store } = useLeaseTransport();
  if (inputLine === undefined) return null;
  const agent = fleet === undefined ? undefined : applyFeeds(fleet).agents.find(row => row.machine === machine && row.paneId === pane);
  // Another conversation in this pane can show look-alike rows, so only the one that refused is cleared from here.
  const same = agent !== undefined && agent.sessionId === saved.sessionId && agent.occurrenceId === saved.occurrenceId;
  const onClear = !same || agent.sessionId === null ? undefined : clearLineForAgent(agent,
    fleet?.feeds.find(feed => feed.machine === machine), store.get({ nodeId: machine, sessionId: agent.sessionId }), sendTransport);
  return <InputLineNotice inputLine={inputLine} agentName={agentName} onClear={onClear} onChange={setInputLine} />;
}

/** How an ask that is no longer open was answered and delivered. */
function AskOutcome({ ask }: { ask: OperatorAsk }): React.JSX.Element {
  const retry = useAskWrite();
  const { reset } = retry;
  // A refused retry's alert is stale once the refetch shows how delivery actually settled.
  useEffect(() => { reset(); }, [ask.delivery, ask.directorDelivery?.delivery, reset]);
  const director = ask.directorDelivery;
  const canRetry = (ask.delivery === "not-delivered" && ask.retryableDelivery !== false)
    || (director?.delivery === "not-delivered" && director.retryableDelivery !== false);
  const sending = ask.delivery === "sending" || director?.delivery === "sending";
  return <>
    <p className="whitespace-pre-wrap break-words"><strong>Answer</strong><br />{ask.answer ?? "No answer"}</p>
    {ask.answerImages?.length ? <PromptContent item={{
      kind: "you", itemId: ask.id, revision: 0, recordedAt: ask.updatedAt, text: "",
      clip: { clipped: false }, abandoned: false, images: ask.answerImages,
    }} /> : null}
    {ask.status === "answered" && <p role="status">
      {director !== undefined && <strong>Posting agent · </strong>}{deliveryStatus(ask.delivery)}
      {ask.deliveryReason !== undefined && <> · {ask.deliveryReason}</>}
      {ask.delivery === undefined && <> · No posting pane</>}
    </p>}
    {director !== undefined && <p role="status">
      <strong>Director · </strong>{deliveryStatus(director.delivery)}
      {director.deliveryReason !== undefined && <> · {director.deliveryReason}</>}
    </p>}
    {ask.delivery === "not-delivered" && ask.deliveryInputLine !== undefined && <AskInputLine key={ask.updatedAt}
      machine={ask.machine} pane={ask.deliveryPane} agentName={ask.deliveryAgent} inputLine={ask.deliveryInputLine} />}
    {director?.delivery === "not-delivered" && director.deliveryInputLine !== undefined && <AskInputLine key={`director ${ask.updatedAt}`}
      machine={director.machine ?? ask.machine} pane={director.deliveryPane} agentName={director.deliveryAgent} inputLine={director.deliveryInputLine} />}
    {canRetry && <Button className="w-fit" variant="outline" disabled={retry.isPending || sending}
      onClick={() => retry.submit({ action: "retry", id: ask.id })}>Retry delivery</Button>}
    {retry.isError && <p role="alert">{retry.error.message}</p>}
  </>;
}

function AskContent({ ask }: { ask: OperatorAsk }): React.JSX.Element {
  return <>
    <ReviewRoundDetails ask={ask} />
    <OperatorText text={ask.body} githubRepo={ask.githubRepo} />
    <AskCommand ask={ask} />
    <AskOutcome ask={ask} />
  </>;
}

function HistoryRow({ ask }: { ask: Pick<OperatorAsk, "id" | "title" | "crew" | "machine" | "createdAt" | "status"> }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const detail = useAskDetail(ask.id, expanded);
  return <li className="min-w-0 rounded border border-border p-4">
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer break-words font-semibold">{ask.title}</summary>
      <AskMetadata ask={ask} />
      {expanded && (detail.data ? <AskContent ask={detail.data.ask} /> : <p role="status">{detail.error?.message ?? "Loading ask"}</p>)}
    </details>
  </li>;
}

type SetDirector = Extract<AskOperation, { action: "set-director" | "set-directed" | "set-crew-repositories" }>;

/** The open orchestrators without the director, whether that list is whole, and the director's present name. */
function directorCrew(fleet: FleetSnapshot | undefined, designation: DirectorSnapshot["designation"]) {
  const agents = fleet === undefined ? [] : applyFeeds(fleet).agents;
  const key = designation && fleetParentRefKey(fleetParentRefFromWire(designation.ref));
  const isNamed = (row: (typeof agents)[number]) =>
    agentRoleRefs(row).some(ref => fleetParentRefKey(fleetParentRefFromWire(ref)) === key);
  // A restart leaves the designation on the old session, so the role marks the director too.
  const others = agents.filter(row => row.role !== "director" && !isNamed(row));
  return {
    names: orchestratorNames(listOrchestrators(others), others),
    complete: fleet !== undefined && fleet.feeds.length > 0
      && fleet.feeds.every(feed => machineRosterComplete(fleet, feed.machine)),
    directorName: agents.find(isNamed)?.name,
  };
}

function DirectedList({ director, names, complete, submit, pending }: {
  director: DirectorSnapshot; names: readonly string[]; complete: boolean; submit: (operation: SetDirector) => void; pending: boolean;
}): React.JSX.Element {
  return <>
    {!complete ? <p className="m-0" role="status">Names may be missing</p>
      : names.length === 0 && <p className="m-0">No orchestrators open</p>}
    <ul aria-label="Directed crews" className="m-0 grid max-h-64 list-none gap-2 overflow-y-auto p-0">
      {names.map(name => <li className="flex min-w-0 flex-wrap items-center gap-3" key={name}>
        <span className="break-words">{name}</span>
        <label className="flex items-center gap-1">
          <input type="checkbox" aria-label={`Directed ${name}`} checked={director.directed.includes(name)} disabled={!director.canSet || pending}
            onChange={event => submit({ action: "set-directed", crew: name, directed: event.target.checked })} />
          Directed
        </label>
      </li>)}
    </ul>
  </>;
}

function CrewRules({ director, submit, pending }: {
  director: DirectorSnapshot; submit: (operation: SetDirector) => void; pending: boolean;
}): React.JSX.Element {
  const { canSet, crewAdds = [], crewRepositories = [], knownRepositories = [] } = director;
  const disabled = !canSet || pending;
  const repositories = [...new Set([...crewRepositories, ...knownRepositories])].sort();
  const save = (next: readonly string[]) => submit({ action: "set-crew-repositories", repositories: [...next] });
  return <>
    {crewAdds.length > 0 && <ul aria-label="Crews added by the director" className="m-0 grid max-h-64 list-none gap-2 overflow-y-auto p-0">
      {crewAdds.map(({ crew, by, at }) => <li className="flex min-w-0 flex-wrap items-center gap-3" key={crew}>
        <span className="break-words">{crew} · added by {by ?? "the director"} · <time dateTime={at}>{easternTime.format(new Date(at))} ET</time></span>
        <Button variant="outline" aria-label={`Take off ${crew}`} disabled={disabled}
          onClick={() => submit({ action: "set-directed", crew, directed: false })}>Take off</Button>
      </li>)}
    </ul>}
    <p className="m-0"><strong>Director may add crews from</strong></p>
    <p className="m-0 text-sm">Listed crews take the director’s commands and share your answers and ticket notices.</p>
    {crewRepositories.length === 0 && <p className="m-0">No repositories</p>}
    <ul aria-label="Crew repositories" className="m-0 grid max-h-48 list-none gap-2 overflow-y-auto p-0">
      {repositories.map(repository => <li key={repository}>
        <label className="flex items-center gap-1 break-all">
          <input type="checkbox" checked={crewRepositories.includes(repository)} disabled={disabled}
            onChange={event => save(event.target.checked ? [...crewRepositories, repository]
              : crewRepositories.filter(other => other !== repository))} />
          {repository}
        </label>
      </li>)}
    </ul>
    {canSet && crewRepositories.length === 0 && knownRepositories.length > 0 &&
      <Button className="w-fit" variant="outline" disabled={pending} onClick={() => save(knownRepositories)}>Add all</Button>}
  </>;
}

export function DirectorRow({ director, fleet, changingFrom, change, submit, pending }: {
  director: DirectorSnapshot; fleet?: FleetSnapshot | undefined; changingFrom: string | null | undefined; change: () => void; submit: (operation: SetDirector) => void; pending: boolean;
}): React.JSX.Element {
  const { designation, state, candidates, canSet } = director;
  const replacements = state === "Gone" && designation !== null
    ? candidates.filter(candidate => candidate.name !== null && candidate.ref.node === designation.ref.node && candidate.name === designation.label)
    : [];
  const replacement = replacements.length === 1 ? replacements[0] : undefined;
  const crew = directorCrew(fleet, designation);
  const revision = designation?.updatedAt ?? null;
  const changing = changingFrom === revision;
  const pick = changing || state === "Not set" || (state === "Gone" && replacement === undefined);
  const choose = (candidate: DirectorSnapshot["candidates"][number]) => submit({
    action: "set-director", ref: candidate.ref, occurrenceId: candidate.occurrenceId, expected: changing ? changingFrom : revision,
  });
  return <section className="grid min-w-0 gap-2 rounded border border-border p-4" aria-label="Director">
    <p className="m-0 break-words"><strong>Director · </strong>
      {designation !== null && <>{crew.directorName ?? designation.label ?? "Unnamed agent"} · {designation.ref.node} · </>}{state}
    </p>
    {!canSet ? <p className="m-0">Operator sign-in (Access) required to set the director</p> : <>
      {state !== "Not set" && <Button className="w-fit" variant="outline" disabled={pending} onClick={change}>
        {changing ? "Cancel" : "Change"}
      </Button>}
      {!pick && replacement !== undefined && <Button className="h-auto w-fit max-w-full whitespace-normal" variant="outline"
        disabled={pending} onClick={() => choose(replacement)}>
        {`Use ${replacement.name} (${replacement.ref.node}, ${replacement.paneId}), new session`}
      </Button>}
      {pick && (candidates.length === 0 ? <p className="m-0">No live agents available</p>
        : <ul aria-label="Choose director" className="m-0 grid max-h-48 list-none gap-2 overflow-y-auto p-0">
          {candidates.map(candidate => <li key={JSON.stringify([candidate.ref.node, candidate.occurrenceId])}>
            <Button className="h-auto max-w-full whitespace-normal" variant="outline" disabled={pending} onClick={() => choose(candidate)}>
              {candidate.name ?? "Unnamed agent"} ({candidate.ref.node}, {candidate.paneId})
            </Button>
          </li>)}
        </ul>)}
    </>}
    <DirectedList director={director} names={crew.names} complete={crew.complete} submit={submit} pending={pending} />
    <CrewRules director={director} submit={submit} pending={pending} />
  </section>;
}

function AskDirector({ client, connection }: { client: OperatorAskClient; connection: number }): React.JSX.Element {
  const queryClient = useQueryClient();
  const queryKey = [...askQueryKey(connection), "director"] as const;
  const [changingFrom, setChangingFrom] = useState<string | null>();
  const fleet = useFleetSnapshot().data;
  const read = useQuery({ queryKey, retry: false, refetchInterval: ASK_POLL_MILLISECONDS, queryFn: async () => {
    const result = await client.request({ action: "get-director" });
    if (result.kind !== "director") throw new Error("Director designation unavailable");
    return result;
  } });
  useEffect(() => client.subscribeDirector(snapshot => {
    queryClient.setQueryData([...askQueryKey(connection), "director"], snapshot);
  }), [client, connection, queryClient]);
  const write = useMutation({ mutationFn: async (operation: SetDirector) => {
    if (client.connection() !== connection) throw new Error("Director designation unavailable");
    const result = await client.request(operation);
    if (result.kind !== "director") throw new Error("Director designation unavailable");
    return result;
  }, onSuccess: result => {
    queryClient.setQueryData(queryKey, result);
    setChangingFrom(undefined);
  }, onError: () => queryClient.invalidateQueries({ queryKey }) });
  return <>
    {read.isError ? <p role="alert">{read.error.message}</p> : read.data === undefined ? <p role="status">Loading director</p>
      : <DirectorRow director={read.data} fleet={fleet} changingFrom={changingFrom} change={() => {
        const revision = read.data?.designation?.updatedAt ?? null;
        setChangingFrom(value => value === revision ? undefined : revision);
      }}
        submit={write.mutate} pending={write.isPending} />}
    {write.isError && <p role="alert">{write.error.message}</p>}
  </>;
}

export function OperatorAsksPage(): React.JSX.Element {
  const { client, connection } = useAskSession();
  const [offset, setOffset] = useState(0);
  const list = useAskList(client, connection, offset);
  const open = list.data?.asks.filter(ask => ask.status === "open");
  const settled = list.data?.asks.filter(ask => ask.status !== "open");
  return <AskPage title="Operator asks">
    {connection !== 0 && client !== undefined && <AskDirector key={connection} client={client} connection={connection} />}
    {connection === 0 ? <p role="status">Operator asks unavailable</p> : list.isError ? <p role="alert">{list.error.message}</p>
      : open === undefined || settled === undefined ? <p role="status">Loading asks</p> : <>
        <h2>Open</h2>
        {open.length === 0 && <p>No open asks on this page</p>}
        <ul className="m-0 grid list-none gap-3 p-0">
          {open.map(ask => <li className="min-w-0 rounded border border-border p-4" key={ask.id}>
            <Link className="break-words font-semibold underline" to={detailPath} params={{ askId: ask.id }}>{ask.title}</Link>
            <AskMetadata ask={ask} />
          </li>)}
        </ul>
        <h2>Answered</h2>
        {settled.length === 0 && <p>No settled asks on this page</p>}
        <ul className="m-0 grid list-none gap-3 p-0">
          {settled.map(ask => <HistoryRow key={ask.id} ask={ask} />)}
        </ul>
      </>}
    <div className="flex gap-2">
      {offset > 0 && <Button variant="outline" onClick={() => setOffset(0)}>Back to first page</Button>}
      {list.data?.nextOffset != null && <Button variant="outline" onClick={() => setOffset(list.data?.nextOffset ?? 0)}>Next page</Button>}
    </div>
    <Stops />
    {connection !== 0 && client !== undefined && <DesignDecisionList client={client} connection={connection} />}
  </AskPage>;
}

export function OperatorAskDetailPage(): React.JSX.Element {
  const { askId } = useParams({ from: "/_authenticated/operator-asks/$askId" });
  return <AskDetail key={askId} askId={askId} />;
}

function useAskWrite() {
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    return () => abort.abort();
  }, []);
  const { client, connection } = useAskSession();
  const queryClient = useQueryClient();
  type WriteOperation = Extract<AskOperation, { action: "answer" | "retry" | "withdraw" }>;
  const mutation = useMutation({ mutationFn: async ({ operation, confirmDecision, signal, connectionId, transport }: {
    operation: WriteOperation; confirmDecision?: boolean; signal: AbortSignal; connectionId: number; transport: OperatorAskClient | undefined; saved?: () => void;
  }) => {
    if (transport?.connection() !== connectionId) throw new Error("Operator asks unavailable");
    let sent = operation;
    if (confirmDecision && operation.action === "answer" && operation.option !== DESIGN_DECISION_KEEP) {
      const text = operation.option === DESIGN_DECISION_END ? "Confirm ending this design decision." : "Confirm changing this design decision.";
      const check = await confirmPerson(text, END_DESIGN_DECISION, operation, true, signal);
      signal.throwIfAborted();
      if (check.kind === "cancelled") throw new Error(check.notice);
      if (check.proof !== undefined) sent = { ...operation, personProof: check.proof };
    }
    if (transport.connection() !== connectionId) throw new Error("Operator asks unavailable");
    const result = await transport.request(sent);
    if (result?.kind !== "detail") throw new Error("Answer unconfirmed");
    return result;
  }, onSuccess: (result, submitted) => {
    if (result.ask.status === "answered") submitted.saved?.();
    queryClient.setQueryData([...askQueryKey(submitted.connectionId), "detail", submitted.operation.id], result);
    void queryClient.invalidateQueries({ queryKey: [...askQueryKey(submitted.connectionId), "list"] });
  }, onError: (_error, submitted) => Promise.all([
    queryClient.invalidateQueries({ queryKey: [...askQueryKey(submitted.connectionId), "detail", submitted.operation.id] }),
    queryClient.invalidateQueries({ queryKey: [...askQueryKey(submitted.connectionId), "list"] }),
  ]) });
  return { ...mutation, submit: (operation: WriteOperation, saved?: () => void, confirmDecision = false) =>
    mutation.mutate({ operation, confirmDecision, signal: lifetime.current!.signal, connectionId: connection, transport: client, ...(saved === undefined ? {} : { saved }) }) };
}

/** Dismissing closes the card only; the agent keeps waiting in its terminal and the card returns only for a new question. */
function AskDismiss({ ask }: { ask: OperatorAsk }): React.JSX.Element {
  const dismiss = useAskWrite();
  return <>
    <Button variant="outline" disabled={dismiss.isPending}
      onClick={() => dismiss.submit({ action: "withdraw", id: ask.id })}>
      {dismiss.isPending ? "Dismissing..." : "Dismiss"}
    </Button>
    {dismiss.isError && <span role="alert">{dismiss.error.message}</span>}
  </>;
}

function AskDetail({ askId }: { askId: string }): React.JSX.Element {
  const { connection } = useAskSession();
  const [reply, setReply] = useState("");
  const [selectedOption, setSelectedOption] = useState<AskOptionSelection>();
  const [reviewed, setReviewed] = useState<string>();
  const [lastAsk, setLastAsk] = useState<OperatorAsk>();
  const [images] = useState(() => new DraftImageList({ create: file => URL.createObjectURL(file), revoke: url => URL.revokeObjectURL(url) }));
  const imageDraft = useSyncExternalStore(images.subscribe, () => images.snapshot);
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const detail = useAskDetail(askId);
  const answer = useAskWrite();
  const ask = detail.data?.ask;
  if (ask !== undefined && ask !== lastAsk) setLastAsk(ask);
  const draftAsk = ask ?? lastAsk;
  const submitted = useRef<{ reply: string; drafts: DraftImageSnapshot["drafts"] } | undefined>(undefined);
  const settled = useRef(false);
  useEffect(() => () => { images.dispose(); }, [images]);
  useEffect(() => {
    if (draftAsk === undefined || draftAsk.status === "open" || settled.current) return;
    settled.current = true;
    const attempt = submitted.current;
    const saved = draftAsk.answerImages;
    if (draftAsk.status === "answered" && attempt !== undefined && draftAsk.answer === attempt.reply
      && saved?.length === attempt.drafts.length
      && attempt.drafts.every((draft, index) => saved[index]?.type === draft.imageType && saved[index]?.sizeBytes === draft.byteLength)) {
      for (const draft of attempt.drafts) images.remove(draft.id);
    }
    if (images.snapshot.drafts.length > 0 || images.snapshot.reading) refusePhoto();
    images.dispose();
  }, [draftAsk, images]);
  if (ask !== undefined && reviewed === undefined) setReviewed(ask.updatedAt);
  const changed = ask !== undefined && reviewed !== ask.updatedAt;
  const disabled = connection === 0 || ask === undefined || answer.isPending || changed;
  return <AskPage back={OPERATOR_ASKS_PATH} title={ask?.title ?? "Operator ask"}>
    {connection === 0 ? <p role="status">Operator asks unavailable</p> : ask === undefined ? detail.isError ? <p role="alert">{detail.error.message}</p> : <p role="status">Loading ask</p> : <>
        <AskMetadata ask={ask} />
        {detail.isError && <p role="status">{detail.error.message}</p>}
        {/* One tree for every status: an answer during a run must not remount the card and its terminal. */}
        <ReviewRoundDetails ask={ask} />
        <OperatorText text={ask.body} githubRepo={ask.githubRepo} />
        <AskCommand ask={ask} changed={changed} panel />
        {ask.status !== "open" && <AskOutcome ask={ask} />}
        {ask.status === "open" && ask.startup !== undefined && <div className="flex flex-wrap items-center gap-3">
          <Link className="underline" to="/agents/on/$nodeId/$agentId"
            params={{ nodeId: ask.startup.nodeId, agentId: ask.startup.agentId }} search={{ occurrence: ask.startup.occurrenceId, view: "ask-terminal" }}>Open terminal</Link>
          <AskStopLane startup={ask.startup} />
          <AskDismiss ask={ask} />
        </div>}
      </>}
    {draftAsk?.status === "open" && draftAsk.startup === undefined && <>
      {ask !== undefined && changed && <Button variant="outline" onClick={() => { setReviewed(ask.updatedAt); answer.reset(); }}>Review updated ask</Button>}
      <AskReply ask={draftAsk} prepared={draftAsk.command && preparedAnswer(draftAsk.command.nodeId, draftAsk.run)} reply={reply} setReply={setReply} selectedOption={selectedOption}
        setSelectedOption={setSelectedOption} disabled={disabled}
        images={{
          ...imageDraft, notice: imageNotice,
          add: files => { if (files.length > 0) void images.add(files).then(setImageNotice); },
          remove: id => { images.remove(id); setImageNotice(null); },
        }}
        submit={(reply, option) => {
          if (ask === undefined || images.snapshot.reading) return;
          const drafts = images.snapshot.drafts;
          const attachments = encodedBatch(drafts);
          if (attachments !== undefined) submitted.current = { reply, drafts };
          answer.submit({ action: "answer", id: ask.id, answer: reply, option, updatedAt: ask.updatedAt,
            ...(attachments === undefined ? {} : { attachments: [...attachments] }) },
          () => { for (const draft of drafts) images.remove(draft.id); }, ask.decision !== undefined);
        }} />
      {answer.isError && <p role="alert">{answer.error.message}</p>}
    </>}
  </AskPage>;
}

type AskOptionSelection = { choice: string; updatedAt: string };
type AskReplyImages = DraftImageSnapshot & Readonly<{
  notice: string | null;
  add: (files: readonly File[]) => void;
  remove: (id: string) => void;
}>;

type AskReplyProps = {
  ask: Pick<OperatorAsk, "options" | "updatedAt" | "decision">;
  /** An answer the page offers beside the ask's own options; only the operator sends it. */
  prepared?: string | undefined;
  reply: string;
  setReply: (value: string) => void;
  selectedOption: AskOptionSelection | undefined;
  setSelectedOption: (value: AskOptionSelection | undefined) => void;
  disabled: boolean;
  images?: AskReplyImages;
  submit: (reply: string, option?: string) => void;
};

export function AskReply({ ask, prepared, reply, setReply, selectedOption, setSelectedOption, disabled, images, submit }: AskReplyProps): React.JSX.Element {
  const choices = [...new Set([...ask.options, ...(prepared === undefined ? [] : [prepared])])];
  const option = selectedOption?.updatedAt === ask.updatedAt && choices.includes(selectedOption.choice)
    ? selectedOption.choice
    : undefined;
  const answer = [option, reply.trim()].filter(Boolean).join(": ");
  const tooLong = [...answer].length > ASK_TEXT_MAX_CHARS;
  // The host takes a design decision answer only with one of its two options.
  const chosen = ask.decision === undefined || option !== undefined;
  const canSend = !disabled && !images?.reading && answer.length > 0 && !tooLong && chosen;
  const input = images === undefined ? undefined : imageInputHandlers(!disabled, images.add, refusePhoto);
  return <form data-unsent-work={option === undefined ? undefined : ""} className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); if (canSend) submit(answer, option); }}
    onDragOver={input?.onDragOver} onDrop={input?.onDrop}>
    <div className="flex flex-wrap gap-2">
      {choices.map(choice => <Button key={choice} type="button"
        variant={choice === option ? "default" : "outline"}
        className="h-auto max-w-full whitespace-normal wrap-anywhere" disabled={disabled} aria-pressed={choice === option}
        onClick={() => setSelectedOption(choice === option ? undefined : { choice, updatedAt: ask.updatedAt })}>{choice}</Button>)}
    </div>
    <div>
      {images !== undefined && <AttachmentStrip attachments={images.drafts} disabled={disabled} onRemove={images.remove} />}
      <div className="flex items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1">Reply
          <textarea className="rounded border border-border bg-transparent p-2" rows={4} maxLength={ASK_TEXT_MAX_CHARS} value={reply}
            onChange={event => setReply(event.target.value)} onPaste={input?.onPaste} />
        </label>
        {images !== undefined && <AttachImageButton visible disabled={disabled} onFiles={images.add} sizeClass="size-11" />}
      </div>
    </div>
    <Button className="w-fit" type="submit" disabled={!canSend}>Send reply</Button>
    {tooLong && <p role="status">Reply too long</p>}
    {images?.notice && <p role="status">{images.notice}</p>}
  </form>;
}
