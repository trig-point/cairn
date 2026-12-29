import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import { WORKFLOW_CHANGES_PAGE_PATH } from "@cairn/contract/workflow-change-view";

import { ChangeDetails, SendingUnavailable, UnprovenAccess } from "../../features/workflow-changes/change.tsx";
import { ExactText } from "../../features/workflow-changes/exact-text.tsx";
import { WorkflowChangeRows } from "../../features/workflow-changes/list.tsx";
import {
  confirmAccessRemoved, discardWorkflowChange, pressHandBack, pressSend, readWorkflowChange, readWorkflowChanges, workflowChangeKeys, WorkflowProblem,
} from "../../features/workflow-changes/requests.ts";
import { AgentActionConfirmation } from "../../shared/components/AgentActionConfirmation.tsx";
import { Button } from "../../shared/ui/button.tsx";
import { isPersonContext, personNeeded, useOptionalAuth } from "../auth.ts";
import { AskPage } from "./OperatorAsksPage.tsx";

const LIST_POLL_MILLISECONDS = 10_000;
const RUNNING_POLL_MILLISECONDS = 5_000;

const problemLine = (error: unknown) => error instanceof WorkflowProblem ? error.message : "The host didn't answer";

/** The host answers only the person, never the passphrase alone. */
function Operator({ title, children }: Readonly<{ title: string; children: ReactNode }>): React.JSX.Element {
  const auth = useOptionalAuth();
  return <AskPage title={title}>{isPersonContext(auth) ? children : <p role="status">{personNeeded(auth)}</p>}</AskPage>;
}

/** GitHub's way back carries no local sign-in, so the host refuses to start an approval from such a page. */
const useSendingWorks = (): boolean => useOptionalAuth()?.localSignIn === undefined;

function useChangeList() {
  return useQuery({
    queryKey: workflowChangeKeys.list(), queryFn: ({ signal }) => readWorkflowChanges(signal), networkMode: "always",
    enabled: isPersonContext(useOptionalAuth()), retry: false, refetchInterval: LIST_POLL_MILLISECONDS,
  });
}

/** The two ways out of access that may still be open. */
function useAccessClearing(reload: () => void) {
  const handBack = useMutation({
    networkMode: "always", mutationFn: pressHandBack,
    onSuccess: (answer) => {
      if (answer.outcome === "github") window.location.assign(answer.url);
      else reload();
    },
  });
  const removed = useMutation({ networkMode: "always", mutationFn: confirmAccessRemoved, onSuccess: reload });
  const refused = [handBack.data, removed.data].find((answer) => answer?.outcome === "refused");
  return {
    handBack: handBack.mutate, remove: removed.mutate, busy: handBack.isPending || removed.isPending,
    refused: refused?.outcome === "refused" ? refused.reason : undefined, error: handBack.error ?? removed.error,
  };
}

function AccessProblem({ access }: Readonly<{ access: ReturnType<typeof useAccessClearing> }>): React.JSX.Element {
  return <>
    {access.refused !== undefined && <p role="alert"><ExactText text={access.refused} /></p>}
    {access.error !== null && <p role="alert">{problemLine(access.error)}</p>}
  </>;
}

function ChangeList(): React.JSX.Element {
  const list = useChangeList();
  const sendingWorks = useSendingWorks();
  const access = useAccessClearing(() => void list.refetch());
  return <>
    {list.data?.unproven !== undefined && <section aria-label="Access at GitHub">
      <p className="m-0">Handing back access isn&apos;t proven.</p>
      <UnprovenAccess unproven={list.data.unproven} busy={access.busy} onHandBack={sendingWorks ? access.handBack : undefined} onRemoved={access.remove} />
      {!sendingWorks && <SendingUnavailable />}
    </section>}
    <AccessProblem access={access} />
    {list.isError && <p role="alert">{problemLine(list.error)}</p>}
    {list.data === undefined ? !list.isError && <p role="status">Loading changes</p>
      : <WorkflowChangeRows changes={list.data.changes} open={(changeId, title) =>
        <Link className="font-semibold underline" to={`${WORKFLOW_CHANGES_PAGE_PATH}/$changeId`} params={{ changeId }}>{title}</Link>} />}
  </>;
}

export function WorkflowChangesPage(): React.JSX.Element {
  return <Operator title="Workflow changes"><ChangeList /></Operator>;
}

function Change({ id, version, gone, unchecked }: Readonly<{
  id: string; version: number; gone: boolean;
  /** The list could not be read again, so this version may be gone. */
  unchecked: boolean;
}>): React.JSX.Element {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const sendingWorks = useSendingWorks();
  const [discarding, setDiscarding] = useState(false);
  // A load only reads: a press starts only from its button.
  const read = useQuery({
    queryKey: workflowChangeKeys.view(id, version), queryFn: ({ signal }) => readWorkflowChange(id, version, signal),
    retry: false, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
    refetchInterval: (query) => query.state.data?.outcome === "view" && query.state.data.sending.state === "running" ? RUNNING_POLL_MILLISECONDS : false,
  });
  // Without "always", a click made offline is held and sent on reconnect.
  const press = useMutation({
    networkMode: "always",
    mutationFn: (digest: string) => pressSend(id, version, digest),
    onSuccess: (answer) => {
      if (answer.outcome === "github") window.location.assign(answer.url);
      else void read.refetch();
    },
  });
  const access = useAccessClearing(() => void read.refetch());
  const discard = useMutation({
    networkMode: "always",
    mutationFn: () => discardWorkflowChange(id, version),
    onSuccess: async () => {
      toast.success("Discarded");
      await queryClient.invalidateQueries({ queryKey: workflowChangeKeys.list() });
      await navigate({ to: WORKFLOW_CHANGES_PAGE_PATH });
    },
    onSettled: () => setDiscarding(false),
  });
  const busy = press.isPending || access.busy || discard.isPending;
  const failed = press.error ?? discard.error;
  const discardButton = <Button variant="outline" disabled={busy || gone} onClick={() => setDiscarding(true)}>Discard</Button>;
  return <>
    {gone && <p role="alert">This change was replaced or withdrawn</p>}
    {read.isError && <p role="alert">{problemLine(read.error)}</p>}
    {read.data === undefined ? !read.isError && <p role="status">Reading from GitHub</p>
      : read.data.outcome === "view" && <ChangeDetails view={read.data.view} sending={read.data.sending} lastPress={read.data.lastPress}
        stale={gone || unchecked || read.isError || !read.isFetchedAfterMount} busy={busy} onSend={sendingWorks ? press.mutate : undefined} onRemoved={access.remove} onHandBack={sendingWorks ? access.handBack : undefined}>{discardButton}</ChangeDetails>}
    {read.data?.outcome === "refused" && <p role="alert"><ExactText text={read.data.reason} /></p>}
    {read.data?.outcome !== "view" && <div>{discardButton}</div>}
    {press.data?.outcome === "refused" && <p role="alert"><ExactText text={press.data.reason} /></p>}
    <AccessProblem access={access} />
    {failed !== null && <p role="alert">{problemLine(failed)}</p>}
    {discarding && <AgentActionConfirmation modal title="Discard this change?" label="Discard change" confirmText="Discard"
      onCancel={() => setDiscarding(false)} onConfirm={busy ? undefined : () => discard.mutate()} />}
  </>;
}

function ChangeLoader({ changeId }: Readonly<{ changeId: string }>): React.JSX.Element {
  const list = useChangeList();
  const found = list.data?.changes.find((change) => change.id === changeId) ?? list.data?.sent?.find((change) => change.id === changeId);
  // The first version seen stays on screen: a newer one must not swap in under the operator.
  const [shown, setShown] = useState<number>();
  if (shown === undefined && found !== undefined) setShown(found.version);
  return <>
    <Link className="text-ink-2 underline" to={WORKFLOW_CHANGES_PAGE_PATH}>Back to changes</Link>
    {shown !== undefined ? <Change id={changeId} version={shown} gone={found?.version !== shown} unchecked={list.isError} />
      : list.isError ? <p role="alert">{problemLine(list.error)}</p>
      : <p role="status">{list.data === undefined ? "Loading changes" : "No open change here"}</p>}
  </>;
}

export function WorkflowChangePage(): React.JSX.Element {
  const { changeId } = useParams({ from: "/_authenticated/workflow-changes/$changeId" });
  return <Operator title="Workflow change">
    <ChangeLoader key={changeId} changeId={changeId} />
  </Operator>;
}
