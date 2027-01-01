export {
  composeSidecar,
  type ComposeSidecarOptions,
  type ComposedSidecar,
} from "./compose.ts";
export {
  CONNECTOR_UPLINK_PATH,
  ConnectorUplinkServer,
  ObservationUnavailableError,
  StaticMachineRegistry,
  type ConnectorUplinkServerOptions,
  type MachineCredentialVerifier,
} from "./connector-uplink/index.ts";
export { AGENT_CLI_START_REFUSAL_CODES, GATEWAY_UNREACHABLE_FAILURE, GEMINI_MODEL_MISMATCH_FAILURE, GEMINI_REFUSED_FAILURE, GEMINI_ROUTE_UNUSABLE_FAILURE, GEMINI_UNCONFIRMED_FAILURE } from "./spawn/start-refusal-codes.ts";
export { STARTUP_SCREEN_LINES, startupClassifiers } from "./spawn-relay.ts";
export { isKnownStartupScreen } from "./router/startup-asks.ts";
export {
  attachPane,
  PaneBaselineTimeoutError,
  PaneFrameRing,
  PaneFrameTooLargeError,
  type PaneAttachClient,
  type PaneAttachHandle,
  type PaneAttachOptions,
  type PaneBaselineReason,
  type PaneFrame,
  type PaneFrameAdmission,
  type PaneFrameChain,
  type PaneFrameListener,
  type PaneFrameSource,
  type PaneStreamMessage,
} from "./attach/index.ts";
export {
  UnavailablePaneSourceProvider,
  type PaneSourceOpenResult,
  type PaneSourceProvider,
  type PaneSourceTarget,
} from "./attach/pane-sources.ts";
export * from "./daemon/index.ts";
export * from "./directory/index.ts";
export * from "./feed/index.ts";
export {
  runClientHello,
  runServerHello,
  type ClientHelloOptions,
  type HelloResult,
  type ServerHelloOptions,
} from "./handshake/hello.ts";
export * from "./lease/index.ts";
export { FEED_LOST_BEFORE_KILL_WRITE } from "./kill/index.ts";
export * from "./router/index.ts";
export { localPersonCaller, requirePersonFor } from "./person-check-http.ts";
export type { PersonCheckProof } from "./person-check.ts";
export { savePersonRecoveryPermit, savePersonSetupPermit } from "./person-check-store.ts";
export {
  SIDECAR_VERSION,
  startSidecar,
  type SidecarAddress,
  type SidecarConfig,
  type SidecarHandle,
  type SidecarConnection,
  type StartSidecarOptions,
} from "./sidecar.ts";
export { createNodeRevocationStateFilesystem, DurableRevocationStore, nodeRevocationStateFilesystem, RevocationStateLockedError, UNNAMED_STATE_HOLDER } from "./connector-uplink/revocation-store.ts";
export {
  hasHostInboxTables, hostInboxStorage, mergeRestoredInboxNotices, openInbox, PENDING_RESET_NOTICE_SQL, purgeExpiredInboxRows, readInboxNoticeSnapshot,
  type HostInboxAddress, type HostInboxCursor, type HostInboxItem, type HostInboxNoticeKey,
  type HostInboxOwner, type HostInboxReceipt, type HostInboxSend, type InboxNoticeSnapshot,
} from "./director-inbox.ts";
export { openAsks, operatorAskDisposition } from "./operator-asks.ts";
export { reconcileAskImages } from "./sent-images.ts";
export { existingDatabaseUri } from "./sqlite-uri.ts";
export { openOperatorRulings } from "./operator-rulings.ts";
export { upgradeLaneAttempts } from "./spawn/reservations.ts";
export { TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath } from "./tracked-work-store.ts";

export { openPersonCheckStore, personCheckLatchNameForScope } from "./person-check-store.ts";
export { rehearsesStore } from "./rehearsal.ts";
