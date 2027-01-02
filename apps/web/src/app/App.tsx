import { LocalSignInsProvider } from "./LocalSignIns.js";
import { MachineNameSaveContext } from "../features/settings/fleet/FleetSettingsSection.tsx";
import type { SaveMachineName } from "../shared/fleet/model.ts";
import { RailGroupsContext } from "../features/fleet/state/useRailGroups.ts";
import { RailGroupsStore } from "../features/fleet/state/railGroupsStore.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ParentContext, ParentStateStore, type ParentTransport } from "../features/parent/index.ts";
import { transportReporter, useLiveFleetSource, type FleetHealthReader, type OperatorAskClient, type PublishApprovalControl, type TrackedWorkReader, type UsageReader } from "../features/transport/index.ts";
import { AskNotifier } from "./ask-notifications.tsx";
import { OperatorAskProvider } from "./operator-asks.tsx";
import { AgentRestartsProvider, StuckStartsProvider } from "../features/fleet/index.ts";
import type { AgentRestartsClient } from "../shared/fleet/agent-restarts.ts";
import { TerminalProvider, type TerminalClient } from "../shared/fleet/terminals.ts";
import { MachineUpdateProvider, type MachineUpdateClient } from "../shared/fleet/machine-updates.ts";
import type { StuckStartsClient } from "../shared/fleet/stuck-starts.ts";
import {
  LeaseProvider,
  LeaseStateStore,
  type LeaseKey,
  type LeaseTransportContextValue,
} from "../features/lease/index.ts";
import {
  SendProvider,
  SendStateStore,
  hasDraftImages,
  type SendTransportContextValue,
} from "../features/send/index.ts";
import { KeyboardStateStore } from "../features/keyboard/index.ts";
import {
  AnswerProvider,
  AnswerStateStore,
  type AnswerTransportContextValue,
} from "../features/answer/index.ts";
import {
  SpawnProvider,
  SpawnStateStore,
  DirectoryProvider,
  DirectoryListingStore,
  DirectoryResolveStore,
  PastConversationsStore,
  type SessionListKind,
  type SpawnTransportContextValue,
} from "../features/spawn/index.ts";
import {
  KillProvider,
  KillStateStore,
  type KillTransportContextValue,
} from "../features/kill/index.ts";
import {
  ForgetProvider,
  ForgetStateStore,
  type ForgetTransportContextValue,
} from "../features/forget/index.ts";
import { PaneSizeContext, type SendPaneSize } from "../shared/paneSize.ts";
import {
  RenameProvider,
  RenameStateStore,
  type RenameTransportContextValue,
} from "../features/rename/index.ts";
import {
  RestartProvider,
  RestartStateStore,
  type RestartTransportContextValue,
} from "../features/restart/index.ts";
import {
  CorpusInboxProvider,
  CorpusProvider,
  CorpusStateStore,
  createOfflineInboxTransport,
  type CorpusInboxTransport,
  type CorpusTransportContextValue,
} from "../features/corpus/index.ts";
import {
  PaneRecentProvider,
  PaneRecentStore,
  unconnectedRecentReader,
  type PaneRecentTransportContextValue,
} from "../features/recent-history/index.ts";
import { ChatTranscriptProvider, resetChatTranscriptCaches } from "../features/chat/index.ts";
import { SentImageDialog } from "../features/chat/index.tsx";
import { GlossaryProvider } from "@cairn/chat-view/GlossaryPopover";
import { SentImagesProvider } from "@cairn/chat-view/sentImages";
import { TicketFactsProvider } from "@cairn/chat-view/TicketLink";
import { FleetSourceProvider } from "../shared/fleet/source.js";
import { ComposerDraftReleaser, composerDraftsHoldUncarried } from "../features/agent/index.ts";
import type { FleetSource } from "../shared/fleet/source.js";
import { BuildRevisionProvider } from "./BuildRevisionProvider.tsx";
import { ChatTranscriptPrefetch } from "./components/ChatTranscriptPrefetch.tsx";
import { ExpiredSignInBanner } from "./components/RouteStates.tsx";
import { AgentRolesContext, type AgentRolesClient } from "../shared/fleet/agent-roles.ts";
import { createSignInExpiryGuard } from "../features/transport/hello.ts";
import { createSentImageSource } from "../features/transport/sent-images.ts";
import { createTicketFactsSource } from "../features/transport/ticket-facts.ts";
import { JoinDialog } from "./components/JoinDialog.tsx";
import {
  AuthProvider,
  clearStoredAuthToken,
  storeAuthToken,
} from "./auth.ts";
import { router } from "./router.tsx";
import { Toaster } from "../shared/ui/index.ts";
import { resetAppSessionState } from "./session.js";
import type { AuthContext } from "./auth.ts";
import { LOCAL_SIGN_IN_STORAGE_KEY, SIGNED_OUT, SIGN_IN_RETRY_MS, SIGN_OUT_PENDING, SIGN_OUT_FAILED, clearLocalSignIn, endLocalSignIn, hasPendingSignOuts, readHostSignIn, readLocalSignIn, redeemSignInCode, reportSignInUse, retryPendingSignOuts } from "../features/transport/localSignIn.ts";
import { signedInAs } from "./startSignIn.ts";
import { browserServedLocation, isTunnelServedOrigin } from "./tunnelSession.ts";

const queryClient = new QueryClient();
const emptyAuthContext: AuthContext = {};

export interface AppProps {
  auth?: AuthContext;
  setSigningRequests?: (enabled: boolean) => void;
  fleetSource?: FleetSource;
  // A story or test drives the shell with its own lease transport; the live app builds its own
  // from the socket.
  leaseStore?: LeaseStateStore;
  claimLease?: (key: LeaseKey) => boolean;
  renewLease?: (key: LeaseKey, epoch: number) => boolean;
  releaseLease?: (key: LeaseKey, epoch: number) => boolean;
}

export function App({
  auth = emptyAuthContext,
  setSigningRequests,
  fleetSource,
  leaseStore,
  claimLease,
  renewLease,
  releaseLease,
}: AppProps): React.JSX.Element {
  const [token, setToken] = useState(auth.token);
  const [signInExpired, setSignInExpired] = useState(false);
  const signInExpiry = useMemo(() => createSignInExpiryGuard(setSignInExpired), []);
  const setManagedToken = useCallback((nextToken: string): void => {
    storeAuthToken(nextToken);
    setToken(nextToken);
  }, []);
  const [hostAuth, setHostAuth] = useState(auth);
  const { hostMode, signInMode } = hostAuth;
  const [localSignIn, setLocalSignIn] = useState(auth.localSignIn);
  const [signInNotice, setSignInNotice] = useState(auth.signInNotice);
  const clearSignInNotice = useCallback(() => setSignInNotice(undefined), []);
  const [needsSignOutRetry, setNeedsSignOutRetry] = useState(() => auth.signInNotice === SIGN_OUT_PENDING || hasPendingSignOuts());
  const forgetManagedToken = useCallback((notice?: string): void => {
    clearStoredAuthToken();
    setToken(undefined);
    if (localSignIn !== undefined) clearLocalSignIn(localSignIn);
    setLocalSignIn(undefined);
    setSignInNotice(notice);
  }, [localSignIn]);
  const checkSignIn = useCallback(async (notice?: string) => {
    const held = readLocalSignIn();
    const host = await readHostSignIn(held);
    if (readLocalSignIn() !== held) return "unreachable";
    const served = browserServedLocation();
    const next = signedInAs(host, served !== undefined && isTunnelServedOrigin(served), held, notice);
    if (next === undefined) return "unreachable";
    if (next.discard && held !== undefined) clearLocalSignIn(held);
    if (host === "ended") {
      clearStoredAuthToken();
      setToken(undefined);
    }
    setSigningRequests?.(next.auth.signInMode === "local");
    setLocalSignIn(next.auth.localSignIn);
    setSignInNotice(next.auth.signInNotice);
    setHostAuth(next.auth);
    return "reachable";
  }, [setSigningRequests]);
  const enterCode = useCallback(async (code: string): Promise<string | undefined> => {
    const traded = await redeemSignInCode(code);
    if ("problem" in traded) return traded.problem;
    if (await checkSignIn() === "unreachable" && readLocalSignIn() === traded.signIn) {
      setLocalSignIn(traded.signIn);
    }
    if (hasPendingSignOuts()) setNeedsSignOutRetry(true);
    return undefined;
  }, [checkSignIn]);
  const endLocalSession = useCallback((): boolean => {
    const held = readLocalSignIn();
    if (held === undefined) return false;
    const ending = endLocalSignIn(held);
    forgetManagedToken();
    void ending.then((notice) => {
      if (notice === SIGN_OUT_PENDING) setNeedsSignOutRetry(true);
      if (readLocalSignIn() === undefined || readLocalSignIn() === held) setSignInNotice(notice);
    }, (error: unknown) => {
      console.error("Could not end the local sign-in", error);
      setSignInNotice(SIGN_OUT_FAILED);
    });
    return true;
  }, [forgetManagedToken]);
  useEffect(() => {
    if (signInMode !== "local-unavailable") return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (): void => {
      timer = setTimeout(() => {
        void checkSignIn().catch((error: unknown) => {
          console.warn("Could not refresh the sign-in", error);
        }).finally(() => { if (!stopped) schedule(); });
      }, SIGN_IN_RETRY_MS);
    };
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [checkSignIn, signInMode]);
  useEffect(() => {
    if (!needsSignOutRetry) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retry = async (): Promise<void> => {
      const finished = await retryPendingSignOuts();
      if (stopped) return;
      if (finished) {
        setSignInNotice((notice) => notice === SIGN_OUT_PENDING ? SIGNED_OUT : notice);
        setNeedsSignOutRetry(false);
      } else {
        timer = setTimeout(tryAgain, SIGN_IN_RETRY_MS);
      }
    };
    const tryAgain = (): void => {
      void retry().catch((error: unknown) => { console.error("Could not retry sign-out", error); });
    };
    timer = setTimeout(tryAgain, SIGN_IN_RETRY_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [needsSignOutRetry]);
  useEffect(() => localSignIn === undefined ? undefined : reportSignInUse(window, localSignIn), [localSignIn]);
  // Another tab of this browser signed in or out.
  useEffect(() => {
    if (signInMode !== "local" && signInMode !== "local-unavailable") return undefined;
    const follow = ({ key }: StorageEvent): void => {
      if (key !== LOCAL_SIGN_IN_STORAGE_KEY && key !== null) return;
      const next = readLocalSignIn();
      if (next === undefined) {
        forgetManagedToken();
        const pending = hasPendingSignOuts();
        if (pending) setNeedsSignOutRetry(true);
        if (pending) setSignInNotice(SIGN_OUT_PENDING);
        void checkSignIn(pending ? SIGN_OUT_PENDING : SIGNED_OUT).then((reading) => {
          if (reading === "unreachable" && readLocalSignIn() === undefined && !pending) setSignInNotice(SIGNED_OUT);
        }, (error: unknown) => { console.warn("Could not refresh the sign-in after sign-out", error); });
      } else {
        void checkSignIn().catch((error: unknown) => { console.warn("Could not refresh the sign-in after a storage change", error); });
      }
    };
    window.addEventListener("storage", follow);
    if (readLocalSignIn() !== localSignIn && (localSignIn !== undefined || signInMode === "local")) {
      follow(new StorageEvent("storage", { key: LOCAL_SIGN_IN_STORAGE_KEY }));
    }
    return () => window.removeEventListener("storage", follow);
  }, [checkSignIn, forgetManagedToken, localSignIn, signInMode]);
  const accessSession = hostAuth.accessSession === true;
  const managedAuth = useMemo<AuthContext>(() => ({
    ...(token === undefined ? {} : { token }),
    ...(accessSession ? { accessSession: true, signInExpiry, signInExpired } : {}),
    ...(signInMode === undefined ? {} : { signInMode }),
    ...(hostMode === undefined ? {} : { hostMode }),
    ...(signInNotice === undefined ? {} : { signInNotice, clearSignInNotice }),
    ...(signInMode === "local" ? { localSignIn, enterCode } : {}),
    ...(localSignIn === undefined ? {} : { checkSignIn }),
    endLocalSession,
    setToken: setManagedToken,
    forgetToken: forgetManagedToken,
  }), [accessSession, checkSignIn, clearSignInNotice, endLocalSession, enterCode, hostMode, localSignIn, signInMode, signInNotice, forgetManagedToken, setManagedToken, signInExpired, signInExpiry, token]);

  if (fleetSource === undefined) {
    return (
      <>
        <LiveApp auth={managedAuth} />
        {signInExpired ? <ExpiredSignInBanner /> : null}
      </>
    );
  }

  return (
    <AppContent
      auth={managedAuth}
      cancelWaiting={undefined}
      fleetSource={fleetSource}
      {...(leaseStore === undefined ? {} : { leaseStore })}
      {...(claimLease === undefined ? {} : { claimLease })}
      {...(renewLease === undefined ? {} : { renewLease })}
      {...(releaseLease === undefined ? {} : { releaseLease })}
    />
  );
}

function LiveApp({ auth }: { auth: AuthContext }): React.JSX.Element {
  const railGroups = useMemo(() => new RailGroupsStore(), []);
  const {
    answerJoin,
    source,
    usage,
    trackedWork,
    operatorAsks,
    stuckStarts,
    agentRestarts,
    agentRoles,
    terminals,
    machineUpdates,
    saveMachineName,
    fleetHealth,
    publishApproval,
    nodeId: sidecarNodeId,
    leaseStore,
    claimLease,
    renewLease,
    releaseLease,
    sendStore,
    keyboardStore,
    answerStore,
    spawnStore,
    killStore,
    forgetStore,
    renameStore,
    parentStore,
    restartStore,
    directoryStore,
    directoryResolveStore,
    corpusStore,
    status,
    requestCorpusStatus,
    requestCorpusListing,
    readCorpus,
    cancelCorpus,
    inboxStore,
    requestInbox,
    promoteInbox,
    discardInbox,
    sendInput,
    sendKeys,
    sendTerminalReply,
    takeoverAvailable,
    effortKeysAvailable,
    compact,
    sessionCommandsAvailable,
    sendSessionCommand,
    sendPrompt,
    clearInputLine,
    cancelWaiting,
    attachmentsNegotiated,
    sendAnswer,
    spawnAgent,
    sendKill,
    killTakeoverAvailable,
    sendForget,
    sendRename,
    sendPaneSize,
    sendParent,
    sendRestart,
    restartAvailable,
    listDirectory,
    resolveDirectory,
    pastConversationsStore,
    listSessions,
    paneRecentStore,
    readPaneRecent,
    chatTranscript,
    glossary,
    close,
  } = useLiveFleetSource(auth, railGroups);
  const ticketToken = auth.accessSession ? undefined : auth.token;
  const ticketFacts = useMemo(() => createTicketFactsSource(ticketToken), [ticketToken]);
  const sentImages = useMemo(() => createSentImageSource(ticketToken), [ticketToken]);
  const resetFleetSource = useCallback((): void => {
    source.reset();
  }, [source]);
  const inboxTransport = useMemo<CorpusInboxTransport>(() => ({
    store: inboxStore,
    ready: status === "authenticated",
    requestInbox,
    promote: promoteInbox,
    discard: discardInbox,
  }), [discardInbox, inboxStore, promoteInbox, requestInbox, status]);
  return (
    <BuildRevisionProvider
      connectionStatus={status}
      fleetSource={source}
      isOpen={() => sendStore.hasPending() || answerStore.hasPending() || spawnStore.hasPending()
        || hasDraftImages() || composerDraftsHoldUncarried(sendStore)}
    >
      <JoinDialog source={source} answerJoin={answerJoin} />
      <ChatTranscriptProvider value={chatTranscript}>
      <GlossaryProvider source={glossary}>
      <TicketFactsProvider source={ticketFacts}>
      <SentImagesProvider source={sentImages} viewer={SentImageDialog}>
      <AppContent
        auth={auth}
        corpusHostNodeId={sidecarNodeId}
        inboxTransport={inboxTransport}
        claimLease={claimLease}
        fleetSource={source}
        usage={usage}
        trackedWork={trackedWork}
        operatorAsks={operatorAsks}
        railGroups={railGroups}
        stuckStarts={stuckStarts}
        agentRestarts={agentRestarts}
        agentRoles={agentRoles}
        terminals={terminals}
        machineUpdates={machineUpdates}
        saveMachineName={saveMachineName}
        fleetHealth={fleetHealth}
        publishApproval={publishApproval}
        leaseStore={leaseStore}
        sendStore={sendStore}
        keyboardStore={keyboardStore}
        answerStore={answerStore}
        spawnStore={spawnStore}
        killStore={killStore}
        forgetStore={forgetStore}
        renameStore={renameStore}
        parentStore={parentStore}
        restartStore={restartStore}
        directoryStore={directoryStore}
        directoryResolveStore={directoryResolveStore}
        renewLease={renewLease}
        releaseLease={releaseLease}
        sendInput={sendInput}
        sendKeys={sendKeys}
        sendTerminalReply={sendTerminalReply}
        takeoverAvailable={takeoverAvailable}
        effortKeysAvailable={effortKeysAvailable}
        compact={compact}
        sessionCommandsAvailable={sessionCommandsAvailable}
        sendSessionCommand={sendSessionCommand}
        sendPrompt={sendPrompt}
        clearInputLine={clearInputLine}
        cancelWaiting={cancelWaiting}
        attachmentsNegotiated={attachmentsNegotiated}
        sendAnswer={sendAnswer}
        spawnAgent={spawnAgent}
        sendKill={sendKill}
        killTakeoverAvailable={killTakeoverAvailable}
        sendForget={sendForget}
        sendRename={sendRename}
        {...(sendPaneSize === undefined ? {} : { sendPaneSize })}
        sendParent={sendParent}
        sendRestart={sendRestart}
        restartAvailable={restartAvailable}
        listDirectory={listDirectory}
        resolveDirectory={resolveDirectory}
        pastConversationsStore={pastConversationsStore}
        listSessions={listSessions}
        paneRecentStore={paneRecentStore}
        readPaneRecent={readPaneRecent}
        corpusStore={corpusStore}
        corpusReady={status === "authenticated"}
        requestCorpusStatus={requestCorpusStatus}
        requestCorpusListing={requestCorpusListing}
        readCorpus={readCorpus}
        cancelCorpus={cancelCorpus}
        closeSocket={close}
        resetFleetSource={resetFleetSource}
      />
      </SentImagesProvider>
      </TicketFactsProvider>
      </GlossaryProvider>
      </ChatTranscriptProvider>
    </BuildRevisionProvider>
  );
}

function AppContent({
  auth,
  corpusHostNodeId,
  inboxTransport,
  fleetSource,
  usage,
  trackedWork,
  operatorAsks,
  railGroups,
  stuckStarts,
  agentRestarts,
  agentRoles,
  terminals,
  machineUpdates,
  saveMachineName,
  fleetHealth,
  publishApproval,
  leaseStore,
  sendStore,
  keyboardStore,
  answerStore,
  spawnStore,
  killStore,
  forgetStore,
  renameStore,
  parentStore,
  restartStore,
  claimLease,
  renewLease,
  releaseLease,
  sendInput,
  sendKeys,
  sendTerminalReply,
  takeoverAvailable,
  effortKeysAvailable,
  compact,
  sessionCommandsAvailable,
  sendSessionCommand,
  sendPrompt,
  clearInputLine,
  cancelWaiting,
  attachmentsNegotiated,
  sendAnswer,
  spawnAgent,
  sendKill,
  killTakeoverAvailable,
  sendForget,
  sendRename,
  sendPaneSize,
  sendParent,
  sendRestart,
  restartAvailable,
  directoryStore,
  directoryResolveStore,
  corpusStore,
  corpusReady,
  requestCorpusStatus,
  requestCorpusListing,
  readCorpus,
  cancelCorpus,
  listDirectory,
  resolveDirectory,
  pastConversationsStore,
  listSessions,
  paneRecentStore,
  readPaneRecent,
  closeSocket,
  resetFleetSource,
}: {
  auth: AuthContext;
  corpusHostNodeId?: string | undefined;
  inboxTransport?: CorpusInboxTransport;
  fleetSource: FleetSource;
  usage?: UsageReader;
  trackedWork?: TrackedWorkReader;
  operatorAsks?: OperatorAskClient;
  railGroups?: RailGroupsStore;
  stuckStarts?: StuckStartsClient | undefined;
  agentRestarts?: AgentRestartsClient | undefined;
  agentRoles?: AgentRolesClient;
  terminals?: TerminalClient;
  machineUpdates?: MachineUpdateClient;
  saveMachineName?: SaveMachineName | undefined;
  fleetHealth?: FleetHealthReader;
  publishApproval?: PublishApprovalControl;
  leaseStore?: LeaseStateStore;
  sendStore?: SendStateStore;
  keyboardStore?: KeyboardStateStore;
  answerStore?: AnswerStateStore;
  spawnStore?: SpawnStateStore;
  killStore?: KillStateStore;
  forgetStore?: ForgetStateStore;
  renameStore?: RenameStateStore;
  parentStore?: ParentStateStore;
  restartStore?: RestartStateStore;
  directoryStore?: import("../features/spawn/directory.ts").DirectoryListingStore;
  directoryResolveStore?: import("../features/spawn/directory.ts").DirectoryResolveStore;
  corpusStore?: CorpusStateStore;
  corpusReady?: boolean;
  claimLease?: (key: LeaseKey) => boolean;
  renewLease?: (key: LeaseKey, epoch: number) => boolean;
  releaseLease?: (key: LeaseKey, epoch: number) => boolean;
  sendInput?: SendTransportContextValue["sendInput"];
  sendKeys?: SendTransportContextValue["sendKeys"];
  sendTerminalReply?: SendTransportContextValue["sendTerminalReply"];
  takeoverAvailable?: SendTransportContextValue["takeoverAvailable"];
  effortKeysAvailable?: SendTransportContextValue["effortKeysAvailable"];
  compact?: SendTransportContextValue["compact"];
  sessionCommandsAvailable?: SendTransportContextValue["sessionCommandsAvailable"];
  sendSessionCommand?: SendTransportContextValue["sendSessionCommand"];
  sendPrompt?: SendTransportContextValue["sendPrompt"];
  clearInputLine?: SendTransportContextValue["clearInputLine"];
  cancelWaiting: SendTransportContextValue["cancelWaiting"] | undefined;
  attachmentsNegotiated?: SendTransportContextValue["attachmentsNegotiated"];
  sendAnswer?: AnswerTransportContextValue["sendAnswer"];
  spawnAgent?: SpawnTransportContextValue["spawnAgent"];
  sendKill?: KillTransportContextValue["sendKill"];
  killTakeoverAvailable?: KillTransportContextValue["takeoverAvailable"];
  sendForget?: ForgetTransportContextValue["sendForget"];
  sendRename?: RenameTransportContextValue["sendRename"];
  sendPaneSize?: SendPaneSize;
  sendParent?: ParentTransport["sendParent"];
  sendRestart?: RestartTransportContextValue["sendRestart"];
  restartAvailable?: RestartTransportContextValue["restartAvailable"];
  listDirectory?: (nodeId: string, relativePath: string) => string | null;
  resolveDirectory?: (nodeId: string, path: string) => string | null;
  pastConversationsStore?: PastConversationsStore;
  listSessions?: (nodeId: string, kind: SessionListKind, workingDirectory: string) => string | null;
  paneRecentStore?: PaneRecentStore;
  readPaneRecent?: PaneRecentTransportContextValue["readRecent"];
  requestCorpusStatus?: CorpusTransportContextValue["requestStatus"];
  requestCorpusListing?: CorpusTransportContextValue["requestListing"];
  readCorpus?: CorpusTransportContextValue["readDocument"];
  cancelCorpus?: NonNullable<CorpusTransportContextValue["cancelDocument"]>;
  closeSocket?: () => void;
  resetFleetSource?: () => void;
}): React.JSX.Element {
  const fallbackLeaseStore = useMemo(() => new LeaseStateStore(), []);
  const fallbackSendStore = useMemo(() => new SendStateStore(), []);
  const fallbackKeyboardStore = useMemo(() => new KeyboardStateStore(), []);
  const fallbackAnswerStore = useMemo(() => new AnswerStateStore(), []);
  const fallbackSpawnStore = useMemo(() => new SpawnStateStore(), []);
  const fallbackKillStore = useMemo(() => new KillStateStore(), []);
  const activeLeaseStore = leaseStore ?? fallbackLeaseStore;
  const activeSendStore = sendStore ?? fallbackSendStore;
  const activeKeyboardStore = keyboardStore ?? fallbackKeyboardStore;
  const activeAnswerStore = answerStore ?? fallbackAnswerStore;
  const activeSpawnStore = spawnStore ?? fallbackSpawnStore;
  const activeKillStore = killStore ?? fallbackKillStore;
  const fallbackForgetStore = useMemo(() => new ForgetStateStore(), []);
  const activeForgetStore = forgetStore ?? fallbackForgetStore;
  const fallbackParentStore = useMemo(() => new ParentStateStore(), []);
  const parentTransport = useMemo<ParentTransport>(() => ({ store: parentStore ?? fallbackParentStore, sendParent: sendParent ?? (() => false) }), [fallbackParentStore, parentStore, sendParent]);
  const fallbackRenameStore = useMemo(() => new RenameStateStore(), []);
  const activeRenameStore = renameStore ?? fallbackRenameStore;
  const fallbackRestartStore = useMemo(() => new RestartStateStore(), []);
  const activeRestartStore = restartStore ?? fallbackRestartStore;
  const fallbackDirectoryStore = useMemo(() => new DirectoryListingStore(), []);
  const fallbackDirectoryResolveStore = useMemo(() => new DirectoryResolveStore(), []);
  const fallbackInboxTransport = useMemo(createOfflineInboxTransport, []);
  const activeDirectoryStore = directoryStore ?? fallbackDirectoryStore;
  const activeDirectoryResolveStore = directoryResolveStore ?? fallbackDirectoryResolveStore;
  const fallbackPastConversationsStore = useMemo(() => new PastConversationsStore(), []);
  const activePastConversationsStore = pastConversationsStore ?? fallbackPastConversationsStore;
  const fallbackCorpusStore = useMemo(() => new CorpusStateStore(), []);
  const activeCorpusStore = corpusStore ?? fallbackCorpusStore;
  const fallbackPaneRecentStore = useMemo(() => new PaneRecentStore(), []);
  const activePaneRecentStore = paneRecentStore ?? fallbackPaneRecentStore;
  const clearSession = useCallback((): void => {
    transportReporter.signOut();
    closeSocket?.();
    resetAppSessionState({
      queryClient,
      leaseStore: activeLeaseStore,
      sendStore: activeSendStore,
      keyboardStore: activeKeyboardStore,
      spawnStore: activeSpawnStore,
      killStore: activeKillStore,
      directoryStore: activeDirectoryStore,
      paneRecentStore: activePaneRecentStore,
      resetFleetSource,
      resetChatTranscripts: resetChatTranscriptCaches,
    });
    activeCorpusStore.clear();
    activeForgetStore.reset();
  }, [
    activeForgetStore,
    activeKillStore,
    activeLeaseStore,
    activeDirectoryStore,
    activeCorpusStore,
    activePaneRecentStore,
    activeSendStore,
    activeKeyboardStore,
    activeSpawnStore,
    closeSocket,
    resetFleetSource,
  ]);
  const forgetToken = useCallback((notice?: string): void => {
    clearSession();
    auth.forgetToken?.(notice);
  }, [auth, clearSession]);
  // The host or another tab can end the sign-in too, and neither calls forgetToken.
  const { localSignIn } = auth;
  const heldSignIn = useRef(localSignIn);
  useEffect(() => {
    const ended = heldSignIn.current !== undefined && localSignIn === undefined;
    heldSignIn.current = localSignIn;
    if (ended) clearSession();
  }, [clearSession, localSignIn]);
  const contentAuth = useMemo<AuthContext>(() => ({
    ...auth,
    forgetToken,
  }), [auth, forgetToken]);
  const leaseTransport = useMemo<LeaseTransportContextValue>(() => ({
    store: activeLeaseStore,
    claimLease: claimLease ?? (() => false),
    releaseLease: releaseLease ?? (() => false),
    ...(renewLease === undefined ? {} : { renewLease }),
    ...(takeoverAvailable === undefined ? {} : { takeoverAvailable }),
  }), [activeLeaseStore, claimLease, releaseLease, renewLease, takeoverAvailable]);
  const sendTransport = useMemo<SendTransportContextValue>(() => ({
    store: activeSendStore,
    keyboardStore: activeKeyboardStore,
    sendInput: sendInput ?? (() => false),
    sendKeys: sendKeys ?? (() => false),
    ...(sendTerminalReply === undefined ? {} : { sendTerminalReply }),
    ...(takeoverAvailable === undefined ? {} : { takeoverAvailable }),
    ...(effortKeysAvailable === undefined ? {} : { effortKeysAvailable }),
    ...(compact === undefined ? {} : { compact }),
    ...(sessionCommandsAvailable === undefined ? {} : { sessionCommandsAvailable }),
    ...(sendSessionCommand === undefined ? {} : { sendSessionCommand }),
    sendPrompt: sendPrompt ?? (() => false),
    attachmentsNegotiated: attachmentsNegotiated ?? (() => false),
    ...(clearInputLine === undefined ? {} : { clearInputLine }),
    ...(cancelWaiting === undefined ? {} : { cancelWaiting }),
  }), [
    clearInputLine,
    cancelWaiting,
    activeKeyboardStore,
    activeSendStore,
    attachmentsNegotiated,
    sendInput,
    sendKeys,
    sendPrompt,
    sendTerminalReply,
    takeoverAvailable,
    effortKeysAvailable,
    compact,
    sessionCommandsAvailable,
    sendSessionCommand,
  ]);
  const answerTransport = useMemo<AnswerTransportContextValue>(() => ({
    store: activeAnswerStore,
    sendAnswer: sendAnswer ?? (() => null),
  }), [activeAnswerStore, sendAnswer]);
  const spawnTransport = useMemo<SpawnTransportContextValue>(() => ({
    store: activeSpawnStore,
    spawnAgent: spawnAgent ?? (() => null),
  }), [activeSpawnStore, spawnAgent]);
  const killTransport = useMemo<KillTransportContextValue>(() => ({
    store: activeKillStore,
    sendKill: sendKill ?? (() => false),
    ...(killTakeoverAvailable === undefined ? {} : { takeoverAvailable: killTakeoverAvailable }),
  }), [activeKillStore, killTakeoverAvailable, sendKill]);
  const forgetTransport = useMemo<ForgetTransportContextValue>(() => ({
    store: activeForgetStore,
    sendForget: sendForget ?? (() => false),
  }), [activeForgetStore, sendForget]);
  const renameTransport = useMemo<RenameTransportContextValue>(() => ({
    store: activeRenameStore,
    sendRename: sendRename ?? (() => false),
  }), [activeRenameStore, sendRename]);
  const restartTransport = useMemo<RestartTransportContextValue>(() => ({
    store: activeRestartStore,
    sendRestart: sendRestart ?? (() => false),
    restartAvailable: restartAvailable ?? (() => false),
  }), [activeRestartStore, restartAvailable, sendRestart]);
  const corpusTransport = useMemo<CorpusTransportContextValue>(() => ({
    store: activeCorpusStore,
    hostNodeId: corpusHostNodeId,
    ready: corpusReady ?? false,
    requestStatus: requestCorpusStatus ?? (() => null),
    requestListing: requestCorpusListing ?? (() => null),
    readDocument: readCorpus ?? (() => null),
    cancelDocument: cancelCorpus ?? (() => undefined),
  }), [activeCorpusStore, cancelCorpus, corpusHostNodeId, corpusReady, readCorpus, requestCorpusListing, requestCorpusStatus]);
  const paneRecentTransport = useMemo<PaneRecentTransportContextValue>(() => ({
    store: activePaneRecentStore,
    readRecent: readPaneRecent ?? unconnectedRecentReader(activePaneRecentStore),
  }), [activePaneRecentStore, readPaneRecent]);

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider value={contentAuth}>
        <LeaseProvider value={leaseTransport}>
            <SendProvider value={sendTransport}>
              <AnswerProvider value={answerTransport}>
                <SpawnProvider value={spawnTransport}>
                  <DirectoryProvider value={{ store: activeDirectoryStore, resolveStore: activeDirectoryResolveStore, listDirectory: listDirectory ?? (() => null), resolveDirectory: resolveDirectory ?? (() => null), pastConversationsStore: activePastConversationsStore, listSessions: listSessions ?? (() => null) }}>
                    <PaneRecentProvider value={paneRecentTransport}>
                    <KillProvider value={killTransport}>
                      <ForgetProvider value={forgetTransport}>
                        <RenameProvider value={renameTransport}>
                        <PaneSizeContext.Provider value={sendPaneSize ?? null}>
                        <ParentContext.Provider value={parentTransport}>
                        <RestartProvider value={restartTransport}>
                        <CorpusProvider value={corpusTransport}>
                          <CorpusInboxProvider value={inboxTransport ?? fallbackInboxTransport}>
                            <FleetSourceProvider source={fleetSource}>
                              <LocalSignInsProvider>
                              <ComposerDraftReleaser />
                              {/* At the top, where a phone's toast leaves the message box and Send free. */}
                              <Toaster position="top-center" />
                              <ChatTranscriptPrefetch />
                              <OperatorAskProvider client={operatorAsks}>
                                <AskNotifier router={router} />
                                <TerminalProvider value={terminals}>
                                <MachineUpdateProvider value={machineUpdates}>
                                <AgentRolesContext.Provider value={agentRoles}>
                                <StuckStartsProvider value={stuckStarts}>
                                <AgentRestartsProvider value={agentRestarts}>
                                  <RailGroupsContext.Provider value={railGroups}>
                                    <MachineNameSaveContext.Provider value={saveMachineName}>
                                      <RouterProvider router={router} context={{ auth: contentAuth, corpus: corpusTransport, usage, trackedWork, fleetHealth, publishApproval }} />
                                    </MachineNameSaveContext.Provider>
                                  </RailGroupsContext.Provider>
                                </AgentRestartsProvider>
                                </StuckStartsProvider>
                                </AgentRolesContext.Provider>
                                </MachineUpdateProvider>
                                </TerminalProvider>
                              </OperatorAskProvider>
                              </LocalSignInsProvider>
                            </FleetSourceProvider>
                          </CorpusInboxProvider>
                        </CorpusProvider>
                        </RestartProvider>
                        </ParentContext.Provider>
                        </PaneSizeContext.Provider>
                        </RenameProvider>
                      </ForgetProvider>
                    </KillProvider>
                    </PaneRecentProvider>
                  </DirectoryProvider>
                </SpawnProvider>
              </AnswerProvider>
            </SendProvider>
        </LeaseProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
