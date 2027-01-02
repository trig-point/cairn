import { z as zod } from "zod";
import {
  directorInboxReportSchema,
  directorInboxStatusSchema,
  directorInboxEntryBodySchema,
  hostInboxEntrySchema,
  liveFaultSchema,
} from "../director-inbox.ts";
import {
  pullRequestAuthorshipSchema,
} from "../pull-request-authorship.ts";
import {
  mergeCheckAnswerSchema,
  verdictScopeSchema,
  packetSummariesSchema,
  pullVerificationSchema,
} from "../github-pull-request.ts";
import {
  workflowOverrideSchema,
  boardSettingChangeRequestSchema,
} from "../tracked-work.ts";
import type {
  LocalSignInsChangedMessage,
  FleetHealthGetMessage,
  FleetHealthSnapshotMessage,
  TerminalOpenMessage,
  TerminalKeysMessage,
  TerminalKeysAcceptedMessage,
  TerminalCloseMessage,
  TerminalListSubscribeMessage,
  TerminalOpenedMessage,
  TerminalClosedMessage,
  TerminalListMessage,
  TerminalRecentReadMessage,
  TerminalRecentMessage,
  FleetRailGroupsRequestMessage,
  FleetRailGroupsSnapshotMessage,
  AgentRolesRequestMessage,
  AgentRolesSnapshotMessage,
  DirectorRoleRequestMessage,
  DirectorRoleResultMessage,
  DirectorPaneSizeRequestMessage,
  DirectorPaneSizeResultMessage,
  DirectorCrewRequestMessage,
  DirectorCrewResultMessage,
  RepositoryRenameRequestMessage,
  RepositoryRenameResultMessage,
  DirectorInboxRequestMessage,
  DirectorInboxResultMessage,
  FleetAgentsRequestMessage,
  FleetAgentsResultMessage,
  AgentInboxRequestMessage,
  AgentInboxResultMessage,
  AgentPreviousConversationRequestMessage,
  AgentPreviousConversationResultMessage,
  WorkflowChangeRequestMessage,
  WorkflowChangeResultMessage,
  DesignDecisionRequestMessage,
  ReceiptCheckRequestMessage,
  ReceiptCheckResultMessage,
  DesignDecisionResultMessage,
  PullRequestAgentRequestMessage,
  PullRequestAgentFindMessage,
  PullRequestAgentResultMessage,
  OperatorRulingRequestMessage,
  OperatorRulingResultMessage,
  OperatorAskRequestMessage,
  OperatorAskRunMessage,
  OperatorAskOutputMessage,
  MachineUpdateRunMessage,
  MachineUpdateCheckMessage,
  MachineUpdateOutputMessage,
  MachineUpdateSubscribeMessage,
  MachineUpdateResultMessage,
  MachineUpdateListMessage,
  OperatorAskResultMessage,
  UsageGetMessage,
  UsageSnapshotMessage,
  TrackedWorkPageGetMessage,
  TrackedWorkPageSnapshotMessage,
  TrackedWorkSummaryGetMessage,
  TrackedWorkSummarySnapshotMessage,
  TrackedWorkSliceGetMessage,
  TrackedWorkSliceSnapshotMessage,
  TrackedWorkMayStartGetMessage,
  TrackedWorkMayStartResultMessage,
  TrackedWorkPullRequestMergeCheckMessage,
  TrackedWorkPullRequestMergeCheckResultMessage,
  TrackedWorkPullRequestGetMessage,
  TrackedWorkPullRequestResultMessage,
  TrackedWorkRegisterMessage,
  TrackedWorkRegisteredMessage,
  TrackedWorkRemoveMessage,
  TrackedWorkRemovedMessage,
  TrackedWorkOrchestratorSetMessage,
  TrackedWorkOrchestratorSavedMessage,
  TrackedWorkWorkflowSetMessage,
  TrackedWorkWorkflowSavedMessage,
  TrackedWorkLiftedStopsGetMessage,
  TrackedWorkLiftedStopsResultMessage,
  DirectorStartupAsksRequestMessage,
  DirectorStartupAsksResultMessage,
  LaneModelSettingsRequestMessage,
  LaneModelSettingsResultMessage,
  ReviewModelSettingsRequestMessage,
  ReviewModelSettingsResultMessage,
  DirectorGatewayRequestMessage,
  DirectorGatewayResultMessage,
  GatewayPauseRequestMessage,
  GatewayPauseResultMessage,
  GatewayMoveAgentsRequestMessage,
  GatewayMoveAgentsResultMessage,
  TrackedWorkDirectorRequestMessage,
  TrackedWorkDirectorResultMessage,
  TrackedWorkBoardSettingRequestMessage,
  TrackedWorkBoardSettingResultMessage,
  TrackedWorkWorkflowSettingRequestMessage,
  TrackedWorkWorkflowSettingResultMessage,
  GlossaryDefineMessage,
  GlossaryDefinitionMessage,
  FleetJoinAnswerMessage,
  FleetJoinResultMessage,
  UpdateNoticeMessage,
  FleetJoinRequestsMessage,
  HelloMessage,
  TransportDropMessage,
  AgentFeedSubscribeMessage,
  AgentFeedUnsubscribeMessage,
  PaneAttachMessage,
  PaneResizeMessage,
  PaneDetachMessage,
  PaneRecentReadMessage,
  AgentCommandRequestMessage,
  AgentMessageRequestMessage,
  AgentCompactRequestMessage,
  LaneCopiesRequestMessage,
  AgentRestartsRequestMessage,
  AgentSessionsListMessage,
  TranscriptReadMessage,
  TranscriptItemReadMessage,
  LeaseClaimMessage,
  LeaseRenewMessage,
  LeaseReleaseMessage,
  SessionInputMessage,
  SessionKeysMessage,
  OccurrenceKeysMessage,
  SessionPromptMessage,
  ReportStatusGetMessage,
  AgentSpawnMessage,
  AgentSpawnManagedMessage,
  AgentSpawnReleaseMessage,
  AgentSpawnStuckListMessage,
  AgentSpawnPlacementMessage,
  DirectoryListMessage,
  DirectoryResolveMessage,
  CorpusReadMessage,
  CorpusCancelMessage,
  CorpusListMessage,
  CorpusPrefixesMessage,
  CorpusStatusMessage,
  CorpusPublicationMessage,
  CorpusInboxMessage,
  CorpusApprovalMessage,
  ProfileReadMessage,
  ProfileProposeMessage,
  ProfileResultMessage,
  CorpusPromoteMessage,
  CorpusDiscardMessage,
  AgentKillMessage,
  AgentParentSetMessage,
  AgentTicketSetMessage,
  AgentPaneSizeSetMessage,
  FleetMachineNameSavedMessage,
  FleetMachineNameSetMessage,
  AgentRenameMessage,
  AgentRestartMessage,
  AgentModelRestartMessage,
  AgentSpeedRestartMessage,
  AgentForgetMessage,
  AgentQuestionAnswerMessage,
  ErrorMessage,
  TransportDropAckMessage,
  HelloAckMessage,
  AgentFeedStatusMessage,
  AgentStateMessage,
  AgentGoneMessage,
  PaneAttachedMessage,
  PaneSnapshotMessage,
  PaneOutputMessage,
  PaneResyncRequiredMessage,
  PaneResizedMessage,
  PaneDetachedMessage,
  PaneRecentMessage,
  AgentCommandResultMessage,
  AgentMessageResultMessage,
  AgentCompactResultMessage,
  LaneCopiesResultMessage,
  AgentRestartsResultMessage,
  AgentSessionsListedMessage,
  TranscriptPageMessage,
  TranscriptItemChunkMessage,
  LeaseGrantedMessage,
  LeaseRejectedMessage,
  LeaseReleasedMessage,
  LeaseTransferredMessage,
  InputAcceptedMessage,
  KeysAcceptedMessage,
  PromptAcceptedMessage,
  PromptDeliveredMessage,
  ReportStatusMessage,
  PromptPendingMessage,
  QuestionAnswerAcceptedMessage,
  AgentSpawnedMessage,
  AgentSpawnDeliveredMessage,
  AgentSpawnPendingMessage,
  AgentSpawnReleaseResultMessage,
  AgentSpawnStuckListedMessage,
  DirectoryListingMessage,
  DirectoryResolvedMessage,
  CorpusDocumentMessage,
  CorpusListingMessage,
  CorpusPrefixListingMessage,
  CorpusStateMessage,
  CorpusPublicationStateMessage,
  CorpusApprovalResultMessage,
  CorpusInboxListingMessage,
  CorpusPromotedMessage,
  CorpusDiscardedMessage,
  AgentKillAckMessage,
  AgentKillStalledMessage,
  AgentKillReportMessage,
  AgentForgetResultMessage,
  AgentParentSetResultMessage,
  AgentPaneSizeSetResultMessage,
  AgentTicketSetResultMessage,
  AgentRenameResultMessage,
  AgentRestartResultMessage,
  AgentModelRestartResultMessage,
  AgentSpeedRestartResultMessage,
  ClientMessage,
  ClientMessageType,
  ServerMessage,
  ServerMessageType,
  WireMessage,
  WireMessageType,
} from "./types.ts";

export const localSignInsChangedSchema = zod.object({
  "type": zod.literal("local-sign-ins-changed"),
  "requestId": zod.string().min(1).optional(),
}).strip();
export const fleetHealthGetSchema = zod.object({
  "type": zod.literal("fleet.health.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
}).strip();
export const fleetHealthSnapshotSchema = zod.object({
  "type": zod.literal("fleet.health.snapshot"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "readings": zod.array(zod.object({
    "kind": zod.string().regex(new RegExp("^[a-z][a-z0-9-]{0,63}$", "u")),
    "nodeId": zod.string().min(1),
    "route": zod.string().regex(new RegExp("^[a-z][a-z0-9-]{0,63}$", "u")).optional(),
    "source": zod.string().regex(new RegExp("^[a-z][a-z0-9-]{0,63}$", "u")),
    "state": zod.enum(["live", "unavailable", "unknown", "stale", "unsupported", "disabled"]),
    "reason": zod.enum(["feed-unavailable", "probe-failed", "probe-timeout", "no-reading", "expired", "upgrade-needed", "not-configured", "member-offline", "no-accounts"]).optional(),
    "ageMs": zod.number().int().min(0).max(2147483647),
    "expiresInMs": zod.number().int().min(0).max(2147483647),
  }).strip()).min(1),
  "laneCredentials": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "agent": zod.enum(["claude", "codex"]),
    "setup": zod.enum(["present", "missing", "unknown"]),
    "qualification": zod.enum(["allowed", "unavailable", "unknown"]),
    "authMode": zod.enum(["own-login", "gateway", "configured-route", "pane-key", "unknown"]),
    "cliVersion": zod.string().regex(new RegExp("^\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}(?:[-+][0-9A-Za-z.-]{1,32})?$", "u")).optional(),
    "providerAcceptance": zod.literal("unverified"),
    "ageMs": zod.number().int().min(0).max(2147483647),
    "expiresInMs": zod.number().int().min(0).max(2147483647),
    "localSignIn": zod.object({
      "state": zod.enum(["signed-in", "signed-out", "unknown", "stale"]),
      "source": zod.enum(["launch-preflight", "local-status"]),
      "ageMs": zod.number().int().min(0).max(2147483647),
      "expiresInMs": zod.number().int().min(0).max(2147483647),
    }).strip().optional(),
  }).strip()).optional(),
  "reviewCredentials": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "seat": zod.enum(["codex-gpt-6.2-sol", "sonnet", "conventions", "musewonder-1.0"]),
    "requiredAuthMode": zod.enum(["codex-chatgpt-file", "claude-first-party", "unknown"]),
    "platform": zod.enum(["supported", "process-containment-unavailable", "isolation-unqualified", "unknown"]),
    "policy": zod.enum(["allowed", "unavailable", "unknown"]),
    "version": zod.enum(["qualified", "unsupported", "unknown"]),
    "cliVersion": zod.string().regex(new RegExp("^\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}(?:[-+][0-9A-Za-z.-]{1,32})?$", "u")).optional(),
    "login": zod.enum(["signed-in", "unqualified", "unknown", "stale"]),
    "providerAcceptance": zod.literal("unverified"),
    "ageMs": zod.number().int().min(0).max(2147483647),
    "expiresInMs": zod.number().int().min(0).max(2147483647),
  }).strip()).optional(),
  "disks": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "name": zod.string().min(1),
    "use": zod.enum(["state", "lanes"]),
    "space": zod.object({
      "freeBytes": zod.number().int().min(0).max(9007199254740991),
      "totalBytes": zod.number().int().min(0).max(9007199254740991),
      "limitBytes": zod.number().int().min(0).max(9007199254740991),
      "low": zod.boolean(),
      "recovered": zod.boolean(),
    }).strip().optional(),
    "ageMs": zod.number().int().min(0).max(2147483647),
    "expiresInMs": zod.number().int().min(0).max(2147483647),
  }).strip()).optional(),
  "gatewayKeyFailures": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "balancer": zod.enum(["claude", "codex", "gemini"]),
    "reason": zod.enum(["no-answer", "refused", "unavailable", "install-unreadable", "container-unreachable", "container-mismatch", "store-unreadable", "delete-unconfirmed", "key-left", "key-not-given"]),
    "removedNodeIds": zod.array(zod.string().min(1)),
    "withoutKeyNodeIds": zod.array(zod.string().min(1)),
  }).strip()).optional(),
  "agentReportDiagnostics": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "agentKind": zod.enum(["claude", "codex", "muse", "gemini"]),
    "receiptFailureCount": zod.number().int().min(0).max(2147483647),
    "unknownShapeCount": zod.number().int().min(0).max(2147483647),
    "unverifiedVersion": zod.boolean(),
  }).strip()).optional(),
}).strip();
export const terminalOpenSchema = zod.object({
  "type": zod.literal("terminal.open"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
  "nodeId": zod.string().min(1),
  "workingDirectory": zod.string().min(1),
  "label": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")).optional(),
}).strip();
export const terminalKeysSchema = zod.object({
  "type": zod.literal("terminal.keys"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
  "data": zod.string().min(1),
}).strip();
export const terminalKeysAcceptedSchema = zod.object({
  "type": zod.literal("terminal.keys.accepted"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
}).strip();
export const terminalCloseSchema = zod.object({
  "type": zod.literal("terminal.close"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
  "stopUpdate": zod.literal(true).optional(),
}).strip();
export const terminalListSubscribeSchema = zod.object({
  "type": zod.literal("terminal.list.subscribe"),
  "requestId": zod.string().min(1),
}).strip();
export const terminalOpenedSchema = zod.object({
  "type": zod.literal("terminal.opened"),
  "requestId": zod.string().min(1),
  "terminal": zod.object({
    "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
    "nodeId": zod.string().min(1),
    "folder": zod.string().min(1),
    "label": zod.string(),
    "openedAt": zod.number().int().min(0),
    "state": zod.enum(["pending", "open"]),
    "paneId": zod.string().min(1).optional(),
    "terminalId": zod.string().min(1).optional(),
  }).strip(),
}).strip();
export const terminalClosedSchema = zod.object({
  "type": zod.literal("terminal.closed"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
  "alreadyGone": zod.boolean(),
}).strip();
export const terminalListSchema = zod.object({
  "type": zod.literal("terminal.list"),
  "requestId": zod.string().min(1),
  "terminals": zod.array(zod.object({
    "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
    "nodeId": zod.string().min(1),
    "folder": zod.string().min(1),
    "label": zod.string(),
    "openedAt": zod.number().int().min(0),
    "state": zod.enum(["pending", "open"]),
    "paneId": zod.string().min(1).optional(),
    "terminalId": zod.string().min(1).optional(),
  }).strip()),
}).strip();
export const terminalRecentReadSchema = zod.object({
  "type": zod.literal("terminal.recent.read"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
}).strip();
export const terminalRecentSchema = zod.object({
  "type": zod.literal("terminal.recent"),
  "requestId": zod.string().min(1),
  "id": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")),
  "text": zod.string(),
  "truncated": zod.boolean(),
  "coverage": zod.enum(["complete", "limit-reached", "screen-only", "unconfirmed"]).optional(),
}).strip();
export const fleetRailGroupsRequestSchema = zod.object({
  "type": zod.literal("fleet.rail-groups.request"),
  "requestId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("read"),
  }).strict(), zod.object({
    "action": zod.literal("replace"),
    "groups": zod.array(zod.object({
      "id": zod.string().min(1),
      "name": zod.string().min(1),
      "memberIds": zod.array(zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", "u"))),
      "expanded": zod.boolean(),
    }).strip()),
  }).strict(), zod.object({
    "action": zod.literal("import"),
    "groups": zod.array(zod.object({
      "id": zod.string().min(1),
      "name": zod.string().min(1),
      "memberIds": zod.array(zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", "u"))),
      "expanded": zod.boolean(),
    }).strip()),
  }).strict()]),
}).strip();
export const fleetRailGroupsSnapshotSchema = zod.object({
  "type": zod.literal("fleet.rail-groups.snapshot"),
  "requestId": zod.string().min(1).optional(),
  "groups": zod.array(zod.object({
    "id": zod.string().min(1),
    "name": zod.string().min(1),
    "memberIds": zod.array(zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", "u"))),
    "expanded": zod.boolean(),
  }).strip()),
}).strip();
export const agentRolesRequestSchema = zod.object({
  "type": zod.literal("agent.roles.request"),
  "requestId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("list"),
  }).strict(), zod.object({
    "action": zod.literal("set"),
    "ref": zod.object({
      "kind": zod.enum(["cairn", "session"]),
      "node": zod.string().min(1),
      "value": zod.string().min(1),
    }).strip(),
    "role": zod.enum(["orchestrator", "lane", "director"]),
  }).strict(), zod.object({
    "action": zod.literal("clear"),
    "ref": zod.object({
      "kind": zod.enum(["cairn", "session"]),
      "node": zod.string().min(1),
      "value": zod.string().min(1),
    }).strip(),
  }).strict()]),
}).strip();
export const agentRolesSnapshotSchema = zod.object({
  "type": zod.literal("agent.roles.snapshot"),
  "requestId": zod.string().min(1).optional(),
  "entries": zod.array(zod.object({
    "ref": zod.object({
      "kind": zod.enum(["cairn", "session"]),
      "node": zod.string().min(1),
      "value": zod.string().min(1),
    }).strip(),
    "role": zod.enum(["orchestrator", "lane", "director"]),
    "updatedAt": zod.string().min(1),
    "setByDirector": zod.object({
      "ref": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "name": zod.string().min(1).nullable(),
    }).strip().optional(),
  }).strip()),
}).strip();
export const directorRoleRequestSchema = zod.object({
  "type": zod.literal("director.role.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("set"),
    "nodeId": zod.string().min(1),
    "occurrenceId": zod.string().min(1),
  }).strict(), zod.object({
    "action": zod.literal("clear"),
    "nodeId": zod.string().min(1),
    "occurrenceId": zod.string().min(1),
  }).strict()]),
}).strict();
export const directorRoleResultSchema = zod.object({
  "type": zod.literal("director.role.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "refused"]),
  "reason": zod.string().min(1).optional(),
}).strict();
export const directorPaneSizeRequestSchema = zod.object({
  "type": zod.literal("director.pane-size.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("read"),
    "nodeId": zod.string().min(1),
    "occurrenceId": zod.string().min(1),
  }).strict(), zod.object({
    "action": zod.literal("keep"),
    "nodeId": zod.string().min(1),
    "occurrenceId": zod.string().min(1),
  }).strict(), zod.object({
    "action": zod.literal("release"),
    "nodeId": zod.string().min(1),
    "occurrenceId": zod.string().min(1),
  }).strict()]),
}).strict();
export const directorPaneSizeResultSchema = zod.object({
  "type": zod.literal("director.pane-size.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "refused"]),
  "state": zod.enum(["off", "kept", "setting", "cannot-keep"]).optional(),
  "reason": zod.string().min(1).optional(),
}).strict();
export const directorCrewRequestSchema = zod.object({
  "type": zod.literal("director.crew.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("add"),
    "crew": zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("remove"),
    "crew": zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u")),
  }).strict()]),
}).strict();
export const directorCrewResultSchema = zod.object({
  "type": zod.literal("director.crew.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "refused"]),
  "reason": zod.string().min(1).optional(),
}).strict();
export const repositoryRenameRequestSchema = zod.object({
  "type": zod.literal("repository.rename.request"),
  "requestId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("renamed"),
    "from": zod.string().min(1),
    "to": zod.string().min(1),
  }).strict(), zod.object({
    "action": zod.literal("forget"),
    "name": zod.string().min(1),
  }).strict()]),
}).strict();
export const repositoryRenameResultSchema = zod.object({
  "type": zod.literal("repository.rename.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "refused"]),
  "reason": zod.string().min(1),
}).strict();
export const directorInboxRequestSchema = zod.object({
  "type": zod.literal("director.inbox.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("post"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "body": directorInboxReportSchema,
  }).strict(), zod.object({
    "action": zod.literal("read"),
  }).strict(), zod.object({
    "action": zod.literal("ack"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("escalate"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("status-put"),
    "body": directorInboxStatusSchema,
  }).strict(), zod.object({
    "action": zod.literal("status-read"),
  }).strict()]),
}).strict();
export const directorInboxResultSchema = zod.object({
  "type": zod.literal("director.inbox.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("entry"),
    "entry": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "sender": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "director": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "postedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
      "body": directorInboxEntryBodySchema,
      "acknowledgedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).nullable(),
      "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).nullable(),
      "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
      "wakeProblem": zod.string().regex(new RegExp("^[\\s\\S]{1,200}$", "u")).optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("unread"),
    "entries": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "sender": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "director": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "postedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
      "body": directorInboxEntryBodySchema,
      "acknowledgedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).nullable(),
      "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).nullable(),
      "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
      "wakeProblem": zod.string().regex(new RegExp("^[\\s\\S]{1,200}$", "u")).optional(),
    }).strip()).max(20).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 8192, "Entries must fit in 8192 UTF-8 bytes"),
    "hasMore": zod.boolean(),
  }).strict(), zod.object({
    "kind": zod.literal("status-saved"),
  }).strict(), zod.object({
    "kind": zod.literal("status"),
    "snapshots": zod.array(zod.object({
      "sender": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "body": directorInboxStatusSchema,
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "unauthorized", "invalid", "not-found", "conflict", "inbox-full", "unavailable"]),
    "detail": zod.string().min(1).optional(),
  }).strict()]),
}).strip();
export const fleetAgentsRequestSchema = zod.object({
  "type": zod.literal("fleet-agents-request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
}).strict();
export const fleetAgentsResultSchema = zod.object({
  "type": zod.literal("fleet-agents-result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("fleet"),
    "agents": zod.array(zod.discriminatedUnion("detail", [zod.object({
      "detail": zod.literal("full"),
      "machine": zod.string().min(1),
      "name": zod.string().min(1),
      "role": zod.enum(["director", "orchestrator", "lane", "unknown"]),
      "parent": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("named"),
        "name": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("none"),
      }).strict(), zod.object({
        "kind": zod.literal("unknown"),
      }).strict()]),
      "state": zod.enum(["working", "background", "idle", "in PR", "waiting for batch", "waiting on run", "question", "blocked", "starting", "running", "checking the screen", "input unknown, screen not read", "input unknown", "activity unknown"]).nullable(),
      "stateSeconds": zod.number().int().min(0).nullable(),
      "ticket": zod.string().min(1).nullable(),
      "unread": zod.number().int().min(0).nullable(),
      "model": zod.string().min(1).nullable(),
      "provider": zod.string().min(1).nullable(),
    }).strict(), zod.object({
      "detail": zod.literal("summary"),
      "machine": zod.string().min(1),
      "name": zod.string().min(1),
      "state": zod.enum(["working", "background", "idle", "in PR", "waiting for batch", "waiting on run", "question", "blocked", "starting", "running", "checking the screen", "input unknown, screen not read", "input unknown", "activity unknown"]).nullable(),
      "laneCount": zod.number().int().min(0).nullable(),
      "laneMachines": zod.array(zod.string().min(1)).nullable(),
    }).strict()])),
    "disconnected": zod.array(zod.string().min(1)).nullable(),
    "unknownMachines": zod.array(zod.string().min(1)).nullable(),
    "unplaced": zod.number().int().min(0).nullable(),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const agentInboxRequestSchema = zod.object({
  "type": zod.literal("agent.inbox.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("read"),
    "box": zod.enum(["lanes", "orchestrators"]).optional(),
    "cursor": zod.string().min(1).optional(),
  }).strict(), zod.object({
    "action": zod.literal("ack"),
    "ids": zod.array(zod.string().min(1)).min(1).max(128),
  }).strict()]),
}).strict();
export const agentInboxResultSchema = zod.object({
  "type": zod.literal("agent.inbox.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("entries"),
    "entries": zod.array(hostInboxEntrySchema).max(20),
    "nextCursor": zod.string().min(1).optional(),
    "hasMore": zod.boolean(),
  }).strict(), zod.object({
    "kind": zod.literal("acked"),
    "results": zod.array(zod.object({
      "id": zod.string().min(1),
      "status": zod.enum(["acked", "already-acked", "not-found"]),
    }).strip()).min(1).max(128),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "unauthorized", "invalid", "not-found", "conflict", "unavailable"]),
    "detail": zod.string().min(1).optional(),
  }).strict()]),
}).strip();
export const agentPreviousConversationRequestSchema = zod.object({
  "type": zod.literal("agent.previous-conversation.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "cursor": zod.string().min(1).optional(),
}).strict();
export const agentPreviousConversationResultSchema = zod.object({
  "type": zod.literal("agent.previous-conversation.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("page"),
    "items": zod.array(zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("you"),
      "itemId": zod.string().min(1),
      "revision": zod.number().int().min(0),
      "recordedAt": zod.string().min(1).nullable(),
      "text": zod.string(),
      "clip": zod.object({
        "clipped": zod.boolean(),
        "shownBytes": zod.number().int().min(0).optional(),
        "totalBytes": zod.number().int().min(1).optional(),
      }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
      "abandoned": zod.boolean(),
      "sender": zod.object({
        "kind": zod.enum(["operator", "director", "orchestrator", "lane", "automation"]),
        "relation": zod.enum(["your", "other"]).optional(),
        "name": zod.string().min(1).optional(),
        "machine": zod.string().min(1).optional(),
        "via": zod.enum(["web", "ask"]).optional(),
      }).strip().optional(),
      "images": zod.array(zod.object({
        "id": zod.string().min(1),
        "type": zod.enum(["png", "jpeg"]),
        "sizeBytes": zod.number().int().min(1),
        "state": zod.enum(["kept", "gone", "not-kept"]),
      }).strip()).optional(),
      "sends": zod.array(zod.string().min(1)).optional(),
      "canceled": zod.boolean().optional(),
    }).strict(), zod.object({
      "kind": zod.literal("agent"),
      "itemId": zod.string().min(1),
      "revision": zod.number().int().min(0),
      "recordedAt": zod.string().min(1).nullable(),
      "text": zod.string(),
      "clip": zod.object({
        "clipped": zod.boolean(),
        "shownBytes": zod.number().int().min(0).optional(),
        "totalBytes": zod.number().int().min(1).optional(),
      }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
      "abandoned": zod.boolean(),
    }).strict(), zod.object({
      "kind": zod.literal("tool"),
      "itemId": zod.string().min(1),
      "revision": zod.number().int().min(0),
      "recordedAt": zod.string().min(1).nullable(),
      "toolName": zod.string().min(1),
      "inputSummary": zod.string(),
      "text": zod.string().nullable(),
      "clip": zod.object({
        "clipped": zod.boolean(),
        "shownBytes": zod.number().int().min(0).optional(),
        "totalBytes": zod.number().int().min(1).optional(),
      }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
      "abandoned": zod.boolean(),
      "noFullOutput": zod.boolean().optional(),
      "failed": zod.boolean().optional(),
    }).strict(), zod.object({
      "kind": zod.literal("divider"),
      "itemId": zod.string().min(1),
      "revision": zod.number().int().min(0),
      "recordedAt": zod.string().min(1).nullable(),
      "reason": zod.enum(["compaction", "rewind", "tools-reconnected"]),
      "sender": zod.object({
        "kind": zod.enum(["operator", "director", "orchestrator", "lane", "automation"]),
        "relation": zod.enum(["your", "other"]).optional(),
        "name": zod.string().min(1).optional(),
        "machine": zod.string().min(1).optional(),
        "via": zod.enum(["web", "ask"]).optional(),
      }).strip().optional(),
    }).strict()])),
    "cursor": zod.string().min(1),
    "reachedEnd": zod.boolean(),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "caller-not-live", "identity-unproven", "no-predecessor", "record-unreadable", "operator-only", "visibility-unreadable", "machine-not-connected", "not-found", "reader-unavailable"]),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const workflowChangeRequestSchema = zod.object({
  "type": zod.literal("workflow-change.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("send"),
    "repository": zod.string(),
    "branch": zod.string(),
    "head": zod.string(),
    "title": zod.string(),
    "ticket": zod.string().optional(),
    "reason": zod.string().optional(),
    "files": zod.array(zod.object({
      "path": zod.string(),
      "change": zod.enum(["added", "changed", "deleted"]),
      "text": zod.string().optional(),
    }).strip()),
  }).strict(), zod.object({
    "action": zod.literal("list"),
  }).strict(), zod.object({
    "action": zod.literal("withdraw"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict()]),
}).strict();
export const workflowChangeResultSchema = zod.object({
  "type": zod.literal("workflow-change.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("saved"),
    "change": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "version": zod.number().int().min(0),
      "repository": zod.string().min(1),
      "branch": zod.string().min(1),
      "title": zod.string().min(1),
      "files": zod.array(zod.object({
        "path": zod.string(),
        "change": zod.enum(["added", "changed", "deleted"]),
      }).strip()),
      "state": zod.enum(["open", "withdrawn", "sent"]),
      "updatedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("list"),
    "changes": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "version": zod.number().int().min(0),
      "repository": zod.string().min(1),
      "branch": zod.string().min(1),
      "title": zod.string().min(1),
      "files": zod.array(zod.object({
        "path": zod.string(),
        "change": zod.enum(["added", "changed", "deleted"]),
      }).strip()),
      "state": zod.enum(["open", "withdrawn", "sent"]),
      "updatedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "invalid", "not-found", "unavailable"]),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const designDecisionRequestSchema = zod.object({
  "type": zod.literal("design-decision.request"),
  "requestId": zod.string().min(1),
  "action": zod.enum(["list", "add", "build", "pivot"]),
  "paneId": zod.string().min(1).optional(),
  "offset": zod.number().int().min(0).optional(),
  "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
  "words": zod.string().optional(),
  "saidAt": zod.string().optional(),
  "covers": zod.string().optional(),
  "proof": zod.string().optional(),
  "message": zod.string().optional(),
  "machine": zod.string().optional(),
  "ask": zod.string().optional(),
  "noMessageReason": zod.string().optional(),
  "conversation": zod.string().optional(),
  "tickets": zod.array(zod.string()).optional(),
  "different": zod.boolean().optional(),
  "tried": zod.string().optional(),
  "showed": zod.string().optional(),
  "evidence": zod.string().optional(),
  "instead": zod.string().optional(),
  "end": zod.boolean().optional(),
}).strict();
export const receiptCheckRequestSchema = zod.object({
  "type": zod.literal("receipt-check.request"),
  "requestId": zod.string().min(1),
  "words": zod.string(),
  "message": zod.string().optional(),
  "ask": zod.string().optional(),
}).strict();
export const receiptCheckResultSchema = zod.object({
  "type": zod.literal("receipt-check.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("checked"),
    "check": zod.object({
      "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
      "how": zod.enum(["said", "chosen", "not-known"]).optional(),
      "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
      "text": zod.string().min(1).optional(),
      "textLength": zod.number().int().min(1).optional(),
      "question": zod.string().min(1).optional(),
      "questionLength": zod.number().int().min(1).optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "invalid", "refused", "unavailable"]),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const designDecisionResultSchema = zod.object({
  "type": zod.literal("design-decision.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("saved"),
    "decision": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "words": zod.string(),
      "chose": zod.string().min(1).optional(),
      "proposal": zod.string().min(1).optional(),
      "replaces": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "question": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "saidAt": zod.string().min(1),
      "receipt": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("message"),
        "id": zod.string().min(1),
        "machine": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("ask"),
        "id": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("none"),
        "reason": zod.string().min(1),
        "conversation": zod.string().min(1),
      }).strict()]),
      "covers": zod.string().min(1),
      "proof": zod.string().min(1),
      "tickets": zod.array(zod.object({
        "key": zod.string().min(1),
        "state": zod.enum(["open", "canceled", "done", "not-found", "unread"]),
      }).strip()),
      "check": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "at": zod.string().min(1).optional(),
      }).strip(),
      "nobodyBuilds": zod.boolean(),
      "writtenBy": zod.string().min(1).optional(),
      "node": zod.string().min(1),
      "writtenAt": zod.string().min(1),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("same"),
    "decision": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "words": zod.string(),
      "chose": zod.string().min(1).optional(),
      "proposal": zod.string().min(1).optional(),
      "replaces": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "question": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "saidAt": zod.string().min(1),
      "receipt": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("message"),
        "id": zod.string().min(1),
        "machine": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("ask"),
        "id": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("none"),
        "reason": zod.string().min(1),
        "conversation": zod.string().min(1),
      }).strict()]),
      "covers": zod.string().min(1),
      "proof": zod.string().min(1),
      "tickets": zod.array(zod.object({
        "key": zod.string().min(1),
        "state": zod.enum(["open", "canceled", "done", "not-found", "unread"]),
      }).strip()),
      "check": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "at": zod.string().min(1).optional(),
      }).strip(),
      "nobodyBuilds": zod.boolean(),
      "writtenBy": zod.string().min(1).optional(),
      "node": zod.string().min(1),
      "writtenAt": zod.string().min(1),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("asked"),
    "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "outcome": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("list"),
    "decisions": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "words": zod.string(),
      "chose": zod.string().min(1).optional(),
      "proposal": zod.string().min(1).optional(),
      "replaces": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "question": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "saidAt": zod.string().min(1),
      "receipt": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("message"),
        "id": zod.string().min(1),
        "machine": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("ask"),
        "id": zod.string().min(1),
      }).strict(), zod.object({
        "kind": zod.literal("none"),
        "reason": zod.string().min(1),
        "conversation": zod.string().min(1),
      }).strict()]),
      "covers": zod.string().min(1),
      "proof": zod.string().min(1),
      "tickets": zod.array(zod.object({
        "key": zod.string().min(1),
        "state": zod.enum(["open", "canceled", "done", "not-found", "unread"]),
      }).strip()),
      "check": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "at": zod.string().min(1).optional(),
      }).strip(),
      "nobodyBuilds": zod.boolean(),
      "writtenBy": zod.string().min(1).optional(),
      "node": zod.string().min(1),
      "writtenAt": zod.string().min(1),
    }).strip()),
    "total": zod.number().int().min(0),
    "nextOffset": zod.number().int().min(1).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "invalid", "not-found", "unavailable", "unreadable"]),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const pullRequestAgentRequestSchema = zod.object({
  "type": zod.literal("pull-request-agent.request"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1).optional(),
  "repository": zod.string().min(1),
  "number": zod.number().int().min(1).max(2147483647),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("read"),
  }).strict(), zod.object({
    "action": zod.literal("name"),
    "agent": zod.string().min(1).optional(),
    "machine": zod.string().min(1).optional(),
  }).strict(), zod.object({
    "action": zod.literal("opened"),
  }).strict()]),
}).strict();
export const pullRequestAgentFindSchema = zod.object({
  "type": zod.literal("pull-request-agent.find"),
  "requestId": zod.string().min(1),
  "repository": zod.string().min(1),
  "headOid": zod.string().min(1),
  "baseBranch": zod.string().min(1),
}).strict();
export const pullRequestAgentResultSchema = zod.object({
  "type": zod.literal("pull-request-agent.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("answer"),
    "repository": zod.string().min(1),
    "number": zod.number().int().min(1).max(2147483647).optional(),
    "state": zod.enum(["worker", "orchestrator", "nobody", "not-open", "not-known"]),
    "agents": zod.array(zod.object({
      "name": zod.string().min(1),
      "node": zod.string().min(1),
      "ticket": zod.string().min(1).optional(),
    }).strip()),
    "authorship": pullRequestAuthorshipSchema.optional(),
    "reason": zod.string().optional(),
  }).strict(), zod.object({
    "kind": zod.literal("named"),
    "repository": zod.string().min(1),
    "name": zod.string().min(1),
    "node": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["unauthenticated", "invalid", "refused", "already-named", "unavailable"]),
    "detail": zod.string().min(1),
  }).strict()]),
}).strip();
export const operatorRulingRequestSchema = zod.object({
  "type": zod.literal("operator.ruling.request"),
  "requestId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("list"),
    "includeEnded": zod.boolean(),
    "withTexts": zod.boolean().optional(),
    "cursor": zod.object({
      "storeId": zod.string().min(1),
      "revision": zod.number().int().min(0),
      "offset": zod.number().int().min(1),
    }).strip().optional(),
  }).strict(), zod.object({
    "action": zod.literal("add"),
    "entry": zod.object({
      "id": zod.string().min(1),
      "kind": zod.enum(["temporary", "standing", "work-bound"]),
      "rule": zod.string().min(1),
      "raw": zod.object({
        "words": zod.string().min(1).optional(),
        "at": zod.string().min(1),
        "session": zod.string().min(1).nullable(),
        "option": zod.string().min(1).optional(),
      }).strip(),
      "until": zod.string().min(1).optional(),
      "work": zod.array(zod.string().min(1)).optional(),
      "setAt": zod.string().min(1),
      "setBy": zod.string().min(1),
      "unavailable": zod.array(zod.string().min(1)).optional(),
      "scope": zod.array(zod.string().min(1)).min(1).optional(),
      "clearedAt": zod.string().min(1).optional(),
      "clearedReason": zod.string().min(1).optional(),
      "confirmed": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
        "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
      }).strip().optional(),
      "earlierScopes": zod.array(zod.object({
        "scope": zod.array(zod.string().min(1)).min(1).optional(),
        "confirmed": zod.object({
          "words": zod.string().min(1),
          "at": zod.string().min(1),
          "session": zod.string().min(1),
          "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
        }).strip(),
      }).strip()).optional(),
      "retired": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
      }).strip().optional(),
      "legacy": zod.literal(true).optional(),
    }).strip(),
    "rawSource": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("message"),
      "id": zod.string().min(1),
      "machine": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("ask"),
      "id": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "reason": zod.string().min(1),
      "conversation": zod.string().min(1),
    }).strict()]).optional(),
    "confirmedSource": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("message"),
      "id": zod.string().min(1),
      "machine": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("ask"),
      "id": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "reason": zod.string().min(1),
      "conversation": zod.string().min(1),
    }).strict()]).optional(),
  }).strict(), zod.object({
    "action": zod.literal("clear"),
    "id": zod.string().min(1),
    "setAt": zod.string().min(1),
    "clearedAt": zod.string().min(1),
    "clearedReason": zod.string().min(1).optional(),
    "words": zod.string().min(1).optional(),
    "source": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("message"),
      "id": zod.string().min(1),
      "machine": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("ask"),
      "id": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "reason": zod.string().min(1),
      "conversation": zod.string().min(1),
    }).strict()]).optional(),
  }).strict(), zod.object({
    "action": zod.literal("retire"),
    "id": zod.string().min(1),
    "retired": zod.object({
      "words": zod.string().min(1),
      "at": zod.string().min(1),
      "session": zod.string().min(1),
    }).strip(),
    "source": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("message"),
      "id": zod.string().min(1),
      "machine": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("ask"),
      "id": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "reason": zod.string().min(1),
      "conversation": zod.string().min(1),
    }).strict()]).optional(),
  }).strict(), zod.object({
    "action": zod.literal("scope"),
    "id": zod.string().min(1),
    "scope": zod.array(zod.string().min(1)).min(1),
    "confirmed": zod.object({
      "words": zod.string().min(1),
      "at": zod.string().min(1),
      "session": zod.string().min(1),
      "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
    }).strip().optional(),
    "source": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("message"),
      "id": zod.string().min(1),
      "machine": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("ask"),
      "id": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "reason": zod.string().min(1),
      "conversation": zod.string().min(1),
    }).strict()]).optional(),
  }).strict(), zod.object({
    "action": zod.literal("import"),
    "entries": zod.array(zod.object({
      "id": zod.string().min(1),
      "kind": zod.enum(["temporary", "standing", "work-bound"]),
      "rule": zod.string().min(1),
      "raw": zod.object({
        "words": zod.string().min(1).optional(),
        "at": zod.string().min(1),
        "session": zod.string().min(1).nullable(),
        "option": zod.string().min(1).optional(),
      }).strip(),
      "until": zod.string().min(1).optional(),
      "work": zod.array(zod.string().min(1)).optional(),
      "setAt": zod.string().min(1),
      "setBy": zod.string().min(1),
      "unavailable": zod.array(zod.string().min(1)).optional(),
      "scope": zod.array(zod.string().min(1)).min(1).optional(),
      "clearedAt": zod.string().min(1).optional(),
      "clearedReason": zod.string().min(1).optional(),
      "confirmed": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
        "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
      }).strip().optional(),
      "earlierScopes": zod.array(zod.object({
        "scope": zod.array(zod.string().min(1)).min(1).optional(),
        "confirmed": zod.object({
          "words": zod.string().min(1),
          "at": zod.string().min(1),
          "session": zod.string().min(1),
          "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
        }).strip(),
      }).strip()).optional(),
      "retired": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
      }).strip().optional(),
      "legacy": zod.literal(true).optional(),
    }).strip()),
  }).strict()]),
}).strip();
export const operatorRulingResultSchema = zod.object({
  "type": zod.literal("operator.ruling.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("list"),
    "storeId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "entries": zod.array(zod.object({
      "entry": zod.object({
        "id": zod.string().min(1),
        "kind": zod.enum(["temporary", "standing", "work-bound"]),
        "rule": zod.string().min(1),
        "raw": zod.object({
          "words": zod.string().min(1).optional(),
          "at": zod.string().min(1),
          "session": zod.string().min(1).nullable(),
          "option": zod.string().min(1).optional(),
        }).strip(),
        "until": zod.string().min(1).optional(),
        "work": zod.array(zod.string().min(1)).optional(),
        "setAt": zod.string().min(1),
        "setBy": zod.string().min(1),
        "unavailable": zod.array(zod.string().min(1)).optional(),
        "scope": zod.array(zod.string().min(1)).min(1).optional(),
        "clearedAt": zod.string().min(1).optional(),
        "clearedReason": zod.string().min(1).optional(),
        "confirmed": zod.object({
          "words": zod.string().min(1),
          "at": zod.string().min(1),
          "session": zod.string().min(1),
          "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
        }).strip().optional(),
        "earlierScopes": zod.array(zod.object({
          "scope": zod.array(zod.string().min(1)).min(1).optional(),
          "confirmed": zod.object({
            "words": zod.string().min(1),
            "at": zod.string().min(1),
            "session": zod.string().min(1),
            "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
          }).strip(),
        }).strip()).optional(),
        "retired": zod.object({
          "words": zod.string().min(1),
          "at": zod.string().min(1),
          "session": zod.string().min(1),
        }).strip().optional(),
        "legacy": zod.literal(true).optional(),
      }).strip(),
      "origin": zod.object({
        "machine": zod.string().min(1),
        "receivedAt": zod.string().min(1),
      }).strip(),
      "receipts": zod.object({
        "raw": zod.object({
          "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
          "how": zod.enum(["said", "chosen", "not-known"]).optional(),
          "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
          "text": zod.string().min(1).optional(),
          "textLength": zod.number().int().min(1).optional(),
          "question": zod.string().min(1).optional(),
          "questionLength": zod.number().int().min(1).optional(),
          "words": zod.string().min(1).optional(),
        }).strip(),
        "confirmed": zod.object({
          "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
          "how": zod.enum(["said", "chosen", "not-known"]).optional(),
          "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
          "text": zod.string().min(1).optional(),
          "textLength": zod.number().int().min(1).optional(),
          "question": zod.string().min(1).optional(),
          "questionLength": zod.number().int().min(1).optional(),
          "words": zod.string().min(1).optional(),
        }).strip().optional(),
        "ended": zod.object({
          "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
          "how": zod.enum(["said", "chosen", "not-known"]).optional(),
          "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
          "text": zod.string().min(1).optional(),
          "textLength": zod.number().int().min(1).optional(),
          "question": zod.string().min(1).optional(),
          "questionLength": zod.number().int().min(1).optional(),
          "words": zod.string().min(1).optional(),
        }).strip().optional(),
        "earlier": zod.array(zod.object({
          "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
          "how": zod.enum(["said", "chosen", "not-known"]).optional(),
          "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
          "text": zod.string().min(1).optional(),
          "textLength": zod.number().int().min(1).optional(),
          "question": zod.string().min(1).optional(),
          "questionLength": zod.number().int().min(1).optional(),
          "words": zod.string().min(1).optional(),
        }).strip()),
      }).strip().optional(),
      "textsLeftOut": zod.boolean().optional(),
    }).strip()),
    "nextOffset": zod.number().int().min(1).nullable(),
  }).strict(), zod.object({
    "kind": zod.literal("entry"),
    "entry": zod.object({
      "id": zod.string().min(1),
      "kind": zod.enum(["temporary", "standing", "work-bound"]),
      "rule": zod.string().min(1),
      "raw": zod.object({
        "words": zod.string().min(1).optional(),
        "at": zod.string().min(1),
        "session": zod.string().min(1).nullable(),
        "option": zod.string().min(1).optional(),
      }).strip(),
      "until": zod.string().min(1).optional(),
      "work": zod.array(zod.string().min(1)).optional(),
      "setAt": zod.string().min(1),
      "setBy": zod.string().min(1),
      "unavailable": zod.array(zod.string().min(1)).optional(),
      "scope": zod.array(zod.string().min(1)).min(1).optional(),
      "clearedAt": zod.string().min(1).optional(),
      "clearedReason": zod.string().min(1).optional(),
      "confirmed": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
        "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
      }).strip().optional(),
      "earlierScopes": zod.array(zod.object({
        "scope": zod.array(zod.string().min(1)).min(1).optional(),
        "confirmed": zod.object({
          "words": zod.string().min(1),
          "at": zod.string().min(1),
          "session": zod.string().min(1),
          "card": zod.string().regex(new RegExp("^[0-9a-f]{16}$", "u")),
        }).strip(),
      }).strip()).optional(),
      "retired": zod.object({
        "words": zod.string().min(1),
        "at": zod.string().min(1),
        "session": zod.string().min(1),
      }).strip().optional(),
      "legacy": zod.literal(true).optional(),
    }).strip(),
    "origin": zod.object({
      "machine": zod.string().min(1),
      "receivedAt": zod.string().min(1),
    }).strip(),
    "revision": zod.number().int().min(0),
    "changed": zod.boolean(),
    "receipts": zod.object({
      "raw": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "words": zod.string().min(1).optional(),
      }).strip(),
      "confirmed": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "words": zod.string().min(1).optional(),
      }).strip().optional(),
      "ended": zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "words": zod.string().min(1).optional(),
      }).strip().optional(),
      "earlier": zod.array(zod.object({
        "result": zod.enum(["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"]),
        "how": zod.enum(["said", "chosen", "not-known"]).optional(),
        "reason": zod.enum(["before-version", "key", "sender-not-confirmed", "no-message-id"]).optional(),
        "text": zod.string().min(1).optional(),
        "textLength": zod.number().int().min(1).optional(),
        "question": zod.string().min(1).optional(),
        "questionLength": zod.number().int().min(1).optional(),
        "words": zod.string().min(1).optional(),
      }).strip()),
    }).strip().optional(),
    "notes": zod.array(zod.string().min(1)).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("import"),
    "storeId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "imported": zod.number().int().min(0),
    "unchanged": zod.number().int().min(0),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["not-host", "unauthenticated", "digest-mismatch", "conflict", "invalid", "too-large", "clock-skew", "not-found", "busy"]),
    "detail": zod.string().regex(new RegExp("^[^\\r\\n\\u2028\\u2029]{1,300}$", "u")).optional(),
  }).strict()]),
}).strip();
export const operatorAskRequestSchema = zod.object({
  "type": zod.literal("operator.ask.request"),
  "requestId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("post"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
    "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
    "body": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
    "options": zod.array(zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u"))).max(12),
    "pane": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")).optional(),
    "ticket": zod.string().regex(new RegExp("^(?=.{1,64}$)[A-Z][A-Z0-9]*-\\d+$", "u")).optional(),
    "reviewRound": zod.object({
      "repository": zod.string().regex(new RegExp("^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}/[a-z0-9_.-]{1,100}$", "u")),
      "pr": zod.number().int().min(1).max(9007199254740991),
      "round": zod.number().int().min(2).max(9007199254740991),
      "checkpoint": zod.number().int().min(0).max(8640000000000000).optional(),
    }).strip().optional(),
    "reviewAnswers": zod.array(zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u"))).min(3).max(3).optional(),
    "command": zod.object({
      "nodeId": zod.string().regex(new RegExp("^(?=.{1,120}$)(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
      "folder": zod.string().regex(new RegExp("^(?=.{1,1024}$)(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
      "text": zod.string().regex(new RegExp("^(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
    }).strip().optional(),
  }).strict(), zod.object({
    "action": zod.literal("update"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "body": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("withdraw"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("get"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("list"),
    "offset": zod.number().int().min(0),
  }).strict(), zod.object({
    "action": zod.literal("answer"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "answer": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
    "updatedAt": zod.string().min(1),
    "option": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")).optional(),
    "attachments": zod.array(zod.object({
      "data": zod.string().min(1),
    }).strip()).min(1).optional(),
    "personProof": zod.string().regex(new RegExp("^[\\s\\S]{1,4096}$", "u")).optional(),
  }).strict(), zod.object({
    "action": zod.literal("retry"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("get-director"),
  }).strict(), zod.object({
    "action": zod.literal("set-directed"),
    "crew": zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u")),
    "directed": zod.boolean(),
  }).strict(), zod.object({
    "action": zod.literal("set-crew-repositories"),
    "repositories": zod.array(zod.string().min(1)),
  }).strict(), zod.object({
    "action": zod.literal("set-director"),
    "ref": zod.object({
      "kind": zod.enum(["cairn", "session"]),
      "node": zod.string().min(1),
      "value": zod.string().min(1),
    }).strip(),
    "occurrenceId": zod.string().min(1),
    "expected": zod.string().min(1).nullable(),
  }).strict(), zod.object({
    "action": zod.literal("post-answer"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
    "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
    "question": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,1000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
    "body": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
    "pane": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")).optional(),
  }).strict(), zod.object({
    "action": zod.literal("get-answer"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("open-answer"),
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  }).strict(), zod.object({
    "action": zod.literal("list-answers"),
    "offset": zod.number().int().min(0),
  }).strict(), zod.object({
    "action": zod.literal("list-decisions"),
    "ended": zod.boolean(),
  }).strict()]),
}).strip();
export const operatorAskRunSchema = zod.object({
  "type": zod.literal("operator.ask.run"),
  "requestId": zod.string().min(1),
  "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  "runId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  "updatedAt": zod.string().min(1),
  "endedRunId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
}).strip();
export const operatorAskOutputSchema = zod.object({
  "type": zod.literal("operator.ask.output"),
  "requestId": zod.string().min(1),
  "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
}).strip();
export const machineUpdateRunSchema = zod.object({
  "type": zod.literal("machine.update.run"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "runId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  "build": zod.string().min(1),
  "endedRunId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
}).strip();
export const machineUpdateCheckSchema = zod.object({
  "type": zod.literal("machine.update.check"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "runId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
}).strip();
export const machineUpdateOutputSchema = zod.object({
  "type": zod.literal("machine.update.output"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
}).strip();
export const machineUpdateSubscribeSchema = zod.object({
  "type": zod.literal("machine.update.subscribe"),
  "requestId": zod.string().min(1),
}).strip();
export const machineUpdateResultSchema = zod.object({
  "type": zod.literal("machine.update.result"),
  "requestId": zod.string().min(1),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("run"),
    "run": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "state": zod.enum(["opening", "sending", "running", "exited", "ended", "not-started"]),
      "exitCode": zod.number().int().optional(),
      "note": zod.string().min(1).optional(),
      "terminalId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "nodeId": zod.string().min(1),
      "wantedBuild": zod.string().min(1),
      "reportedBuild": zod.string().min(1).optional(),
      "check": zod.object({
        "state": zod.enum(["checking", "passed", "failed"]),
        "fault": zod.enum(["build", "outside", "uncertain"]).optional(),
        "code": zod.string().min(1).optional(),
        "reason": zod.string().min(1).optional(),
      }).strip().optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("output"),
    "nodeId": zod.string().min(1),
    "runId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "output": zod.string(),
  }).strict()]),
}).strip();
export const machineUpdateListSchema = zod.object({
  "type": zod.literal("machine.update.list"),
  "requestId": zod.string().min(1),
  "runs": zod.array(zod.object({
    "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "state": zod.enum(["opening", "sending", "running", "exited", "ended", "not-started"]),
    "exitCode": zod.number().int().optional(),
    "note": zod.string().min(1).optional(),
    "terminalId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
    "nodeId": zod.string().min(1),
    "wantedBuild": zod.string().min(1),
    "reportedBuild": zod.string().min(1).optional(),
    "check": zod.object({
      "state": zod.enum(["checking", "passed", "failed"]),
      "fault": zod.enum(["build", "outside", "uncertain"]).optional(),
      "code": zod.string().min(1).optional(),
      "reason": zod.string().min(1).optional(),
    }).strip().optional(),
  }).strip()),
}).strip();
export const operatorAskResultSchema = zod.object({
  "type": zod.literal("operator.ask.result"),
  "requestId": zod.string().min(1).optional(),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("list"),
    "asks": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "createdAt": zod.string().min(1),
      "machine": zod.string().min(1),
      "status": zod.enum(["open", "answered", "withdrawn"]),
    }).strip()).max(50),
    "openCount": zod.number().int().min(0),
    "nextOffset": zod.number().int().min(1).nullable(),
    "unreadAnswers": zod.number().int().min(0).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("detail"),
    "link": zod.string().min(1).nullable(),
    "folderUnchecked": zod.boolean().optional(),
    "ask": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "createdAt": zod.string().min(1),
      "machine": zod.string().min(1),
      "status": zod.enum(["open", "answered", "withdrawn"]),
      "body": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
      "options": zod.array(zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u"))).max(12),
      "updatedAt": zod.string().min(1),
      "answer": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")).nullable(),
      "answerImages": zod.array(zod.object({
        "id": zod.string().min(1),
        "type": zod.enum(["png", "jpeg"]),
        "sizeBytes": zod.number().int().min(1),
        "state": zod.enum(["kept", "gone", "not-kept"]),
      }).strip()).optional(),
      "ticket": zod.string().regex(new RegExp("^(?=.{1,64}$)[A-Z][A-Z0-9]*-\\d+$", "u")).optional(),
      "reviewRound": zod.object({
        "repository": zod.string().regex(new RegExp("^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}/[a-z0-9_.-]{1,100}$", "u")),
        "pr": zod.number().int().min(1).max(9007199254740991),
        "round": zod.number().int().min(2).max(9007199254740991),
        "checkpoint": zod.number().int().min(0).max(8640000000000000),
      }).strip().optional(),
      "reviewAnswers": zod.array(zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u"))).min(3).max(3).optional(),
      "command": zod.object({
        "nodeId": zod.string().regex(new RegExp("^(?=.{1,120}$)(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
        "folder": zod.string().regex(new RegExp("^(?=.{1,1024}$)(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
        "text": zod.string().regex(new RegExp("^(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$", "u")),
      }).strip().optional(),
      "githubRepo": zod.string().min(1).optional(),
      "run": zod.object({
        "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
        "state": zod.enum(["opening", "sending", "running", "exited", "ended", "not-started"]),
        "exitCode": zod.number().int().optional(),
        "note": zod.string().min(1).optional(),
        "terminalId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      }).strip().optional(),
      "reviewReceipt": zod.enum(["pending", "saved", "unavailable", "already-approved"]).optional(),
      "decision": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "decisionOutcome": zod.string().min(1).optional(),
      "startup": zod.object({
        "nodeId": zod.string().min(1),
        "agentId": zod.string().min(1),
        "occurrenceId": zod.string().min(1),
      }).strip().optional(),
      "delivery": zod.enum(["sending", "delivered", "not-delivered", "unconfirmed"]).optional(),
      "deliveryPane": zod.string().min(1).optional(),
      "deliveryAgent": zod.string().min(1).optional(),
      "deliveryReason": zod.string().min(1).optional(),
      "deliveryCheckedAt": zod.string().min(1).optional(),
      "retryableDelivery": zod.boolean().optional(),
      "deliveryInputLine": zod.object({
        "rows": zod.array(zod.string()).max(200).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 32768, "Entries must fit in 32768 UTF-8 bytes").optional(),
        "tooLong": zod.literal(true).optional(),
        "unread": zod.literal(true).optional(),
        "clearable": zod.literal(false).optional(),
        "sessionId": zod.string().min(1).optional(),
        "occurrenceId": zod.string().min(1).optional(),
      }).strip().optional(),
      "directorDelivery": zod.object({
        "delivery": zod.enum(["sending", "delivered", "not-delivered", "unconfirmed"]).optional(),
        "deliveryPane": zod.string().min(1).optional(),
        "deliveryAgent": zod.string().min(1).optional(),
        "deliveryReason": zod.string().min(1).optional(),
        "deliveryCheckedAt": zod.string().min(1).optional(),
        "retryableDelivery": zod.boolean().optional(),
        "deliveryInputLine": zod.object({
          "rows": zod.array(zod.string()).max(200).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 32768, "Entries must fit in 32768 UTF-8 bytes").optional(),
          "tooLong": zod.literal(true).optional(),
          "unread": zod.literal(true).optional(),
          "clearable": zod.literal(false).optional(),
          "sessionId": zod.string().min(1).optional(),
          "occurrenceId": zod.string().min(1).optional(),
        }).strip().optional(),
        "machine": zod.string().min(1).optional(),
      }).strip().optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("answers"),
    "answers": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "createdAt": zod.string().min(1),
      "machine": zod.string().min(1),
      "question": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,1000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
      "readAt": zod.string().min(1).nullable(),
    }).strip()).max(50),
    "unreadCount": zod.number().int().min(0),
    "nextOffset": zod.number().int().min(1).nullable(),
  }).strict(), zod.object({
    "kind": zod.literal("answer"),
    "link": zod.string().min(1).nullable(),
    "answer": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "crew": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "title": zod.string().regex(new RegExp("^(?=.{1,120}$).*\\S.*$", "u")),
      "createdAt": zod.string().min(1),
      "machine": zod.string().min(1),
      "question": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,1000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
      "readAt": zod.string().min(1).nullable(),
      "body": zod.string().regex(new RegExp("^(?=[\\s\\S]{1,20000}$)[\\s\\S]*\\S[\\s\\S]*$", "u")),
      "githubRepo": zod.string().min(1).optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("director"),
    "designation": zod.object({
      "ref": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "label": zod.string().min(1).nullable(),
      "updatedAt": zod.string().min(1),
    }).strip().nullable(),
    "directed": zod.array(zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u"))),
    "state": zod.enum(["Live", "Gone", "Machine unavailable", "Not set", "Pane unavailable"]),
    "canSet": zod.boolean(),
    "crewAdds": zod.array(zod.object({
      "crew": zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u")),
      "by": zod.string().min(1).nullable(),
      "at": zod.string().min(1),
    }).strip()).optional(),
    "crewRepositories": zod.array(zod.string().min(1)).optional(),
    "knownRepositories": zod.array(zod.string().min(1)).optional(),
    "candidates": zod.array(zod.object({
      "ref": zod.object({
        "kind": zod.enum(["cairn", "session"]),
        "node": zod.string().min(1),
        "value": zod.string().min(1),
      }).strip(),
      "name": zod.string().min(1).nullable(),
      "paneId": zod.string().min(1),
      "occurrenceId": zod.string().min(1),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("decisions"),
    "decisions": zod.array(zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "words": zod.string(),
      "chose": zod.string().min(1).optional(),
      "proposal": zod.string().min(1).optional(),
      "how": zod.enum(["said", "chosen", "not-known"]).optional(),
      "saidAt": zod.string().min(1),
      "tickets": zod.array(zod.string().min(1)),
      "writtenBy": zod.string().min(1).optional(),
      "node": zod.string().min(1),
      "openAsk": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "replaces": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "question": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      "ended": zod.object({
        "at": zod.string().min(1),
        "question": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
        "replacedBy": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
      }).strip().optional(),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("run"),
    "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "run": zod.object({
      "id": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "state": zod.enum(["opening", "sending", "running", "exited", "ended", "not-started"]),
      "exitCode": zod.number().int().optional(),
      "note": zod.string().min(1).optional(),
      "terminalId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("output"),
    "askId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "runId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "exitCode": zod.number().int().optional(),
    "output": zod.string(),
  }).strict()]),
}).strip();
export const usageGetSchema = zod.object({
  "type": zod.literal("usage.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.number().int().min(1).max(2147483647),
  "limits": zod.literal(true).optional(),
  "resetNews": zod.literal(true).optional(),
  "museResetNews": zod.literal(true).optional(),
  "museUsage": zod.literal(true).optional(),
}).strip();
export const usageSnapshotSchema = zod.object({
  "type": zod.literal("usage.snapshot"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "snapshot": zod.string().min(1),
  "balancers": zod.object({
    "claude": zod.object({
      "machine": zod.string().min(1).optional(),
    }).strip().optional(),
    "codex": zod.object({
      "machine": zod.string().min(1).optional(),
    }).strip().optional(),
    "gemini": zod.object({
      "machine": zod.string().min(1).optional(),
    }).strip().optional(),
  }).strip().optional(),
}).strip();
export const trackedWorkPageGetSchema = zod.object({
  "type": zod.literal("tracked-work.page.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "request": zod.string().regex(new RegExp("^[\\s\\S]{1,4096}$", "u")),
}).strip();
export const trackedWorkPageSnapshotSchema = zod.object({
  "type": zod.literal("tracked-work.page.snapshot"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "page": zod.string().min(1),
}).strip();
export const trackedWorkSummaryGetSchema = zod.object({
  "type": zod.literal("tracked-work.summary.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "request": zod.string().regex(new RegExp("^[\\s\\S]{1,4096}$", "u")),
}).strip();
export const trackedWorkSummarySnapshotSchema = zod.object({
  "type": zod.literal("tracked-work.summary.snapshot"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "summary": zod.string().min(1),
}).strip();
export const trackedWorkSliceGetSchema = zod.object({
  "type": zod.literal("tracked-work.slice.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "request": zod.string().regex(new RegExp("^[\\s\\S]{1,4096}$", "u")),
}).strip();
export const trackedWorkSliceSnapshotSchema = zod.object({
  "type": zod.literal("tracked-work.slice.snapshot"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "slice": zod.string().min(1),
}).strip();
export const trackedWorkMayStartGetSchema = zod.object({
  "type": zod.literal("tracked-work.may-start.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "key": zod.string().regex(new RegExp("^(?=.{1,32}$)[A-Z][A-Z0-9]*-[0-9]+$", "u")),
}).strip();
export const trackedWorkMayStartResultSchema = zod.object({
  "type": zod.literal("tracked-work.may-start.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "answer": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("ready"),
    "first": zod.object({
      "ticket": zod.string().min(1),
      "title": zod.string().min(1),
    }).strip().optional(),
    "lifted": zod.object({
      "id": zod.string().min(1),
      "by": zod.string().min(1),
    }).strip().optional(),
  }).strict(), zod.object({
    "kind": zod.literal("already-started"),
  }).strict(), zod.object({
    "kind": zod.literal("design-decision"),
    "message": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("finished"),
  }).strict(), zod.object({
    "kind": zod.literal("waits-for-task"),
    "task": zod.string().min(1),
    "ticket": zod.string().min(1).nullable(),
    "title": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("waits-for-event"),
    "event": zod.string().min(1),
    "heldBy": zod.enum(["plan", "ticket"]).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("waits-for-blocker"),
    "blockers": zod.array(zod.string().min(1)).max(50),
  }).strict(), zod.object({
    "kind": zod.literal("not-in-plan"),
    "repository": zod.string().min(1),
    "ref": zod.string().min(1).nullable(),
    "file": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("no-project"),
  }).strict(), zod.object({
    "kind": zod.literal("project-not-on-board"),
  }).strict(), zod.object({
    "kind": zod.literal("project-has-no-plan"),
  }).strict(), zod.object({
    "kind": zod.literal("not-read"),
    "reason": zod.string().min(1),
  }).strict()]),
}).strip();
export const trackedWorkPullRequestMergeCheckSchema = zod.object({
  "type": zod.literal("tracked-work.pull-request.merge-check"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "repository": zod.string().min(1),
  "number": zod.number().int().min(1).max(2147483647),
  "headSha": zod.string().regex(new RegExp("^[a-f0-9]{40}$", "u")),
}).strip();
export const trackedWorkPullRequestMergeCheckResultSchema = zod.object({
  "type": zod.literal("tracked-work.pull-request.merge-check.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "answer": mergeCheckAnswerSchema,
}).strip();
export const trackedWorkPullRequestGetSchema = zod.object({
  "type": zod.literal("tracked-work.pull-request.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "repository": zod.string().min(1),
  "number": zod.number().int().min(1).max(2147483647).optional(),
  "includeOpenPullRequests": zod.boolean().optional(),
}).strip();
export const trackedWorkPullRequestResultSchema = zod.object({
  "type": zod.literal("tracked-work.pull-request.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "openPullRequests": zod.object({
    "lastGoodAt": zod.string().min(1).nullable(),
    "failure": zod.string().min(1).nullable(),
    "pulls": zod.array(zod.object({
      "number": zod.number().int().min(1),
      "head": zod.string().min(1),
      "base": zod.string().min(1),
      "changedAt": zod.string().min(1),
      "bundle": zod.boolean(),
      "mayMerge": zod.object({
        "answer": zod.enum(["may-merge", "waits", "inconclusive"]),
        "ruleVersion": zod.number().int().min(1),
        "decisionsHash": zod.string().min(1).optional(),
        "factsAt": zod.string().min(1),
        "watchingOnly": zod.literal(true),
        "note": zod.string().min(1),
        "scope": verdictScopeSchema,
        "packets": packetSummariesSchema,
        "reviewNeed": zod.object({
          "status": zod.enum(["answered", "calculating", "could-not-decide"]),
          "required": zod.enum(["none", "quick", "full"]),
          "reasons": zod.array(zod.string().min(1)),
          "achieved": zod.enum(["neither", "quick", "full"]).optional(),
          "creditedBasis": zod.string().min(1).optional(),
        }).strip().optional(),
        "reasons": zod.array(zod.object({
          "kind": zod.enum(["conflict", "mergeable-unknown", "required-checks-not-read", "checks-not-read", "in-merge-queue", "required-check", "review", "serious-findings", "repair-check", "review-size", "pr-size", "pr-size-not-read", "readiness", "design-decision", "design-decision-not-read", "verification-packet"]),
          "missing": zod.string().min(1),
          "owner": zod.enum(["pull-request-agent", "orchestrator", "github-ci"]),
          "decisionId": zod.string().min(1).optional(),
          "line": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
          "evidenceHash": zod.string().min(1).optional(),
          "decisionWords": zod.string().regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
          "decisionDate": zod.string().min(1).optional(),
          "chose": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
          "proposal": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
          "cause": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
          "check": zod.object({
            "name": zod.string().min(1),
            "app": zod.number().int().min(1).nullable(),
            "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
            "reason": zod.string().min(1).optional(),
            "checkRun": zod.number().int().min(1).optional(),
            "workflowRun": zod.number().int().min(1).optional(),
          }).strip().optional(),
          "reviewState": zod.enum(["held", "findings-not-recorded", "not-recorded", "no-result", "not-read"]).optional(),
          "reviewed": zod.string().min(1).optional(),
          "shortfall": zod.object({
            "repository": zod.string().min(1),
            "pr": zod.number().int().min(1),
            "head": zod.string().min(1),
            "targetBranch": zod.string().min(1),
            "mergeBase": zod.string().min(1),
            "required": zod.enum(["none", "quick", "full"]),
            "achieved": zod.enum(["neither", "quick", "full"]).nullable(),
            "deficits": zod.array(zod.string().min(1)),
          }).strip().optional(),
          "prSize": zod.object({
            "lines": zod.number().int().min(0),
            "limit": zod.number().int().min(1),
          }).strip().optional(),
          "findings": zod.array(zod.object({
            "commit": zod.string().min(1),
            "round": zod.string().min(1),
            "id": zod.string().min(1),
            "summary": zod.string().min(1),
            "critical": zod.boolean().optional(),
            "touches": zod.array(zod.enum(["security", "keys", "money", "concurrency", "data-migration"])).optional(),
            "ticket": zod.string().min(1).optional(),
            "ground": zod.string().min(1).optional(),
          }).strip()).optional(),
          "openHolds": zod.array(zod.object({
            "machine": zod.string().min(1),
            "runId": zod.string().min(1),
            "commit": zod.string().min(1),
            "reviewer": zod.string().min(1),
          }).strip()).optional(),
          "unrecordedRuns": zod.array(zod.object({
            "machine": zod.string().min(1),
            "runId": zod.string().min(1),
            "commit": zod.string().min(1),
          }).strip()).optional(),
          "repair": zod.object({
            "result": zod.enum(["pass", "fail", "not-checked", "not-read", "not-needed"]),
            "cause": zod.string().min(1).optional(),
            "pr": zod.number().int().min(1),
            "head": zod.string().min(1),
            "targetBranch": zod.string().min(1),
            "reviewDigest": zod.string().min(1).optional(),
          }).strip().optional(),
        }).strip().superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionId"] === null || message["decisionId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionId"],
      message: "decisionId must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["line"] === null || message["line"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["line"],
      message: "line must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["evidenceHash"] === null || message["evidenceHash"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["evidenceHash"],
      message: "evidenceHash must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionWords"] === null || message["decisionWords"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionWords"],
      message: "decisionWords must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionDate"] === null || message["decisionDate"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionDate"],
      message: "decisionDate must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision-not-read" && (message["cause"] === null || message["cause"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cause"],
      message: "cause must be present when kind equals \"design-decision-not-read\"",
    });
  }
})),
        "declaredWrong": zod.array(zod.object({
          "commit": zod.string().min(1),
          "round": zod.string().min(1),
          "id": zod.string().min(1),
          "summary": zod.string().min(1),
          "critical": zod.boolean().optional(),
          "touches": zod.array(zod.enum(["security", "keys", "money", "concurrency", "data-migration"])).optional(),
          "ticket": zod.string().min(1).optional(),
          "ground": zod.string().min(1).optional(),
          "by": zod.string().min(1).nullable(),
          "reason": zod.string().min(1),
        }).strip()),
        "declinedHolds": zod.array(zod.object({
          "machine": zod.string().min(1),
          "runId": zod.string().min(1),
          "commit": zod.string().min(1),
          "reviewer": zod.string().min(1),
          "reason": zod.string().min(1),
          "recordedBy": zod.string().min(1).optional(),
        }).strip()),
      }).strip().optional(),
    }).strip()),
  }).strip().optional(),
  "answer": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("reading"),
    "commit": zod.string().min(1),
    "branch": zod.string().min(1),
    "headReadAt": zod.string().min(1),
    "verifiedAt": zod.string().min(1),
    "required": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("read"),
      "value": zod.array(zod.object({
        "name": zod.string().min(1),
        "app": zod.number().int().min(1).nullable(),
        "sources": zod.array(zod.enum(["rule", "protection"])),
      }).strip()),
      "readAt": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("not-read"),
      "reason": zod.string().min(1),
    }).strict()]),
    "checks": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("read"),
      "value": zod.discriminatedUnion("answer", [zod.object({
        "answer": zod.literal("conflict"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()).optional(),
        "inQueue": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
        "listNotRead": zod.string().min(1).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("nothing-required"),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("failed"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("not-read"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("timed_out"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("cancelled"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("stale"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("action_required"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("running"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("missing"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("from-queue"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("skipped"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("neutral"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict(), zod.object({
        "answer": zod.literal("passed"),
        "checks": zod.array(zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip()),
        "inQueue": zod.literal(true).optional(),
        "conflictUnknown": zod.literal(true).optional(),
        "mergeCommitIncomplete": zod.literal(true).optional(),
      }).strict()]),
      "readAt": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("not-read"),
      "reason": zod.string().min(1),
    }).strict()]),
    "review": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("read"),
      "value": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("round"),
        "round": zod.object({
          "number": zod.number().int().min(1),
          "result": zod.enum(["SHIP", "HOLD", "no-result", "findings-not-recorded", "not-recorded"]),
          "commit": zod.string().min(1),
          "at": zod.string().min(1),
          "worst": zod.enum(["critical", "high", "medium", "low", "none", "not-recorded"]),
          "touches": zod.array(zod.enum(["security", "keys", "money", "concurrency", "data-migration", "not-recorded"])),
          "missing": zod.array(zod.string().min(1)).max(20).optional(),
          "targetBranch": zod.string().min(1).nullable(),
          "note": zod.string().min(1).optional(),
        }).strip(),
      }).strict(), zod.object({
        "kind": zod.literal("none-for-this-commit"),
        "olderCommit": zod.string().min(1).nullable(),
      }).strict()]),
      "readAt": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("not-read"),
      "reason": zod.string().min(1),
    }).strict()]),
    "ticket": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("read"),
      "value": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("no-stored-link"),
      }).strict(), zod.object({
        "kind": zod.literal("linked"),
        "link": zod.object({
          "key": zod.string().min(1),
          "readAt": zod.string().min(1),
        }).strip(),
        "state": zod.discriminatedUnion("kind", [zod.object({
          "kind": zod.literal("read"),
          "value": zod.object({
            "key": zod.string().min(1),
            "title": zod.string().min(1),
            "status": zod.object({
              "name": zod.string().min(1),
              "category": zod.enum(["triage", "backlog", "unstarted", "started", "completed", "canceled"]),
            }).strip(),
            "project": zod.string().min(1).nullable(),
            "updatedAt": zod.string().min(1),
          }).strip(),
          "readAt": zod.string().min(1),
        }).strict(), zod.object({
          "kind": zod.literal("not-read"),
          "reason": zod.string().min(1),
        }).strict()]),
        "otherLinksNotRead": zod.string().min(1).optional(),
      }).strict()]),
      "readAt": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("not-read"),
      "reason": zod.string().min(1),
    }).strict()]),
    "mayMerge": zod.object({
      "answer": zod.enum(["may-merge", "waits", "inconclusive"]),
      "ruleVersion": zod.number().int().min(1),
      "decisionsHash": zod.string().min(1).optional(),
      "factsAt": zod.string().min(1),
      "watchingOnly": zod.literal(true),
      "note": zod.string().min(1),
      "scope": verdictScopeSchema,
      "packets": packetSummariesSchema,
      "reviewNeed": zod.object({
        "status": zod.enum(["answered", "calculating", "could-not-decide"]),
        "required": zod.enum(["none", "quick", "full"]),
        "reasons": zod.array(zod.string().min(1)),
        "achieved": zod.enum(["neither", "quick", "full"]).optional(),
        "creditedBasis": zod.string().min(1).optional(),
      }).strip().optional(),
      "reasons": zod.array(zod.object({
        "kind": zod.enum(["conflict", "mergeable-unknown", "required-checks-not-read", "checks-not-read", "in-merge-queue", "required-check", "review", "serious-findings", "repair-check", "review-size", "pr-size", "pr-size-not-read", "readiness", "design-decision", "design-decision-not-read", "verification-packet"]),
        "missing": zod.string().min(1),
        "owner": zod.enum(["pull-request-agent", "orchestrator", "github-ci"]),
        "decisionId": zod.string().min(1).optional(),
        "line": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
        "evidenceHash": zod.string().min(1).optional(),
        "decisionWords": zod.string().regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
        "decisionDate": zod.string().min(1).optional(),
        "chose": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
        "proposal": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
        "cause": zod.string().min(1).regex(new RegExp("^[\\s\\S]{0,2000}$", "u")).optional(),
        "check": zod.object({
          "name": zod.string().min(1),
          "app": zod.number().int().min(1).nullable(),
          "answer": zod.enum(["failed", "not-read", "timed_out", "cancelled", "stale", "action_required", "running", "missing", "from-queue", "skipped", "neutral", "passed"]),
          "reason": zod.string().min(1).optional(),
          "checkRun": zod.number().int().min(1).optional(),
          "workflowRun": zod.number().int().min(1).optional(),
        }).strip().optional(),
        "reviewState": zod.enum(["held", "findings-not-recorded", "not-recorded", "no-result", "not-read"]).optional(),
        "reviewed": zod.string().min(1).optional(),
        "shortfall": zod.object({
          "repository": zod.string().min(1),
          "pr": zod.number().int().min(1),
          "head": zod.string().min(1),
          "targetBranch": zod.string().min(1),
          "mergeBase": zod.string().min(1),
          "required": zod.enum(["none", "quick", "full"]),
          "achieved": zod.enum(["neither", "quick", "full"]).nullable(),
          "deficits": zod.array(zod.string().min(1)),
        }).strip().optional(),
        "prSize": zod.object({
          "lines": zod.number().int().min(0),
          "limit": zod.number().int().min(1),
        }).strip().optional(),
        "findings": zod.array(zod.object({
          "commit": zod.string().min(1),
          "round": zod.string().min(1),
          "id": zod.string().min(1),
          "summary": zod.string().min(1),
          "critical": zod.boolean().optional(),
          "touches": zod.array(zod.enum(["security", "keys", "money", "concurrency", "data-migration"])).optional(),
          "ticket": zod.string().min(1).optional(),
          "ground": zod.string().min(1).optional(),
        }).strip()).optional(),
        "openHolds": zod.array(zod.object({
          "machine": zod.string().min(1),
          "runId": zod.string().min(1),
          "commit": zod.string().min(1),
          "reviewer": zod.string().min(1),
        }).strip()).optional(),
        "unrecordedRuns": zod.array(zod.object({
          "machine": zod.string().min(1),
          "runId": zod.string().min(1),
          "commit": zod.string().min(1),
        }).strip()).optional(),
        "repair": zod.object({
          "result": zod.enum(["pass", "fail", "not-checked", "not-read", "not-needed"]),
          "cause": zod.string().min(1).optional(),
          "pr": zod.number().int().min(1),
          "head": zod.string().min(1),
          "targetBranch": zod.string().min(1),
          "reviewDigest": zod.string().min(1).optional(),
        }).strip().optional(),
      }).strip().superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionId"] === null || message["decisionId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionId"],
      message: "decisionId must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["line"] === null || message["line"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["line"],
      message: "line must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["evidenceHash"] === null || message["evidenceHash"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["evidenceHash"],
      message: "evidenceHash must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionWords"] === null || message["decisionWords"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionWords"],
      message: "decisionWords must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision" && (message["decisionDate"] === null || message["decisionDate"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["decisionDate"],
      message: "decisionDate must be present when kind equals \"design-decision\"",
    });
  }
}).superRefine((message, context) => {
  if (message["kind"] === "design-decision-not-read" && (message["cause"] === null || message["cause"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cause"],
      message: "cause must be present when kind equals \"design-decision-not-read\"",
    });
  }
})),
      "declaredWrong": zod.array(zod.object({
        "commit": zod.string().min(1),
        "round": zod.string().min(1),
        "id": zod.string().min(1),
        "summary": zod.string().min(1),
        "critical": zod.boolean().optional(),
        "touches": zod.array(zod.enum(["security", "keys", "money", "concurrency", "data-migration"])).optional(),
        "ticket": zod.string().min(1).optional(),
        "ground": zod.string().min(1).optional(),
        "by": zod.string().min(1).nullable(),
        "reason": zod.string().min(1),
      }).strip()),
      "declinedHolds": zod.array(zod.object({
        "machine": zod.string().min(1),
        "runId": zod.string().min(1),
        "commit": zod.string().min(1),
        "reviewer": zod.string().min(1),
        "reason": zod.string().min(1),
        "recordedBy": zod.string().min(1).optional(),
      }).strip()),
    }).strip(),
    "verification": pullVerificationSchema.optional(),
  }).strict(), zod.object({
    "kind": zod.literal("changed"),
    "firstCommit": zod.string().min(1),
    "lastCommit": zod.string().min(1),
    "firstBranch": zod.string().min(1),
    "lastBranch": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("not-read"),
    "reason": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("open-pull-requests"),
  }).strict()]),
}).strip();
export const trackedWorkRegisterSchema = zod.object({
  "type": zod.literal("tracked-work.register"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "registration": zod.string().regex(new RegExp("^[\\s\\S]{1,32768}$", "u")),
}).strip();
export const trackedWorkRegisteredSchema = zod.object({
  "type": zod.literal("tracked-work.registered"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "itemId": zod.string().min(1),
  "created": zod.boolean(),
}).strip();
export const trackedWorkRemoveSchema = zod.object({
  "type": zod.literal("tracked-work.remove"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "itemId": zod.string().min(1),
}).strip();
export const trackedWorkRemovedSchema = zod.object({
  "type": zod.literal("tracked-work.removed"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "removed": zod.boolean(),
  "itemIds": zod.array(zod.string().min(1)),
}).strip();
export const trackedWorkOrchestratorSetSchema = zod.object({
  "type": zod.literal("tracked-work.orchestrator.set"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "itemId": zod.string().min(1),
  "name": zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u")).nullable(),
}).strip();
export const trackedWorkOrchestratorSavedSchema = zod.object({
  "type": zod.literal("tracked-work.orchestrator.saved"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "itemId": zod.string().min(1),
  "roleMissing": zod.literal(true).optional(),
}).strip();
export const trackedWorkWorkflowSetSchema = zod.object({
  "type": zod.literal("tracked-work.workflow.set"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "itemId": zod.string().min(1),
  "value": zod.string().nullable(),
}).strict();
export const trackedWorkWorkflowSavedSchema = zod.object({
  "type": zod.literal("tracked-work.workflow.saved"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "itemId": zod.string().min(1),
}).strict();
export const trackedWorkLiftedStopsGetSchema = zod.object({
  "type": zod.literal("tracked-work.lifted-stops.get"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "paneId": zod.string().min(1),
}).strict();
export const trackedWorkLiftedStopsResultSchema = zod.object({
  "type": zod.literal("tracked-work.lifted-stops.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("list"),
    "json": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["not-allowed", "unavailable"]),
  }).strict()]),
}).strict();
export const directorStartupAsksRequestSchema = zod.object({
  "type": zod.literal("director.startup-asks.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "paneId": zod.string().min(1),
}).strict();
export const directorStartupAsksResultSchema = zod.object({
  "type": zod.literal("director.startup-asks.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("open"),
    "asks": zod.array(zod.object({
      "id": zod.string().min(1),
      "title": zod.string().min(1),
      "machine": zod.string().min(1),
      "body": zod.string(),
      "createdAt": zod.string().min(1),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "unavailable"]),
  }).strict()]),
}).strict();
export const laneModelSettingsRequestSchema = zod.object({
  "type": zod.literal("lane-model-settings.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "operation": zod.discriminatedUnion("op", [zod.object({
    "op": zod.literal("read"),
  }).strict(), zod.object({
    "op": zod.literal("write"),
    "paneId": zod.string().min(1),
    "change": zod.string(),
  }).strict()]),
}).strict();
export const laneModelSettingsResultSchema = zod.object({
  "type": zod.literal("lane-model-settings.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "answer": zod.string(),
}).strict();
export const reviewModelSettingsRequestSchema = zod.object({
  "type": zod.literal("review-model-settings.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "operation": zod.discriminatedUnion("op", [zod.object({
    "op": zod.literal("read"),
  }).strict(), zod.object({
    "op": zod.literal("write"),
    "paneId": zod.string().min(1),
    "change": zod.string(),
  }).strict()]),
}).strict();
export const reviewModelSettingsResultSchema = zod.object({
  "type": zod.literal("review-model-settings.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "answer": zod.string(),
}).strict();
export const directorGatewayRequestSchema = zod.object({
  "type": zod.literal("director.gateway.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "operation": zod.discriminatedUnion("op", [zod.object({
    "op": zod.literal("list"),
  }).strict(), zod.object({
    "op": zod.literal("rename"),
    "paneId": zod.string().min(1),
    "name": zod.string(),
    "revision": zod.string(),
    "newName": zod.string(),
  }).strict(), zod.object({
    "op": zod.literal("on"),
    "paneId": zod.string().min(1),
    "name": zod.string(),
    "revision": zod.string(),
  }).strict(), zod.object({
    "op": zod.literal("off"),
    "paneId": zod.string().min(1),
    "name": zod.string(),
    "revision": zod.string(),
  }).strict()]),
}).strict();
export const directorGatewayResultSchema = zod.object({
  "type": zod.literal("director.gateway.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("answered"),
    "reply": zod.string(),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-change"]),
  }).strict()]),
}).strict();
export const gatewayPauseRequestSchema = zod.object({
  "type": zod.literal("gateway.pause.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
}).strict();
export const gatewayPauseResultSchema = zod.object({
  "type": zod.literal("gateway.pause.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "state": zod.enum(["none", "waiting", "reached"]),
  "waitingOn": zod.array(zod.string()),
}).strict();
export const gatewayMoveAgentsRequestSchema = zod.object({
  "type": zod.literal("gateway.move.agents.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "busy": zod.array(zod.object({
    "machine": zod.string().min(1),
    "agentId": zod.string().min(1),
    "name": zod.string().min(1),
    "kind": zod.string().min(1),
    "sessionId": zod.string().min(1).optional(),
    "state": zod.enum(["working", "blocked", "unknown"]).optional(),
    "route": zod.enum(["gateway", "not-known"]).optional(),
  }).strip()).optional(),
}).strict();
export const gatewayMoveAgentsResultSchema = zod.object({
  "type": zod.literal("gateway.move.agents.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("busy"),
    "busy": zod.array(zod.object({
      "machine": zod.string().min(1),
      "agentId": zod.string().min(1),
      "name": zod.string().min(1),
      "kind": zod.string().min(1),
      "sessionId": zod.string().min(1).optional(),
      "state": zod.enum(["working", "blocked", "unknown"]).optional(),
      "route": zod.enum(["gateway", "not-known"]).optional(),
    }).strip()),
    "notKnown": zod.array(zod.object({
      "machine": zod.string().min(1),
      "agentId": zod.string().min(1),
      "name": zod.string().min(1),
      "kind": zod.string().min(1),
      "sessionId": zod.string().min(1).optional(),
      "state": zod.enum(["working", "blocked", "unknown"]).optional(),
      "route": zod.enum(["gateway", "not-known"]).optional(),
    }).strip()),
    "machines": zod.array(zod.string().min(1)),
  }).strict(), zod.object({
    "kind": zod.literal("stopped"),
    "agents": zod.array(zod.object({
      "machine": zod.string().min(1),
      "agentId": zod.string().min(1),
      "name": zod.string().min(1),
      "kind": zod.string().min(1),
      "sessionId": zod.string().min(1).optional(),
      "state": zod.enum(["working", "blocked", "unknown"]).optional(),
      "route": zod.enum(["gateway", "not-known"]).optional(),
      "reason": zod.enum(["gone", "restarted", "turn-cut", "not-tried", "machine-not-known"]),
    }).strip()),
    "machines": zod.array(zod.string().min(1)),
  }).strict(), zod.object({
    "kind": zod.literal("fleet-not-read"),
  }).strict()]),
}).strict();
export const trackedWorkDirectorRequestSchema = zod.object({
  "type": zod.literal("tracked-work.director.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "paneId": zod.string().min(1),
  "operation": zod.discriminatedUnion("action", [zod.object({
    "action": zod.literal("add"),
    "url": zod.string(),
  }).strict(), zod.object({
    "action": zod.literal("set-orchestrator"),
    "itemId": zod.string().min(1),
    "name": zod.string().nullable(),
  }).strict(), zod.object({
    "action": zod.literal("directed-crews"),
  }).strict(), zod.object({
    "action": zod.literal("paid-agents"),
  }).strict(), zod.object({
    "action": zod.literal("machines"),
  }).strict(), zod.object({
    "action": zod.literal("move-status"),
  }).strict(), zod.object({
    "action": zod.literal("board-setting"),
  }).strict(), zod.object({
    "action": zod.literal("set-board-setting"),
    "projects": zod.array(zod.string().min(1)).optional(),
    "limit": zod.number().int().optional(),
    "operatorFromRound": zod.number().int().optional(),
  }).strict(), zod.object({
    "action": zod.literal("workflow-setting"),
    "itemId": zod.string().min(1),
    "value": workflowOverrideSchema.nullable().optional(),
  }).strict()]),
}).strict();
export const trackedWorkDirectorResultSchema = zod.object({
  "type": zod.literal("tracked-work.director.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "result": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("added"),
    "itemId": zod.string().min(1),
    "linear": zod.literal("not-read-yet"),
  }).strict(), zod.object({
    "kind": zod.literal("already-tracked"),
    "itemId": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("initiative-added"),
    "initiativeId": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("initiative-already-tracked"),
    "initiativeId": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("orchestrator-set"),
    "itemId": zod.string().min(1),
    "state": zod.enum(["running", "ambiguous", "unknown", "not-running"]),
    "roleMissing": zod.literal(true).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("orchestrator-cleared"),
    "itemId": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("directed-crews"),
    "crews": zod.array(zod.string().regex(new RegExp("^(?=[^\\r\\n]*\\S)[^\\r\\n]{1,200}$", "u"))),
  }).strict(), zod.object({
    "kind": zod.literal("paid-agents"),
    "agents": zod.array(zod.object({
      "machine": zod.string().min(1),
      "agent": zod.string().min(1),
      "paidKey": zod.string().min(1).optional(),
      "paidRecord": zod.enum(["unreadable", "unmatched"]).optional(),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("board-setting"),
    "setting": zod.object({
      "sequence": zod.number().int().min(0).nullable(),
      "listed": zod.array(zod.string().min(1)),
      "limit": zod.number().int().min(1).max(50),
      "operatorFromRound": zod.number().int().min(1).max(10),
      "unreadable": zod.array(zod.enum(["projects", "limit", "operatorFromRound", "setAt", "setBy"])),
      "setAt": zod.string().min(1).nullable(),
      "setBy": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("director"),
        "name": zod.string().min(1).nullable(),
      }).strict(), zod.object({
        "kind": zod.literal("host-command"),
      }).strict()]).nullable(),
      "projects": zod.array(zod.string().min(1)),
      "skipped": zod.array(zod.string().min(1)),
      "previous": zod.object({
        "sequence": zod.number().int().min(0).nullable(),
        "listed": zod.array(zod.string().min(1)),
        "limit": zod.number().int().min(1).max(50),
        "operatorFromRound": zod.number().int().min(1).max(10),
        "unreadable": zod.array(zod.enum(["projects", "limit", "operatorFromRound", "setAt", "setBy"])),
        "setAt": zod.string().min(1).nullable(),
        "setBy": zod.discriminatedUnion("kind", [zod.object({
          "kind": zod.literal("director"),
          "name": zod.string().min(1).nullable(),
        }).strict(), zod.object({
          "kind": zod.literal("host-command"),
        }).strict()]).nullable(),
      }).strip().nullable(),
    }).strip(),
  }).strict(), zod.object({
    "kind": zod.literal("workflow-setting"),
    "current": workflowOverrideSchema.nullable(),
    "previous": workflowOverrideSchema.nullable(),
  }).strict(), zod.object({
    "kind": zod.literal("move-status"),
    "reading": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("journal"),
      "id": zod.string().min(1),
      "direction": zod.enum(["forward", "back"]),
      "end": zod.enum(["completed", "went-back"]).nullable(),
      "step": zod.string().min(1).nullable(),
      "since": zod.string().min(1),
      "next": zod.string().min(1).nullable(),
      "reason": zod.string().min(1).nullable(),
      "recordProblem": zod.object({
        "path": zod.string().min(1),
        "reason": zod.string().min(1),
      }).strip().optional(),
    }).strict(), zod.object({
      "kind": zod.literal("damaged"),
      "path": zod.string().min(1),
      "reason": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("record"),
      "role": zod.enum(["host", "gateways"]),
      "number": zod.number().int().min(1),
      "machine": zod.string().min(1),
      "previousMachine": zod.string().min(1).nullable(),
      "outcome": zod.enum(["open", "started"]),
      "since": zod.string().min(1),
      "detail": zod.string().min(1),
    }).strict(), zod.object({
      "kind": zod.literal("none"),
      "detail": zod.string().min(1),
    }).strict()]),
  }).strict(), zod.object({
    "kind": zod.literal("machines"),
    "machines": zod.array(zod.object({
      "name": zod.string().min(1),
      "nodeId": zod.string().min(1).optional(),
      "connected": zod.boolean(),
      "build": zod.string().min(1).optional(),
      "update": zod.string().min(1).optional(),
      "disk": zod.string().min(1),
      "webAddress": zod.boolean().optional(),
    }).strip()),
  }).strict(), zod.object({
    "kind": zod.literal("error"),
    "code": zod.enum(["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-project-address", "workspace-not-connected", "invalid-name", "project-not-found", "busy", "unavailable", "invalid-setting"]),
  }).strict()]),
}).strict();
export const trackedWorkBoardSettingRequestSchema = zod.object({
  "type": zod.literal("tracked-work.board-setting.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "change": boardSettingChangeRequestSchema.optional(),
}).strict();
export const trackedWorkBoardSettingResultSchema = zod.object({
  "type": zod.literal("tracked-work.board-setting.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "setting": zod.object({
    "sequence": zod.number().int().min(0).nullable(),
    "listed": zod.array(zod.string().min(1)),
    "limit": zod.number().int().min(1).max(50),
    "operatorFromRound": zod.number().int().min(1).max(10),
    "unreadable": zod.array(zod.enum(["projects", "limit", "operatorFromRound", "setAt", "setBy"])),
    "setAt": zod.string().min(1).nullable(),
    "setBy": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("director"),
      "name": zod.string().min(1).nullable(),
    }).strict(), zod.object({
      "kind": zod.literal("host-command"),
    }).strict()]).nullable(),
    "projects": zod.array(zod.string().min(1)),
    "skipped": zod.array(zod.string().min(1)),
    "previous": zod.object({
      "sequence": zod.number().int().min(0).nullable(),
      "listed": zod.array(zod.string().min(1)),
      "limit": zod.number().int().min(1).max(50),
      "operatorFromRound": zod.number().int().min(1).max(10),
      "unreadable": zod.array(zod.enum(["projects", "limit", "operatorFromRound", "setAt", "setBy"])),
      "setAt": zod.string().min(1).nullable(),
      "setBy": zod.discriminatedUnion("kind", [zod.object({
        "kind": zod.literal("director"),
        "name": zod.string().min(1).nullable(),
      }).strict(), zod.object({
        "kind": zod.literal("host-command"),
      }).strict()]).nullable(),
    }).strip().nullable(),
  }).strip(),
}).strict();
export const trackedWorkWorkflowSettingRequestSchema = zod.object({
  "type": zod.literal("tracked-work.workflow-setting.request"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "itemId": zod.string().min(1),
  "value": workflowOverrideSchema.nullable().optional(),
}).strict();
export const trackedWorkWorkflowSettingResultSchema = zod.object({
  "type": zod.literal("tracked-work.workflow-setting.result"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "current": workflowOverrideSchema.nullable(),
  "previous": workflowOverrideSchema.nullable(),
}).strict();
export const glossaryDefineSchema = zod.object({
  "type": zod.literal("glossary.define"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "version": zod.literal("1"),
  "term": zod.string().regex(new RegExp("^[\\s\\S]{1,80}$", "u")),
  "context": zod.string().regex(new RegExp("^[\\s\\S]{0,500}$", "u")),
}).strip();
export const glossaryDefinitionSchema = zod.object({
  "type": zod.literal("glossary.definition"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "definition": zod.string().regex(new RegExp("^[\\s\\S]{1,600}$", "u")).optional(),
  "learnMoreUrl": zod.string().regex(new RegExp("^[\\s\\S]{1,2048}$", "u")),
  "learnMoreLabel": zod.string().regex(new RegExp("^[\\s\\S]{1,80}$", "u")),
}).strip();
export const fleetJoinAnswerSchema = zod.object({
  "type": zod.literal("fleet.join.answer"),
  "requestId": zod.string().min(1),
  "joinRequestId": zod.string().regex(new RegExp("^[0-9a-f]{32}$", "u")),
  "decision": zod.enum(["approve", "deny"]),
  "role": zod.enum(["member", "director", "orchestrator"]).optional(),
  "crew": zod.string().min(1).regex(new RegExp("\\S", "u")).optional(),
}).strip();
export const fleetJoinResultSchema = zod.object({
  "type": zod.literal("fleet.join.result"),
  "requestId": zod.string().min(1).optional(),
  "joinRequestId": zod.string().regex(new RegExp("^[0-9a-f]{32}$", "u")),
  "status": zod.enum(["approved", "denied", "admitted", "incomplete", "failed"]),
  "reason": zod.enum(["Request already answered", "Request expired", "Host unavailable", "Waiting for host", "Admission failed", "Admission timed out", "Admission unconfirmed", "Host setup unconfirmed", "Only members can join", "Members cannot have a crew", "Invalid admission request"]).optional(),
  "refusal": zod.enum(["Unsafe protected path", "Protected ancestor unreadable", "Unsafe protected ancestor", "Protected directory unreadable", "Unsafe protected directory", "Protected file unreadable", "Unsafe protected file", "Protected file changed", "Protected read failed", "Invalid protected JSON", "Invalid host config", "Host config missing", "Install record changed", "Host service unavailable", "Host registry unavailable", "Host registry rejected admission", "Host install or admission busy", "Host repair required", "Member credential conflict", "Member credential missing", "Node already in use"]).optional(),
}).strip();
export const updateNoticeSchema = zod.object({
  "type": zod.literal("update.notice"),
  "state": zod.enum(["begins", "ended"]),
  "usualSeconds": zod.number().int().min(1).optional(),
}).strip();
export const fleetJoinRequestsSchema = zod.object({
  "type": zod.literal("fleet.join.requests"),
  "requests": zod.array(zod.object({
    "requestId": zod.string().regex(new RegExp("^[0-9a-f]{32}$", "u")),
    "nodeId": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", "u")),
    "machineName": zod.string().regex(new RegExp("^(?=.{1,64}$)[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$", "u")),
    "os": zod.enum(["darwin", "linux", "win32"]),
    "comparisonValue": zod.string().regex(new RegExp("^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$", "u")),
    "firstSeen": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
    "lastSeen": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
  }).strip()).max(8),
}).strip();
export const helloSchema = zod.object({
  "type": zod.literal("hello"),
  "requestId": zod.string().min(1),
  "protocolVersions": zod.object({
    "min": zod.number().int().min(1),
    "max": zod.number().int().min(1),
  }).strip().superRefine((message, context) => {
  if (message["max"] < message["min"]) {
    context.addIssue({
      code: "custom",
      path: ["max"],
      message: "max must be greater than or equal to min",
    });
  }
}),
  "capabilities": zod.array(zod.string()),
  "resumeToken": zod.string().min(1).optional(),
}).strip();
export const transportDropSchema = zod.object({
  "type": zod.literal("transport.drop"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
  "source": zod.enum(["fleet", "terminal"]),
  "hop": zod.enum(["browser-to-cloudflare", "tunnel-to-origin", "origin-to-sidecar", "unknown hop"]),
  "cause": zod.enum(["browser-offline", "cloudflare-tunnel", "sidecar-unreachable", "http-failure", "socket-closed", "socket-open-failed"]),
  "startedAtMs": zod.number().int().min(0),
  "durationMs": zod.number().int().min(0),
  "closeCode": zod.literal([1000, 1001, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015]).optional(),
  "closeReason": zod.enum(["", "redacted", "router-closed", "access-assertion-invalid", "connection-handler-failed", "hello-failed", "hello-ack-send-failed", "hello-error-send-failed", "validation-failed", "version-mismatch", "service-restart", "signed-out"]).optional(),
  "httpStatus": zod.number().int().min(400).max(599).optional(),
}).strip();
export const agentFeedSubscribeSchema = zod.object({
  "type": zod.literal("agent.feed.subscribe"),
  "requestId": zod.string().min(1),
}).strip();
export const agentFeedUnsubscribeSchema = zod.object({
  "type": zod.literal("agent.feed.unsubscribe"),
  "requestId": zod.string().min(1),
}).strip();
const paneAttachValidator = zod.object({
  "type": zod.literal("pane.attach"),
  "requestId": zod.string().min(1),
  "geometry": zod.object({
    "width": zod.number().int().min(1),
    "height": zod.number().int().min(1),
  }).strip().optional(),
  "nodeId": zod.string().min(1).optional(),
  "paneId": zod.string().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["sessionId"] !== undefined && message["occurrenceId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["occurrenceId"] !== undefined && message["sessionId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["nodeId"] === undefined && message["paneId"] === undefined && message["sessionId"] === undefined && message["occurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["nodeId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneAttachSchema: zod.ZodType<PaneAttachMessage> = paneAttachValidator as zod.ZodType<PaneAttachMessage>;
const paneResizeValidator = zod.object({
  "type": zod.literal("pane.resize"),
  "requestId": zod.string().min(1),
  "geometry": zod.object({
    "width": zod.number().int().min(1).max(65535),
    "height": zod.number().int().min(1).max(65535),
  }).strip(),
  "nodeId": zod.string().min(1).optional(),
  "paneId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["epoch"] !== undefined && message["sessionId"] !== undefined && message["occurrenceId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["epoch"] !== undefined && message["occurrenceId"] !== undefined && message["sessionId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["nodeId"] === undefined && message["paneId"] === undefined && message["epoch"] === undefined && message["sessionId"] === undefined && message["occurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["nodeId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneResizeSchema: zod.ZodType<PaneResizeMessage> = paneResizeValidator as zod.ZodType<PaneResizeMessage>;
const paneDetachValidator = zod.object({
  "type": zod.literal("pane.detach"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1).optional(),
  "paneId": zod.string().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["sessionId"] !== undefined && message["occurrenceId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["occurrenceId"] !== undefined && message["sessionId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["nodeId"] === undefined && message["paneId"] === undefined && message["sessionId"] === undefined && message["occurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["nodeId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneDetachSchema: zod.ZodType<PaneDetachMessage> = paneDetachValidator as zod.ZodType<PaneDetachMessage>;
export const paneRecentReadSchema = zod.object({
  "type": zod.literal("pane.recent.read"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "paneId": zod.string().min(1),
}).strip();
export const agentCommandRequestSchema = zod.object({
  "type": zod.literal("agent.command.request"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "command": zod.enum(["reconnect-tools"]),
  "senderRef": zod.object({
    "kind": zod.enum(["cairn", "session", "pane"]),
    "value": zod.string().min(1),
  }).strip(),
}).strict();
export const agentMessageRequestSchema = zod.object({
  "type": zod.literal("agent.message.request"),
  "requestId": zod.string().min(1),
  "agent": zod.string().min(1).optional(),
  "machine": zod.string().min(1).optional(),
  "parent": zod.boolean().optional(),
  "question": zod.boolean(),
  "text": zod.string().min(1),
  "senderRef": zod.object({
    "kind": zod.enum(["cairn", "session", "pane"]),
    "value": zod.string().min(1),
  }).strip(),
  "urgent": liveFaultSchema.optional(),
}).strict();
export const agentCompactRequestSchema = zod.object({
  "type": zod.literal("agent.compact.request"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "step": zod.enum(["start", "cancel", "anyway"]),
}).strict();
export const laneCopiesRequestSchema = zod.object({
  "type": zod.literal("lane.copies.request"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1).optional(),
}).strict();
export const agentRestartsRequestSchema = zod.object({
  "type": zod.literal("agent.restarts.request"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1).optional(),
  "dismiss": zod.string().min(1).optional(),
  "switchId": zod.string().min(1).optional(),
  "switchStep": zod.enum(["start", "cancel"]).optional(),
  "next": zod.enum(["to", "from"]).optional(),
}).strict();
export const agentSessionsListSchema = zod.object({
  "type": zod.literal("agent.sessions.list"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "kind": zod.enum(["claude", "codex", "gemini", "muse"]),
  "workingDirectory": zod.string().min(1),
}).strip();
export const transcriptReadSchema = zod.object({
  "type": zod.literal("transcript.read"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "vendor": zod.enum(["claude", "codex", "gemini", "muse"]),
  "cursor": zod.string().min(1).optional(),
  "direction": zod.enum(["before", "after"]),
  "limit": zod.number().int().min(1).max(200),
}).strip();
export const transcriptItemReadSchema = zod.object({
  "type": zod.literal("transcript.item.read"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "vendor": zod.enum(["claude", "codex", "gemini", "muse"]),
  "itemId": zod.string().min(1),
  "offset": zod.number().int().min(0),
}).strip();
const leaseClaimValidator = zod.object({
  "type": zod.literal("lease.claim"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseClaimSchema: zod.ZodType<LeaseClaimMessage> = leaseClaimValidator as zod.ZodType<LeaseClaimMessage>;
const leaseRenewValidator = zod.object({
  "type": zod.literal("lease.renew"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseRenewSchema: zod.ZodType<LeaseRenewMessage> = leaseRenewValidator as zod.ZodType<LeaseRenewMessage>;
const leaseReleaseValidator = zod.object({
  "type": zod.literal("lease.release"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseReleaseSchema: zod.ZodType<LeaseReleaseMessage> = leaseReleaseValidator as zod.ZodType<LeaseReleaseMessage>;
export const sessionInputSchema = zod.object({
  "type": zod.literal("session.input"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "occurrenceId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "data": zod.string().min(1),
  "terminalKeystroke": zod.boolean().optional(),
  "takeover": zod.boolean().optional(),
}).strip();
export const sessionKeysSchema = zod.object({
  "type": zod.literal("session.keys"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "occurrenceId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "data": zod.string().min(1),
  "effort": zod.boolean().optional(),
  "guardedStop": zod.boolean().optional(),
  "clearLine": zod.object({
    "rows": zod.array(zod.string()).max(200).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 32768, "Entries must fit in 32768 UTF-8 bytes"),
  }).strip().optional(),
  "cancelWaiting": zod.object({
    "sendIds": zod.array(zod.string()).max(32),
  }).strip().optional(),
  "takeover": zod.boolean().optional(),
}).strip();
export const occurrenceKeysSchema = zod.object({
  "type": zod.literal("occurrence.keys"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "data": zod.string().min(1),
  "takeover": zod.boolean().optional(),
}).strip();
export const sessionPromptSchema = zod.object({
  "type": zod.literal("session.prompt"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "occurrenceId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "prompt": zod.string(),
  "sessionCommand": zod.literal(true).optional(),
  "attachments": zod.array(zod.object({
    "data": zod.string().min(1),
  }).strip()).min(1).optional(),
  "takeover": zod.boolean().optional(),
  "senderRef": zod.object({
    "kind": zod.enum(["cairn", "session", "pane"]),
    "value": zod.string().min(1),
  }).strip().optional(),
  "expectsReply": zod.boolean().optional(),
  "delivery": zod.enum(["now", "queue"]).optional(),
}).strip();
export const reportStatusGetSchema = zod.object({
  "type": zod.literal("report.status.get"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "reportId": zod.string().regex(new RegExp("^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$", "u")),
}).strip();
export const agentSpawnSchema = zod.object({
  "type": zod.literal("agent.spawn"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "name": zod.string().min(1),
  "kind": zod.string().min(1),
  "workingDirectory": zod.string().min(1),
  "parentAgentId": zod.string().min(1).nullable(),
  "parentNodeId": zod.string().min(1).optional(),
  "model": zod.string().min(1).optional(),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).optional(),
  "permissionMode": zod.enum(["default", "bypass"]).optional(),
  "resumeSessionId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
  "oneShot": zod.boolean().optional(),
  "orchestrator": zod.literal(true).optional(),
  "numberTakenName": zod.boolean().optional(),
  "setupCheck": zod.boolean().optional(),
  "paidKey": zod.string().regex(new RegExp("^[a-z0-9-]{1,32}$", "u")).optional(),
  "ticket": zod.string().optional(),
}).strip();
export const agentSpawnManagedSchema = zod.object({
  "type": zod.literal("agent.spawn.managed"),
  "requestId": zod.string().min(1),
  "name": zod.string().min(1),
  "kind": zod.string().min(1),
  "workingDirectory": zod.string().min(1),
  "parentAgentId": zod.string().min(1).nullable(),
  "parentNodeId": zod.string().min(1).optional(),
  "model": zod.string().min(1).optional(),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).optional(),
  "permissionMode": zod.enum(["default", "bypass"]).optional(),
  "resumeSessionId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
  "oneShot": zod.boolean().optional(),
  "orchestrator": zod.literal(true).optional(),
  "numberTakenName": zod.boolean().optional(),
  "ticket": zod.string().optional(),
  "placement": zod.discriminatedUnion("mode", [zod.object({
    "mode": zod.literal("automatic"),
    "version": zod.literal("1"),
    "startId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "confirmation": zod.object({
      "nodeId": zod.string().min(1),
      "startId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "kind": zod.string().min(1),
      "route": zod.object({
        "label": zod.string().regex(new RegExp("^[A-Za-z0-9 ._-]{1,40}$", "u")),
        "revision": zod.string().regex(new RegExp("^[0-9a-f]{64}$", "u")),
        "native": zod.enum(["muse", "gemini"]).optional(),
      }).strip(),
      "paidKey": zod.string().regex(new RegExp("^[a-z0-9-]{1,32}$", "u")).optional(),
    }).strip().optional(),
  }).strict(), zod.object({
    "mode": zod.literal("explicit"),
    "version": zod.literal("1"),
    "startId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "confirmation": zod.object({
      "nodeId": zod.string().min(1),
      "startId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
      "kind": zod.string().min(1),
      "route": zod.object({
        "label": zod.string().regex(new RegExp("^[A-Za-z0-9 ._-]{1,40}$", "u")),
        "revision": zod.string().regex(new RegExp("^[0-9a-f]{64}$", "u")),
        "native": zod.enum(["muse", "gemini"]).optional(),
      }).strip(),
      "paidKey": zod.string().regex(new RegExp("^[a-z0-9-]{1,32}$", "u")).optional(),
    }).strip().optional(),
    "nodeId": zod.string().min(1),
  }).strict()]),
  "paidKey": zod.string().regex(new RegExp("^[a-z0-9-]{1,32}$", "u")).optional(),
}).strip();
export const agentSpawnReleaseSchema = zod.object({
  "type": zod.literal("agent.spawn.release"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "startAttemptId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  "confirmed": zod.boolean(),
  "checkPane": zod.boolean().optional(),
  "confirmationToken": zod.string().regex(new RegExp("^[\\s\\S]{1,81}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  if (message["confirmed"] === true && (message["confirmationToken"] === null || message["confirmationToken"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["confirmationToken"],
      message: "confirmationToken must be present when confirmed equals true",
    });
  }
});
export const agentSpawnStuckListSchema = zod.object({
  "type": zod.literal("agent.spawn.stuck.list"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
}).strip();
export const agentSpawnPlacementSchema = zod.object({
  "type": zod.literal("agent.spawn.placement"),
  "requestId": zod.string().min(1),
  "status": zod.enum(["confirm", "reusable", "consumed", "replay"]),
  "result": zod.object({
    "nodeId": zod.string().min(1),
    "agentId": zod.string().min(1),
    "name": zod.string().min(1),
    "startedState": zod.enum(["interactive_ready", "working", "blocked"]).optional(),
    "sessionId": zod.string().min(1).nullable(),
    "paneId": zod.string().min(1),
    "parentAgentId": zod.string().min(1).nullable(),
    "parentRef": zod.object({
      "kind": zod.enum(["name", "id", "cairn", "session"]),
      "node": zod.string().min(1),
      "value": zod.string().min(1),
    }).strip().optional(),
    "role": zod.enum(["orchestrator", "lane", "director"]).optional(),
    "agentKind": zod.enum(["claude", "codex", "muse", "gemini"]).optional(),
    "harness": zod.string().min(1).optional(),
    "model": zod.string().min(1).optional(),
    "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal", "unknown"]).optional(),
    "groupingStatus": zod.enum(["grouped", "ungrouped"]).optional(),
    "groupingReason": zod.string().min(1).optional(),
    "trustSeeded": zod.enum(["seeded", "already-trusted", "outside-spawn-root", "not-applicable", "failed"]).optional(),
    "route": zod.enum(["gateway", "own-login"]).optional(),
    "ownCopy": zod.object({
      "folder": zod.string().min(1),
      "branch": zod.string().min(1),
      "mainCheckout": zod.string().min(1),
      "others": zod.array(zod.string().min(1)),
    }).strip().optional(),
    "ownCopyLine": zod.string().min(1).optional(),
    "modelUnchecked": zod.boolean().optional(),
    "occurrenceId": zod.string().min(1),
    "cairnAgentId": zod.string().min(1).optional(),
    "cairnAgentIdStatus": zod.enum(["recorded", "unrecorded", "store-unreadable"]).optional(),
    "cairnAgentIdReason": zod.enum(["session-already-listed", "no-store"]).optional(),
    "permissionMode": zod.enum(["default", "bypass"]).optional(),
  }).strip().superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] === "unrecorded" && (message["cairnAgentIdReason"] === null || message["cairnAgentIdReason"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentIdReason"],
      message: "cairnAgentIdReason must be present when cairnAgentIdStatus equals \"unrecorded\"",
    });
  }
}).superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] !== "unrecorded" && (message["cairnAgentIdReason"] !== null && message["cairnAgentIdReason"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentIdReason"],
      message: "cairnAgentIdReason must be absent or null when cairnAgentIdStatus not-equals \"unrecorded\"",
    });
  }
}).optional(),
  "orchestratorRole": zod.literal("not-set").optional(),
  "offer": zod.object({
    "nodeId": zod.string().min(1),
    "startId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "kind": zod.string().min(1),
    "route": zod.object({
      "label": zod.string().regex(new RegExp("^[A-Za-z0-9 ._-]{1,40}$", "u")),
      "revision": zod.string().regex(new RegExp("^[0-9a-f]{64}$", "u")),
      "native": zod.enum(["muse", "gemini"]).optional(),
    }).strip(),
    "paidKey": zod.string().regex(new RegExp("^[a-z0-9-]{1,32}$", "u")).optional(),
  }).strip().optional(),
  "nodeId": zod.string().min(1).optional(),
  "message": zod.string().min(1).optional(),
  "reason": zod.string().min(1).optional(),
  "ended": zod.boolean().optional(),
}).strip();
export const directoryListSchema = zod.object({
  "type": zod.literal("directory.list"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "relativePath": zod.string(),
}).strip();
export const directoryResolveSchema = zod.object({
  "type": zod.literal("directory.resolve"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "path": zod.string(),
}).strip();
export const corpusReadSchema = zod.object({
  "type": zod.literal("corpus.read"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "relativePath": zod.string(),
}).strip();
export const corpusCancelSchema = zod.object({
  "type": zod.literal("corpus.cancel"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
}).strip();
export const corpusListSchema = zod.object({
  "type": zod.literal("corpus.list"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "prefix": zod.string().optional(),
  "cursor": zod.string().min(1).optional(),
  "limit": zod.number().int().min(1).max(500),
}).strip();
export const corpusPrefixesSchema = zod.object({
  "type": zod.literal("corpus.prefixes"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "prefix": zod.string().optional(),
  "cursor": zod.string().min(1).optional(),
  "limit": zod.number().int().min(1).max(500),
}).strip();
export const corpusStatusSchema = zod.object({
  "type": zod.literal("corpus.status"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
}).strip();
export const corpusPublicationSchema = zod.object({
  "type": zod.literal("corpus.publication"),
  "requestId": zod.string().min(1),
  "canonicalNodeId": zod.string().min(1),
}).strip();
export const corpusInboxSchema = zod.object({
  "type": zod.literal("corpus.inbox"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
}).strip();
export const corpusApprovalSchema = zod.object({
  "type": zod.literal("corpus.approval"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "controlEpoch": zod.string().min(1),
  "request": zod.discriminatedUnion("op", [zod.object({
    "op": zod.literal("read"),
  }).strict(), zod.object({
    "op": zod.literal("save"),
    "saveId": zod.string().regex(new RegExp("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", "u")),
    "rootId": zod.string().regex(new RegExp("^[a-f0-9]{64}$", "u")),
    "approvalRequired": zod.boolean(),
    "personProof": zod.string().regex(new RegExp("^[\\s\\S]{1,4096}$", "u")).optional(),
  }).strict()]),
}).strict();
export const profileReadSchema = zod.object({
  "type": zod.literal("profile.read"),
  "requestId": zod.string().min(1),
  "epoch": zod.string().optional(),
  "revision": zod.string().optional(),
}).strip();
export const profileProposeSchema = zod.object({
  "type": zod.literal("profile.propose"),
  "requestId": zod.string().min(1),
  "document": zod.string(),
}).strip();
export const profileResultSchema = zod.object({
  "type": zod.literal("profile.result"),
  "requestId": zod.string().min(1),
  "data": zod.string(),
}).strip();
export const corpusPromoteSchema = zod.object({
  "type": zod.literal("corpus.promote"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "stagedRelativePath": zod.string().min(1),
  "allowWipe": zod.boolean().optional(),
}).strip();
export const corpusDiscardSchema = zod.object({
  "type": zod.literal("corpus.discard"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "stagedRelativePath": zod.string().min(1),
}).strip();
export const agentKillSchema = zod.object({
  "type": zod.literal("agent.kill"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "takeover": zod.boolean().optional(),
  "callerPaneId": zod.string().min(1).optional(),
  "withLanesLeft": zod.boolean().optional(),
  "callerScope": zod.literal("crew").optional(),
}).strip();
export const agentParentSetSchema = zod.object({
  "type": zod.literal("agent.parent.set"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "parentAgentId": zod.string().min(1).nullable(),
  "parentNodeId": zod.string().min(1).nullable(),
}).strip().superRefine((message, context) => {
  if (message["parentAgentId"] === null && (message["parentNodeId"] !== null)) {
    context.addIssue({
      code: "custom",
      path: ["parentNodeId"],
      message: "parentNodeId must be null when parentAgentId equals null",
    });
  }
}).superRefine((message, context) => {
  if (message["parentAgentId"] !== null && (message["parentNodeId"] === null || message["parentNodeId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["parentNodeId"],
      message: "parentNodeId must be present when parentAgentId not-equals null",
    });
  }
});
export const agentTicketSetSchema = zod.object({
  "type": zod.literal("agent.ticket.set"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "ticket": zod.string().regex(new RegExp("^(?=.{1,32}$)[A-Z][A-Z0-9]*-[0-9]+$", "u")),
}).strip();
export const agentPaneSizeSetSchema = zod.object({
  "type": zod.literal("agent.pane-size.set"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "cairnAgentId": zod.string().min(1),
  "keep": zod.boolean(),
}).strip();
export const fleetMachineNameSavedSchema = zod.object({
  "type": zod.literal("fleet.machine.name.saved"),
  "requestId": zod.string().min(1),
}).strip();
export const fleetMachineNameSetSchema = zod.object({
  "type": zod.literal("fleet.machine.name.set"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "name": zod.string(),
}).strip();
export const agentRenameSchema = zod.object({
  "type": zod.literal("agent.rename"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "name": zod.string(),
}).strip();
export const agentRestartSchema = zod.object({
  "type": zod.literal("agent.restart"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "permissionMode": zod.enum(["default", "bypass"]),
  "forRole": zod.literal(true).optional(),
}).strip();
export const agentModelRestartSchema = zod.object({
  "type": zod.literal("agent.model.restart"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
}).strip();
export const agentSpeedRestartSchema = zod.object({
  "type": zod.literal("agent.speed.restart"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "codexSpeed": zod.enum(["default", "priority"]),
}).strip();
export const agentForgetSchema = zod.object({
  "type": zod.literal("agent.forget"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "agentName": zod.string().min(1).optional(),
}).strip();
export const agentQuestionAnswerSchema = zod.object({
  "type": zod.literal("agent.question.answer"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "questionId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "answer": zod.string().min(1),
  "freeText": zod.boolean().optional(),
  "open": zod.boolean().optional(),
  "takeover": zod.boolean().optional(),
}).strip();
export const errorSchema = zod.object({
  "type": zod.literal("error"),
  "requestId": zod.string().min(1).optional(),
  "inputLine": zod.object({
    "rows": zod.array(zod.string()).max(200).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 32768, "Entries must fit in 32768 UTF-8 bytes").optional(),
    "tooLong": zod.literal(true).optional(),
    "clearable": zod.literal(false).optional(),
    "unread": zod.literal(true).optional(),
  }).strip().optional(),
  "operationId": zod.string().regex(new RegExp("^[A-Za-z0-9._:-]{8,128}$", "u")).optional(),
  "code": zod.enum(["validation-failed", "unauthorized", "forbidden-origin", "not-found", "machine-not-connected", "already-owned", "stale-owner", "no-lease", "input-overloaded", "question-stale", "answer-conflict", "feed-unavailable", "spawn-failed", "ticket-waits", "agent-name-taken", "target-not-found", "target-has-no-session", "kill-refused-by-daemon", "kill-not-sent", "resync-required", "delivery-unconfirmed", "session-command-menu-open", "version-mismatch", "unknown-message-type", "access-assertion-invalid", "not-implemented", "path-outside-root", "machine-not-local", "corpus-unavailable", "no-corpus", "corpus-write-refused", "knowledge-record-upgrade-required", "operation-conflict", "operation-capacity-exhausted", "not-canonical-machine", "canonical-unreachable", "corpus-inbox-refused", "operator-session-required", "too-soon", "reply-over-cap", "transcript-refused", "file-refused", "not-configured", "not-sent", "internal"]),
  "message": zod.string().min(1),
  "fieldPath": zod.string().min(1).optional(),
  "configKey": zod.string().min(1).optional(),
  "nodeId": zod.string().min(1).optional(),
  "cause": zod.string().min(1).optional(),
  "dispatch": zod.string().min(1).optional(),
  "daemonCode": zod.string().min(1).optional(),
  "corpusWriteRefusal": zod.enum(["no-canonical-config", "not-canonical-host", "root-is-snapshot", "not-authoring-root", "snapshot-marker-present", "root-unresolvable", "authoring-root-unresolvable", "destination-is-snapshot", "destination-escapes-authoring-root", "destination-unresolvable", "destination-dangling-symlink"]).optional(),
  "corpusInboxRefusal": zod.enum(["entry-not-found", "outside-inbox", "collision", "wipe", "stale", "research-gate", "research-override-stale", "secret-detected", "secret-scan-failed"]).optional(),
  "secretScan": zod.object({
    "findings": zod.array(zod.object({
      "kind": zod.string().min(1),
      "where": zod.enum(["text", "frontmatter", "path"]),
      "line": zod.number().int().min(1).nullable(),
      "column": zod.number().int().min(1).nullable(),
    }).strip()).min(1),
    "topicProposal": zod.boolean(),
    "destinationSha256": zod.string().min(1),
    "destinationDisplay": zod.string().min(1),
  }).strip().optional(),
  "transcriptRefusal": zod.enum(["vendor-unsupported", "cursor-stale", "reader-unavailable", "reader-version-unsupported", "output-unavailable"]).optional(),
  "offeredVersions": zod.object({
    "min": zod.number().int().min(1),
    "max": zod.number().int().min(1),
  }).strip().superRefine((message, context) => {
  if (message["max"] < message["min"]) {
    context.addIssue({
      code: "custom",
      path: ["max"],
      message: "max must be greater than or equal to min",
    });
  }
}).optional(),
  "supportedVersions": zod.object({
    "min": zod.number().int().min(1),
    "max": zod.number().int().min(1),
  }).strip().superRefine((message, context) => {
  if (message["max"] < message["min"]) {
    context.addIssue({
      code: "custom",
      path: ["max"],
      message: "max must be greater than or equal to min",
    });
  }
}).optional(),
}).strip().superRefine((message, context) => {
  if (message["code"] !== "not-configured" && (message["configKey"] !== null && message["configKey"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["configKey"],
      message: "configKey must be absent or null when code not-equals \"not-configured\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] !== "not-configured" && (message["nodeId"] !== null && message["nodeId"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["nodeId"],
      message: "nodeId must be absent or null when code not-equals \"not-configured\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] !== "not-sent" && (message["cause"] !== null && message["cause"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cause"],
      message: "cause must be absent or null when code not-equals \"not-sent\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] === "transcript-refused" && (message["transcriptRefusal"] === null || message["transcriptRefusal"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["transcriptRefusal"],
      message: "transcriptRefusal must be present when code equals \"transcript-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] !== "transcript-refused" && (message["transcriptRefusal"] !== null && message["transcriptRefusal"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["transcriptRefusal"],
      message: "transcriptRefusal must be absent or null when code not-equals \"transcript-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] === "corpus-write-refused" && (message["corpusWriteRefusal"] === null || message["corpusWriteRefusal"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["corpusWriteRefusal"],
      message: "corpusWriteRefusal must be present when code equals \"corpus-write-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] !== "corpus-write-refused" && (message["corpusWriteRefusal"] !== null && message["corpusWriteRefusal"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["corpusWriteRefusal"],
      message: "corpusWriteRefusal must be absent or null when code not-equals \"corpus-write-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] === "corpus-inbox-refused" && (message["corpusInboxRefusal"] === null || message["corpusInboxRefusal"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["corpusInboxRefusal"],
      message: "corpusInboxRefusal must be present when code equals \"corpus-inbox-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["code"] !== "corpus-inbox-refused" && (message["corpusInboxRefusal"] !== null && message["corpusInboxRefusal"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["corpusInboxRefusal"],
      message: "corpusInboxRefusal must be absent or null when code not-equals \"corpus-inbox-refused\"",
    });
  }
}).superRefine((message, context) => {
  if (message["corpusInboxRefusal"] === "secret-detected" && (message["secretScan"] === null || message["secretScan"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["secretScan"],
      message: "secretScan must be present when corpusInboxRefusal equals \"secret-detected\"",
    });
  }
}).superRefine((message, context) => {
  if (message["corpusInboxRefusal"] !== "secret-detected" && (message["secretScan"] !== null && message["secretScan"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["secretScan"],
      message: "secretScan must be absent or null when corpusInboxRefusal not-equals \"secret-detected\"",
    });
  }
});
export const transportDropAckSchema = zod.object({
  "type": zod.literal("transport.drop.ack"),
  "requestId": zod.string().regex(new RegExp("^[A-Za-z0-9._-]{1,64}$", "u")),
}).strip();
export const helloAckSchema = zod.object({
  "type": zod.literal("hello.ack"),
  "requestId": zod.string().min(1),
  "protocolVersion": zod.number().int().min(1),
  "protocolVersions": zod.object({
    "min": zod.number().int().min(1),
    "max": zod.number().int().min(1),
  }).strip().superRefine((message, context) => {
  if (message["max"] < message["min"]) {
    context.addIssue({
      code: "custom",
      path: ["max"],
      message: "max must be greater than or equal to min",
    });
  }
}),
  "capabilities": zod.array(zod.string()),
  "nodeId": zod.string().min(1).optional(),
  "ownerId": zod.string().min(1),
  "resumeToken": zod.string().min(1).optional(),
}).strip();
export const agentFeedStatusSchema = zod.object({
  "type": zod.literal("agent.feed.status"),
  "slashCommands": zod.object({
    "revision": zod.string().regex(new RegExp("^[0-9a-f]{64}$", "u")),
    "claude": zod.array(zod.object({
      "name": zod.string().regex(new RegExp("^/[A-Za-z0-9_.:-]{1,128}$", "u")),
      "description": zod.string().regex(new RegExp("^[^\\r\\n]{0,240}$", "u")),
    }).strip()).max(500),
    "codex": zod.array(zod.object({
      "name": zod.string().regex(new RegExp("^/[A-Za-z0-9_.:-]{1,128}$", "u")),
      "description": zod.string().regex(new RegExp("^[^\\r\\n]{0,240}$", "u")),
    }).strip()).max(500),
    "muse": zod.array(zod.object({
      "name": zod.string().regex(new RegExp("^/[A-Za-z0-9_.:-]{1,128}$", "u")),
      "description": zod.string().regex(new RegExp("^[^\\r\\n]{0,240}$", "u")),
    }).strip()).max(500),
    "gemini": zod.array(zod.object({
      "name": zod.string().regex(new RegExp("^/[A-Za-z0-9_.:-]{1,128}$", "u")),
      "description": zod.string().regex(new RegExp("^[^\\r\\n]{0,240}$", "u")),
    }).strip()).max(500).optional(),
  }).strip().nullable().optional(),
  "machineName": zod.string().regex(new RegExp("^(?=.{1,64}$)[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$", "u")).optional(),
  "nodeId": zod.string().min(1).optional(),
  "os": zod.enum(["darwin", "linux", "win32"]).optional(),
  "status": zod.enum(["feed-available", "feed-unavailable"]),
  "rosterComplete": zod.boolean().optional(),
  "reason": zod.string().min(1).optional(),
  "unavailable": zod.enum(["never-connected", "offline", "revoked", "version-mismatch"]).optional(),
  "versionMismatch": zod.object({
    "connector": zod.object({
      "protocolVersion": zod.number().int().min(0),
      "build": zod.string().min(1),
    }).strip(),
    "plane": zod.object({
      "protocolVersion": zod.number().int().min(0),
      "build": zod.string().min(1),
    }).strip(),
  }).strip().optional(),
  "actionCapabilities": zod.array(zod.enum(["workspace.create", "agent.start", "pane.occupancy", "pane.readiness", "pane.input", "agent.prompt", "pane.keys", "pane.close", "directory.list", "directory.resolve", "cancel", "pane.read", "corpus.write", "pane.resize", "agent.forget", "corpus.inbox", "corpus.promote", "corpus.discard", "pane.processes", "process.status", "transcript.read", "transcript.item.read", "agent.rename", "agent.parent.set", "agent.ticket.set", "agent.sessions.list", "agent.sessions.tokens", "agent.restarts", "agent.switch", "agent.settings.read", "agent.paid-model.read", "agent.command.proof", "agent.compact.proof", "gateway.key.issue", "gateway.key.store", "gateway.keys.reconcile", "balancer.accounts", "balancer.gatewayEndpoints", "balancer.providerKeys", "terminal.run", "terminal.run.read"])).optional(),
  "terminals": zod.boolean().optional(),
  "corpusApprovalEpoch": zod.string().min(1).optional(),
  "promptAttachments": zod.boolean().optional(),
  "guardedStop": zod.boolean().optional(),
  "museSwitch": zod.boolean().optional(),
  "clearLine": zod.boolean().optional(),
  "sessionCommands": zod.boolean().optional(),
  "bypass": zod.enum(["allowed", "not-allowed"]).optional(),
  "launchModels": zod.object({
    "claude": zod.array(zod.string().min(1)).min(1).optional(),
    "codex": zod.array(zod.string().min(1)).min(1).optional(),
    "muse": zod.array(zod.string().min(1)).min(1).optional(),
    "gemini": zod.array(zod.string().min(1)).min(1).optional(),
  }).strip().optional(),
  "geminiRouteModels": zod.object({
    "gateway": zod.array(zod.string().min(1)).min(1).optional(),
    "own-login": zod.array(zod.string().min(1)).min(1).optional(),
  }).strip().optional(),
  "codexModelEfforts": zod.array(zod.object({
    "model": zod.string().min(1),
    "efforts": zod.array(zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"])).min(1),
  }).strip()).optional(),
  "agentCliPresence": zod.object({
    "claude": zod.enum(["present", "missing"]).optional(),
    "codex": zod.enum(["present", "missing"]).optional(),
    "muse": zod.enum(["present", "missing"]).optional(),
    "gemini": zod.enum(["present", "missing"]).optional(),
  }).strip().optional(),
  "launchRoutes": zod.object({
    "claude": zod.discriminatedUnion("route", [zod.object({
      "route": zod.literal("none"),
    }).strict(), zod.object({
      "route": zod.literal("configured"),
      "label": zod.string().min(1),
    }).strict(), zod.object({
      "route": zod.literal("unusable"),
      "reason": zod.string().min(1),
    }).strict()]).optional(),
    "codex": zod.discriminatedUnion("route", [zod.object({
      "route": zod.literal("none"),
    }).strict(), zod.object({
      "route": zod.literal("configured"),
      "label": zod.string().min(1),
    }).strict(), zod.object({
      "route": zod.literal("unusable"),
      "reason": zod.string().min(1),
    }).strict()]).optional(),
    "muse": zod.discriminatedUnion("route", [zod.object({
      "route": zod.literal("none"),
    }).strict(), zod.object({
      "route": zod.literal("configured"),
      "label": zod.string().min(1),
    }).strict(), zod.object({
      "route": zod.literal("unusable"),
      "reason": zod.string().min(1),
    }).strict()]).optional(),
    "gemini": zod.discriminatedUnion("route", [zod.object({
      "route": zod.literal("none"),
    }).strict(), zod.object({
      "route": zod.literal("configured"),
      "label": zod.string().min(1),
    }).strict(), zod.object({
      "route": zod.literal("unusable"),
      "reason": zod.string().min(1),
    }).strict()]).optional(),
  }).strip().optional(),
  "launchEnvironment": zod.object({
    "anthropicApiKey": zod.discriminatedUnion("status", [zod.object({
      "status": zod.literal("present"),
    }).strict(), zod.object({
      "status": zod.literal("absent"),
    }).strict(), zod.object({
      "status": zod.literal("could-not-check"),
      "reason": zod.string().min(1),
    }).strict()]),
    "observedAgeMilliseconds": zod.number().int().min(0).optional(),
  }).strip().optional(),
  "fleetSettings": zod.object({
    "family": zod.literal("models"),
    "appliedVersion": zod.string().min(1).nullable(),
    "pinned": zod.array(zod.string().min(1)),
    "recordState": zod.enum(["present", "absent", "unreadable", "malformed", "failed"]),
    "freshness": zod.enum(["current", "stale"]),
    "error": zod.enum(["file-missing", "file-incomplete", "file-unreadable", "file-malformed", "record-unreadable", "record-malformed", "record-foreign", "apply-failed", "observation-failed"]).optional(),
  }).strip().optional(),
  "harness": zod.object({
    "report": zod.object({
      "cairn": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "version": zod.string().min(1),
          "build": zod.string().min(1),
          "generation": zod.number().int().min(0).nullable(),
        }).strip(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
      }).strict()]),
      "agentConfig": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "result": zod.enum(["success", "failed"]),
          "commit": zod.string().regex(new RegExp("^[0-9a-f]{40}$", "u")).nullable(),
          "time": zod.string().min(1),
          "reason": zod.string().regex(new RegExp("^[\\s\\S]{0,200}$", "u")),
          "skipped": zod.array(zod.string().min(1)).optional(),
        }).strip(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
      }).strict()]),
      "claudeCode": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "version": zod.string().min(1),
        }).strip(),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict()]),
      "codex": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "version": zod.string().min(1),
        }).strip(),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict()]),
      "muse": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "version": zod.string().min(1),
        }).strip(),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict()]).optional(),
      "agy": zod.discriminatedUnion("status", [zod.object({
        "status": zod.literal("read"),
        "value": zod.object({
          "version": zod.string().min(1),
        }).strip(),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict(), zod.object({
        "status": zod.literal("unknown"),
        "reason": zod.string().min(1),
        "source": zod.enum(["pane", "service"]).optional(),
        "path": zod.string().min(1).optional(),
        "alternates": zod.array(zod.object({
          "path": zod.string().min(1),
          "origin": zod.enum(["pane", "service", "both"]),
          "version": zod.discriminatedUnion("status", [zod.object({
            "status": zod.literal("read"),
            "value": zod.object({
              "version": zod.string().min(1),
            }).strip(),
          }).strict(), zod.object({
            "status": zod.literal("unknown"),
            "reason": zod.string().min(1),
          }).strict()]),
        }).strip()).optional(),
        "alternatesTruncated": zod.object({
          "total": zod.number().int().min(0),
        }).strip().optional(),
      }).strict()]).optional(),
      "routing": zod.object({
        "claude": zod.discriminatedUnion("status", [zod.object({
          "status": zod.literal("read"),
          "value": zod.discriminatedUnion("kind", [zod.object({
            "kind": zod.literal("endpoint"),
            "host": zod.string().min(1),
            "port": zod.number().int().min(1).max(65535),
          }).strict(), zod.object({
            "kind": zod.literal("not-set"),
          }).strict()]),
        }).strict(), zod.object({
          "status": zod.literal("unknown"),
          "reason": zod.string().min(1),
        }).strict()]),
        "codex": zod.discriminatedUnion("status", [zod.object({
          "status": zod.literal("read"),
          "value": zod.discriminatedUnion("kind", [zod.object({
            "kind": zod.literal("endpoint"),
            "host": zod.string().min(1),
            "port": zod.number().int().min(1).max(65535),
          }).strict(), zod.object({
            "kind": zod.literal("not-set"),
          }).strict()]),
        }).strict(), zod.object({
          "status": zod.literal("unknown"),
          "reason": zod.string().min(1),
        }).strict()]),
      }).strip(),
    }).strip().nullable(),
    "freshness": zod.enum(["current", "stale"]),
    "drift": zod.object({
      "cairn": zod.object({
        "state": zod.enum(["current", "behind", "ahead", "differs", "unknown", "failed"]),
        "reason": zod.string().min(1).optional(),
      }).strip(),
      "agentConfig": zod.object({
        "state": zod.enum(["current", "behind", "ahead", "differs", "unknown", "failed"]),
        "reason": zod.string().min(1).optional(),
      }).strip(),
      "claudeCode": zod.object({
        "state": zod.enum(["current", "behind", "ahead", "differs", "unknown", "failed"]),
        "reason": zod.string().min(1).optional(),
      }).strip(),
      "codex": zod.object({
        "state": zod.enum(["current", "behind", "ahead", "differs", "unknown", "failed"]),
        "reason": zod.string().min(1).optional(),
      }).strip(),
    }).strip(),
  }).strip().optional(),
  "build": zod.string().min(1).optional(),
  "corpusTools": zod.object({
    "claude": zod.enum(["registered", "missing"]).optional(),
    "codex": zod.enum(["registered", "missing"]).optional(),
    "gemini": zod.enum(["registered", "missing", "disabled"]).optional(),
  }).strip().optional(),
  "updateCommand": zod.string().min(1).optional(),
  "updateBuild": zod.string().min(1).optional(),
  "updateBlocked": zod.enum(["mac-password", "move-stuck", "move-unknown", "moving", "no-terminal", "updating"]).optional(),
  "hostUpdate": zod.object({
    "build": zod.string().min(1),
    "updateFirst": zod.array(zod.string().min(1)).optional(),
    "unchecked": zod.array(zod.string().min(1)).optional(),
  }).strip().optional(),
  "fleetDefaultsSource": zod.object({
    "state": zod.enum(["ready", "missing", "unreadable", "malformed"]),
    "version": zod.string().min(1).nullable(),
  }).strip().optional(),
  "corpusHelper": zod.object({
    "state": zod.enum(["ready", "restarting", "failing"]),
    "exitsInWindow": zod.number().int().min(0),
  }).strip().nullable().optional(),
  "corpusHost": zod.object({
    "nodeId": zod.string().min(1),
    "state": zod.literal("host-unreachable"),
  }).strip().nullable().optional(),
}).strip().superRefine((message, context) => {
  if (message["status"] !== "feed-unavailable" && (message["unavailable"] !== null && message["unavailable"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["unavailable"],
      message: "unavailable must be absent or null when status not-equals \"feed-unavailable\"",
    });
  }
}).superRefine((message, context) => {
  if (message["unavailable"] === "version-mismatch" && (message["versionMismatch"] === null || message["versionMismatch"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["versionMismatch"],
      message: "versionMismatch must be present when unavailable equals \"version-mismatch\"",
    });
  }
}).superRefine((message, context) => {
  if (message["unavailable"] !== "version-mismatch" && (message["versionMismatch"] !== null && message["versionMismatch"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["versionMismatch"],
      message: "versionMismatch must be absent or null when unavailable not-equals \"version-mismatch\"",
    });
  }
});
export const agentStateSchema = zod.object({
  "type": zod.literal("agent.state"),
  "agentSwitch": zod.object({
    "id": zod.string().regex(new RegExp("^.+$", "u")),
    "permissionMode": zod.enum(["default", "bypass"]),
    "state": zod.enum(["waiting", "starting", "stopped", "switched", "closed"]),
    "reason": zod.enum(["not-stopped", "conversation-changed", "other-process", "other-mode", "mode-unread", "other-model", "no-home-pane", "start-unconfirmed", "start-refused", "cancelled"]).optional(),
    "detail": zod.string().regex(new RegExp("^.+$", "u")).optional(),
    "launch": zod.object({
      "to": zod.object({
        "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
        "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
      }).strip(),
      "from": zod.object({
        "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
        "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
      }).strip().optional(),
      "next": zod.enum(["to", "from"]).optional(),
    }).strip().optional(),
    "forRole": zod.literal(true).optional(),
    "codexSpeed": zod.enum(["default", "priority"]).optional(),
  }).strip().optional(),
  "codexSpeed": zod.enum(["default", "priority"]).optional(),
  "away": zod.boolean().optional(),
  "slashCommands": zod.array(zod.object({
    "name": zod.string().regex(new RegExp("^/[A-Za-z0-9_.:-]{1,128}$", "u")),
    "description": zod.string().regex(new RegExp("^[^\\r\\n]{0,240}$", "u")),
  }).strip()).max(500).optional(),
  "nodeId": zod.string().min(1).optional(),
  "agentId": zod.string().min(1),
  "name": zod.string().min(1),
  "agentName": zod.string().min(1).optional(),
  "restoredName": zod.string().min(1).optional(),
  "sessionId": zod.string().min(1).nullable(),
  "cwd": zod.string().min(1).optional(),
  "githubRepo": zod.string().min(1).optional(),
  "paneId": zod.string().min(1),
  "parentAgentId": zod.string().min(1).nullable(),
  "parentRef": zod.object({
    "kind": zod.enum(["name", "id", "cairn", "session"]),
    "node": zod.string().min(1),
    "value": zod.string().min(1),
  }).strip().optional(),
  "parentLinksUnavailable": zod.boolean().optional(),
  "parentLabel": zod.string().min(1).optional(),
  "role": zod.enum(["orchestrator", "lane", "director"]).optional(),
  "startedRole": zod.enum(["orchestrator", "lane", "director"]).optional(),
  "agentKind": zod.enum(["claude", "codex", "muse", "gemini"]).optional(),
  "harness": zod.string().min(1).optional(),
  "model": zod.string().min(1).optional(),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal", "unknown"]).optional(),
  "launchSource": zod.enum(["requested", "observed", "unknown"]).optional(),
  "questionId": zod.string().min(1).nullable(),
  "questionAcceptsText": zod.boolean().optional(),
  "questionNeedsOpen": zod.boolean().optional(),
  "occurrenceId": zod.string().min(1),
  "reviewPullRequest": zod.number().int().min(1).optional(),
  "reviewQueueWaiting": zod.literal(true).optional(),
  "ticketFinished": zod.boolean().optional(),
  "oneShot": zod.boolean().optional(),
  "changedAt": zod.string().min(1).optional(),
  "sidecarNow": zod.string().min(1).optional(),
  "nativeRows": zod.number().int().min(1).optional(),
  "nativeColumns": zod.number().int().min(1).optional(),
  "paneSize": zod.enum(["off", "kept", "setting", "cannot-keep", "unavailable"]).optional(),
  "compactPress": zod.object({
    "step": zod.enum(["handoff", "compacting", "ended"]),
    "reason": zod.enum(["compacted", "already-compacted", "not-confirmed", "out-of-date", "send-refused", "agent-changed", "cancelled", "compaction-unconfirmed", "compact-sent", "host-restarted"]).optional(),
    "detail": zod.string().min(1).optional(),
  }).strip().optional(),
  "apiErrorRetry": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("waiting"),
    "nextTryAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
  }).strict(), zod.object({
    "kind": zod.literal("continued"),
    "continuedAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
  }).strict(), zod.object({
    "kind": zod.literal("not-curable"),
    "label": zod.string().min(1),
  }).strict(), zod.object({
    "kind": zod.literal("exhausted"),
    "reason": zod.enum(["too-old", "tries-used"]),
  }).strict()]).optional(),
  "inputReady": zod.boolean().optional(),
  "hasWorked": zod.boolean().optional(),
  "cairnAgentId": zod.string().min(1).nullable().optional(),
  "cairnAgentIdStatus": zod.enum(["bound", "unproven", "none", "store-unreadable"]).optional(),
  "permissionMode": zod.enum(["default", "bypass"]).optional(),
  "livePermissionMode": zod.enum(["bypass", "default", "plan", "accept-edits", "auto", "dont-ask"]).optional(),
  "lastTurn": zod.object({
    "id": zod.string().min(1),
    "at": zod.string().min(1),
    "workedAt": zod.string().min(1).optional(),
    "error": zod.object({
      "curable": zod.boolean(),
      "code": zod.string().min(1),
      "message": zod.string(),
    }).strip().optional(),
  }).strip().optional(),
  "geminiRoute": zod.enum(["gateway", "own-login"]).optional(),
  "paidKey": zod.string().min(1).optional(),
  "paidRecord": zod.enum(["unreadable", "unmatched"]).optional(),
  "ticket": zod.discriminatedUnion("status", [zod.object({
    "status": zod.literal("known"),
    "key": zod.string().regex(new RegExp("^(?=.{1,32}$)[A-Z][A-Z0-9]*-[0-9]+$", "u")),
  }).strict(), zod.object({
    "status": zod.literal("unknown"),
  }).strict()]).optional(),
  "modelObservation": zod.object({
    "value": zod.string().regex(new RegExp("^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,127}$", "u")),
    "source": zod.enum(["live", "at-start", "unconfirmed"]),
  }).strip().optional(),
  "effortObservation": zod.object({
    "value": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]),
    "source": zod.enum(["live", "at-start", "unconfirmed"]),
  }).strip().optional(),
  "unknownReason": zod.enum(["screen-pending", "screen-unreadable", "screen-unparsed", "prompt-unrecognized", "not-observed", "background-unread", "record-unreadable", "record-unrecognized", "record-gap"]).optional(),
  "background": zod.boolean().optional(),
  "activeRun": zod.object({
    "label": zod.string().min(1),
    "startedAt": zod.string().min(1),
  }).strip().optional(),
  "replaces": zod.object({
    "occurrenceId": zod.string().min(1),
    "sessionId": zod.string().min(1),
  }).strip().optional(),
  "state": zod.enum(["waiting", "blocked", "question", "running", "starting", "unknown"]),
}).strip().superRefine((message, context) => {
  if (message["state"] === "unknown" && (message["unknownReason"] === null || message["unknownReason"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["unknownReason"],
      message: "unknownReason must be present when state equals \"unknown\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] !== "unknown" && (message["unknownReason"] !== null && message["unknownReason"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["unknownReason"],
      message: "unknownReason must be absent or null when state not-equals \"unknown\"",
    });
  }
}).superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] === "bound" && (message["cairnAgentId"] === null || message["cairnAgentId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentId"],
      message: "cairnAgentId must be present when cairnAgentIdStatus equals \"bound\"",
    });
  }
}).superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] !== "bound" && (message["cairnAgentId"] !== null && message["cairnAgentId"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentId"],
      message: "cairnAgentId must be absent or null when cairnAgentIdStatus not-equals \"bound\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] === "question" && (message["questionId"] === null || message["questionId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["questionId"],
      message: "questionId must be present when state equals \"question\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] !== "question" && (message["questionId"] !== null)) {
    context.addIssue({
      code: "custom",
      path: ["questionId"],
      message: "questionId must be null when state not-equals \"question\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] !== "starting" && (message["sessionId"] === null || message["sessionId"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "sessionId must be present when state not-equals \"starting\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] === "starting" && (message["sessionId"] !== null)) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "sessionId must be null when state equals \"starting\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] !== "starting" && (message["inputReady"] !== null && message["inputReady"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["inputReady"],
      message: "inputReady must be absent or null when state not-equals \"starting\"",
    });
  }
}).superRefine((message, context) => {
  if (message["state"] !== "starting" && (message["hasWorked"] !== null && message["hasWorked"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["hasWorked"],
      message: "hasWorked must be absent or null when state not-equals \"starting\"",
    });
  }
});
export const agentGoneSchema = zod.object({
  "type": zod.literal("agent.gone"),
  "nodeId": zod.string().min(1).optional(),
  "agentId": zod.string().min(1),
  "sessionId": zod.string().min(1).nullable(),
  "paneId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "reason": zod.enum(["pane-closed", "snapshot-absent"]),
  "replacedBy": zod.object({
    "occurrenceId": zod.string().min(1),
    "sessionId": zod.string().min(1).optional(),
  }).strip().optional(),
  "switched": zod.boolean().optional(),
}).strip().superRefine((message, context) => {
  if (message["reason"] === "pane-closed" && (message["replacedBy"] !== null && message["replacedBy"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["replacedBy"],
      message: "replacedBy must be absent or null when reason equals \"pane-closed\"",
    });
  }
}).superRefine((message, context) => {
  if (message["sessionId"] === null && (message["replacedBy"] !== null && message["replacedBy"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["replacedBy"],
      message: "replacedBy must be absent or null when sessionId equals null",
    });
  }
});
const paneAttachedValidator = zod.object({
  "type": zod.literal("pane.attached"),
  "requestId": zod.string().min(1),
  "sequence": zod.number().int().min(0),
  "paneId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["paneId"] !== undefined && message["epoch"] !== undefined && message["sessionId"] !== undefined && message["occurrenceId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["paneId"] !== undefined && message["epoch"] !== undefined && message["occurrenceId"] !== undefined && message["sessionId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["paneId"] === undefined && message["epoch"] === undefined && message["sessionId"] === undefined && message["occurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["paneId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneAttachedSchema: zod.ZodType<PaneAttachedMessage> = paneAttachedValidator as zod.ZodType<PaneAttachedMessage>;
const paneSnapshotValidator = zod.object({
  "type": zod.literal("pane.snapshot"),
  "requestId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "sequence": zod.number().int().min(0),
  "truncated": zod.boolean(),
  "truncationMarker": zod.string().optional(),
  "full": zod.literal(true),
  "geometry": zod.object({
    "width": zod.number().int().min(1),
    "height": zod.number().int().min(1),
  }).strip(),
  "epochReason": zod.enum(["resubscribe", "resize", "overflow", "frame-too-large"]),
  "data": zod.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "Expected base64-encoded bytes"),
  "paneId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["paneId"] !== undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["paneId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["paneId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneSnapshotSchema: zod.ZodType<PaneSnapshotMessage> = paneSnapshotValidator as zod.ZodType<PaneSnapshotMessage>;
const paneOutputValidator = zod.object({
  "type": zod.literal("pane.output"),
  "epoch": zod.number().int().min(1),
  "sequence": zod.number().int().min(0),
  "full": zod.boolean(),
  "redraw": zod.literal(true).optional(),
  "geometry": zod.object({
    "width": zod.number().int().min(1),
    "height": zod.number().int().min(1),
  }).strip(),
  "epochReason": zod.enum(["resubscribe", "resize", "overflow", "frame-too-large"]),
  "data": zod.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "Expected base64-encoded bytes"),
  "paneId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["paneId"] !== undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["paneId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["paneId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneOutputSchema: zod.ZodType<PaneOutputMessage> = paneOutputValidator as zod.ZodType<PaneOutputMessage>;
const paneResyncRequiredValidator = zod.object({
  "type": zod.literal("pane.resync-required"),
  "epoch": zod.number().int().min(1),
  "sequence": zod.number().int().min(0),
  "epochReason": zod.enum(["resubscribe", "resize", "overflow", "frame-too-large"]),
  "reason": zod.enum(["slow-consumer", "history-overflow", "stream-closed", "frame-too-large"]),
  "paneId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["paneId"] !== undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["paneId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["paneId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneResyncRequiredSchema: zod.ZodType<PaneResyncRequiredMessage> = paneResyncRequiredValidator as zod.ZodType<PaneResyncRequiredMessage>;
const paneResizedValidator = zod.object({
  "type": zod.literal("pane.resized"),
  "requestId": zod.string().min(1),
  "geometry": zod.object({
    "width": zod.number().int().min(1).max(65535),
    "height": zod.number().int().min(1).max(65535),
  }).strip(),
  "outcome": zod.enum(["applied", "reverted"]).optional(),
  "requested": zod.object({
    "width": zod.number().int().min(1).max(65535),
    "height": zod.number().int().min(1).max(65535),
  }).strip().optional(),
  "confirmed": zod.enum(["rows"]).optional(),
  "nodeId": zod.string().min(1).optional(),
  "paneId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["nodeId"] !== undefined && message["paneId"] !== undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["nodeId"] === undefined && message["paneId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["nodeId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneResizedSchema: zod.ZodType<PaneResizedMessage> = paneResizedValidator as zod.ZodType<PaneResizedMessage>;
const paneDetachedValidator = zod.object({
  "type": zod.literal("pane.detached"),
  "requestId": zod.string().min(1),
  "paneId": zod.string().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
  "operatorTerminalId": zod.string().regex(new RegExp("^[A-Za-z0-9-]{1,64}$", "u")).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["paneId"] !== undefined && message["sessionId"] !== undefined && message["occurrenceId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["paneId"] !== undefined && message["occurrenceId"] !== undefined && message["sessionId"] === undefined && message["operatorTerminalId"] === undefined)) + Number((message["operatorTerminalId"] !== undefined && message["paneId"] === undefined && message["sessionId"] === undefined && message["occurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["paneId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const paneDetachedSchema: zod.ZodType<PaneDetachedMessage> = paneDetachedValidator as zod.ZodType<PaneDetachedMessage>;
export const paneRecentSchema = zod.object({
  "type": zod.literal("pane.recent"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "text": zod.string(),
  "truncated": zod.boolean(),
  "coverage": zod.enum(["complete", "limit-reached", "screen-only", "unconfirmed"]).optional(),
}).strip();
export const agentCommandResultSchema = zod.object({
  "type": zod.literal("agent.command.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "refused", "not-confirmed"]),
  "reason": zod.string().min(1).optional(),
}).strip();
export const agentMessageResultSchema = zod.object({
  "type": zod.literal("agent.message.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["delivered", "refused", "pending", "not-confirmed"]),
  "reason": zod.string().min(1).optional(),
  "target": zod.object({
    "name": zod.string().min(1),
    "machine": zod.string().min(1),
  }).strip().optional(),
  "unsearched": zod.array(zod.string().min(1)).optional(),
  "urgentPrompt": zod.enum(["typed", "pending", "unconfirmed"]).optional(),
}).strip();
export const agentCompactResultSchema = zod.object({
  "type": zod.literal("agent.compact.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["accepted", "refused"]),
  "reason": zod.string().min(1).optional(),
}).strip();
export const laneCopiesResultSchema = zod.object({
  "type": zod.literal("lane.copies.result"),
  "requestId": zod.string().min(1),
  "fleetNotRead": zod.boolean().optional(),
  "machines": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "state": zod.enum(["listed", "no-answer"]),
    "reason": zod.string().min(1).optional(),
    "copies": zod.array(zod.object({
      "folder": zod.string().min(1),
      "agent": zod.string().min(1),
      "ticket": zod.string().min(1),
      "branch": zod.string().min(1),
      "why": zod.string().min(1),
      "push": zod.string().min(1).optional(),
    }).strip()).optional(),
  }).strip()),
}).strip();
export const agentRestartsResultSchema = zod.object({
  "type": zod.literal("agent.restarts.result"),
  "requestId": zod.string().min(1),
  "machines": zod.array(zod.object({
    "nodeId": zod.string().min(1),
    "state": zod.enum(["off", "waiting", "listed", "no-answer"]),
    "since": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
    "reason": zod.string().min(1).optional(),
    "refused": zod.string().min(1).optional(),
    "unconfirmed": zod.boolean().optional(),
    "entries": zod.array(zod.object({
      "cairnAgentId": zod.string().min(1),
      "name": zod.string().min(1).optional(),
      "kind": zod.string().min(1),
      "paneId": zod.string().min(1).optional(),
      "reason": zod.string().min(1),
      "working": zod.boolean(),
      "command": zod.string().min(1).optional(),
      "switch": zod.object({
        "id": zod.string().regex(new RegExp("^.+$", "u")),
        "permissionMode": zod.enum(["default", "bypass"]),
        "state": zod.enum(["waiting", "starting", "stopped", "switched", "closed"]),
        "reason": zod.enum(["not-stopped", "conversation-changed", "other-process", "other-mode", "mode-unread", "other-model", "no-home-pane", "start-unconfirmed", "start-refused", "cancelled"]).optional(),
        "detail": zod.string().regex(new RegExp("^.+$", "u")).optional(),
        "launch": zod.object({
          "to": zod.object({
            "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
            "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
          }).strip(),
          "from": zod.object({
            "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
            "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
          }).strip().optional(),
          "next": zod.enum(["to", "from"]).optional(),
        }).strip().optional(),
        "forRole": zod.literal(true).optional(),
        "codexSpeed": zod.enum(["default", "priority"]).optional(),
      }).strip().optional(),
    }).strip()).optional(),
  }).strip()),
}).strip();
export const agentSessionsListedSchema = zod.object({
  "type": zod.literal("agent.sessions.listed"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "kind": zod.enum(["claude", "codex", "gemini", "muse"]),
  "workingDirectory": zod.string().min(1),
  "entries": zod.array(zod.object({
    "sessionId": zod.string().min(1),
    "title": zod.string().min(1),
    "lastActiveAt": zod.string().min(1),
    "profileStatus": zod.enum(["pinned", "unpinned", "unavailable"]).optional(),
    "paidKey": zod.string().min(1).optional(),
    "paidRecord": zod.enum(["unreadable"]).optional(),
  }).strip()),
  "olderCount": zod.number().int().min(0),
  "complete": zod.boolean(),
  "unreadable": zod.number().int().min(0),
}).strip();
export const transcriptPageSchema = zod.object({
  "type": zod.literal("transcript.page"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "items": zod.array(zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("you"),
    "itemId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "recordedAt": zod.string().min(1).nullable(),
    "text": zod.string(),
    "clip": zod.object({
      "clipped": zod.boolean(),
      "shownBytes": zod.number().int().min(0).optional(),
      "totalBytes": zod.number().int().min(1).optional(),
    }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
    "abandoned": zod.boolean(),
    "sender": zod.object({
      "kind": zod.enum(["operator", "director", "orchestrator", "lane", "automation"]),
      "relation": zod.enum(["your", "other"]).optional(),
      "name": zod.string().min(1).optional(),
      "machine": zod.string().min(1).optional(),
      "via": zod.enum(["web", "ask"]).optional(),
    }).strip().optional(),
    "images": zod.array(zod.object({
      "id": zod.string().min(1),
      "type": zod.enum(["png", "jpeg"]),
      "sizeBytes": zod.number().int().min(1),
      "state": zod.enum(["kept", "gone", "not-kept"]),
    }).strip()).optional(),
    "sends": zod.array(zod.string().min(1)).optional(),
    "canceled": zod.boolean().optional(),
  }).strict(), zod.object({
    "kind": zod.literal("agent"),
    "itemId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "recordedAt": zod.string().min(1).nullable(),
    "text": zod.string(),
    "clip": zod.object({
      "clipped": zod.boolean(),
      "shownBytes": zod.number().int().min(0).optional(),
      "totalBytes": zod.number().int().min(1).optional(),
    }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
    "abandoned": zod.boolean(),
  }).strict(), zod.object({
    "kind": zod.literal("tool"),
    "itemId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "recordedAt": zod.string().min(1).nullable(),
    "toolName": zod.string().min(1),
    "inputSummary": zod.string(),
    "text": zod.string().nullable(),
    "clip": zod.object({
      "clipped": zod.boolean(),
      "shownBytes": zod.number().int().min(0).optional(),
      "totalBytes": zod.number().int().min(1).optional(),
    }).strip().superRefine((message, context) => {
  if (message["clipped"] === true && (message["shownBytes"] === null || message["shownBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === true && (message["totalBytes"] === null || message["totalBytes"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be present when clipped equals true",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["shownBytes"] !== null && message["shownBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["shownBytes"],
      message: "shownBytes must be absent or null when clipped equals false",
    });
  }
}).superRefine((message, context) => {
  if (message["clipped"] === false && (message["totalBytes"] !== null && message["totalBytes"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be absent or null when clipped equals false",
    });
  }
}),
    "abandoned": zod.boolean(),
    "noFullOutput": zod.boolean().optional(),
    "failed": zod.boolean().optional(),
  }).strict(), zod.object({
    "kind": zod.literal("divider"),
    "itemId": zod.string().min(1),
    "revision": zod.number().int().min(0),
    "recordedAt": zod.string().min(1).nullable(),
    "reason": zod.enum(["compaction", "rewind", "tools-reconnected"]),
    "sender": zod.object({
      "kind": zod.enum(["operator", "director", "orchestrator", "lane", "automation"]),
      "relation": zod.enum(["your", "other"]).optional(),
      "name": zod.string().min(1).optional(),
      "machine": zod.string().min(1).optional(),
      "via": zod.enum(["web", "ask"]).optional(),
    }).strip().optional(),
  }).strict()])),
  "cursor": zod.string().min(1),
  "reachedEnd": zod.boolean(),
  "waiting": zod.array(zod.string()).max(32).optional(),
}).strip();
export const transcriptItemChunkSchema = zod.object({
  "type": zod.literal("transcript.item.chunk"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "itemId": zod.string().min(1),
  "text": zod.string(),
  "nextOffset": zod.number().int().min(0),
  "totalBytes": zod.number().int().min(0),
  "last": zod.boolean(),
}).strip().superRefine((message, context) => {
  if (message["totalBytes"] < message["nextOffset"]) {
    context.addIssue({
      code: "custom",
      path: ["totalBytes"],
      message: "totalBytes must be greater than or equal to nextOffset",
    });
  }
});
const leaseGrantedValidator = zod.object({
  "type": zod.literal("lease.granted"),
  "nodeId": zod.string().min(1).optional(),
  "requestId": zod.string().min(1),
  "ownerId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "expiresAt": zod.string().min(1),
  "expiresInMilliseconds": zod.number().int().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseGrantedSchema: zod.ZodType<LeaseGrantedMessage> = leaseGrantedValidator as zod.ZodType<LeaseGrantedMessage>;
const leaseRejectedValidator = zod.object({
  "type": zod.literal("lease.rejected"),
  "nodeId": zod.string().min(1).optional(),
  "requestId": zod.string().min(1),
  "reason": zod.enum(["already-owned", "stale-owner", "no-lease"]),
  "ownerId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1).optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseRejectedSchema: zod.ZodType<LeaseRejectedMessage> = leaseRejectedValidator as zod.ZodType<LeaseRejectedMessage>;
const leaseReleasedValidator = zod.object({
  "type": zod.literal("lease.released"),
  "nodeId": zod.string().min(1).optional(),
  "requestId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "reason": zod.enum(["released", "expired", "disconnected"]),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseReleasedSchema: zod.ZodType<LeaseReleasedMessage> = leaseReleasedValidator as zod.ZodType<LeaseReleasedMessage>;
const leaseTransferredValidator = zod.object({
  "type": zod.literal("lease.transferred"),
  "nodeId": zod.string().min(1).optional(),
  "sessionId": zod.string().min(1),
  "ownerId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
  "expiresAt": zod.string().min(1),
  "expiresInMilliseconds": zod.number().int().min(1).optional(),
  "replacedOccurrenceId": zod.string().min(1).optional(),
  "replacedSessionId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["replacedOccurrenceId"] !== undefined && message["replacedSessionId"] === undefined)) + Number((message["replacedSessionId"] !== undefined && message["replacedOccurrenceId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["replacedOccurrenceId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const leaseTransferredSchema: zod.ZodType<LeaseTransferredMessage> = leaseTransferredValidator as zod.ZodType<LeaseTransferredMessage>;
export const inputAcceptedSchema = zod.object({
  "type": zod.literal("input.accepted"),
  "requestId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
}).strip();
const keysAcceptedValidator = zod.object({
  "type": zod.literal("keys.accepted"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "deliveryNote": zod.string().min(1).optional(),
  "cancel": zod.enum(["canceled", "partly", "already-received", "refused", "unknown"]).optional(),
  "inputLine": zod.object({
    "rows": zod.array(zod.string()).max(200).refine((items) => new TextEncoder().encode(JSON.stringify(items)).byteLength <= 32768, "Entries must fit in 32768 UTF-8 bytes").optional(),
    "tooLong": zod.literal(true).optional(),
    "clearable": zod.literal(false).optional(),
    "unread": zod.literal(true).optional(),
  }).strip().optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const keysAcceptedSchema: zod.ZodType<KeysAcceptedMessage> = keysAcceptedValidator as zod.ZodType<KeysAcceptedMessage>;
const promptAcceptedValidator = zod.object({
  "type": zod.literal("prompt.accepted"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "deliveryNote": zod.string().min(1).optional(),
  "startedBy": zod.enum(["working", "text"]),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const promptAcceptedSchema: zod.ZodType<PromptAcceptedMessage> = promptAcceptedValidator as zod.ZodType<PromptAcceptedMessage>;
export const promptDeliveredSchema = zod.object({
  "type": zod.literal("prompt.delivered"),
  "requestId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "epoch": zod.number().int().min(1),
}).strip();
export const reportStatusSchema = zod.object({
  "type": zod.literal("report.status"),
  "requestId": zod.string().min(1),
  "attemptId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")).optional(),
  "status": zod.enum(["queued", "not-sent", "possibly-written", "written", "unknown"]),
  "holdMs": zod.number().int().min(0).optional(),
  "held": zod.boolean().optional(),
}).strip();
const promptPendingValidator = zod.object({
  "type": zod.literal("prompt.pending"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1).optional(),
  "epoch": zod.number().int().min(1),
  "waitedMs": zod.number().int().min(0),
  "deliveryNote": zod.string().min(1).optional(),
  "promptInComposer": zod.boolean().optional(),
  "sessionId": zod.string().min(1).optional(),
  "occurrenceId": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["sessionId"] !== undefined && message["occurrenceId"] === undefined)) + Number((message["occurrenceId"] !== undefined && message["sessionId"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const promptPendingSchema: zod.ZodType<PromptPendingMessage> = promptPendingValidator as zod.ZodType<PromptPendingMessage>;
export const questionAnswerAcceptedSchema = zod.object({
  "type": zod.literal("question.answer.accepted"),
  "requestId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "questionId": zod.string().min(1),
  "outcome": zod.enum(["written", "partial-delivery"]),
}).strip();
export const agentSpawnedSchema = zod.object({
  "type": zod.literal("agent.spawned"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "name": zod.string().min(1),
  "startedState": zod.enum(["interactive_ready", "working", "blocked"]).optional(),
  "sessionId": zod.string().min(1).nullable(),
  "paneId": zod.string().min(1),
  "parentAgentId": zod.string().min(1).nullable(),
  "parentRef": zod.object({
    "kind": zod.enum(["name", "id", "cairn", "session"]),
    "node": zod.string().min(1),
    "value": zod.string().min(1),
  }).strip().optional(),
  "role": zod.enum(["orchestrator", "lane", "director"]).optional(),
  "agentKind": zod.enum(["claude", "codex", "muse", "gemini"]).optional(),
  "harness": zod.string().min(1).optional(),
  "model": zod.string().min(1).optional(),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal", "unknown"]).optional(),
  "groupingStatus": zod.enum(["grouped", "ungrouped"]).optional(),
  "groupingReason": zod.string().min(1).optional(),
  "trustSeeded": zod.enum(["seeded", "already-trusted", "outside-spawn-root", "not-applicable", "failed"]).optional(),
  "route": zod.enum(["gateway", "own-login"]).optional(),
  "ownCopy": zod.object({
    "folder": zod.string().min(1),
    "branch": zod.string().min(1),
    "mainCheckout": zod.string().min(1),
    "others": zod.array(zod.string().min(1)),
  }).strip().optional(),
  "ownCopyLine": zod.string().min(1).optional(),
  "modelUnchecked": zod.boolean().optional(),
  "occurrenceId": zod.string().min(1),
  "cairnAgentId": zod.string().min(1).optional(),
  "cairnAgentIdStatus": zod.enum(["recorded", "unrecorded", "store-unreadable"]).optional(),
  "cairnAgentIdReason": zod.enum(["session-already-listed", "no-store"]).optional(),
  "permissionMode": zod.enum(["default", "bypass"]).optional(),
  "orchestratorRole": zod.literal("not-set").optional(),
}).strip().superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] === "unrecorded" && (message["cairnAgentIdReason"] === null || message["cairnAgentIdReason"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentIdReason"],
      message: "cairnAgentIdReason must be present when cairnAgentIdStatus equals \"unrecorded\"",
    });
  }
}).superRefine((message, context) => {
  if (message["cairnAgentIdStatus"] !== "unrecorded" && (message["cairnAgentIdReason"] !== null && message["cairnAgentIdReason"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["cairnAgentIdReason"],
      message: "cairnAgentIdReason must be absent or null when cairnAgentIdStatus not-equals \"unrecorded\"",
    });
  }
});
export const agentSpawnDeliveredSchema = zod.object({
  "type": zod.literal("agent.spawn.delivered"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "name": zod.string().min(1),
  "paneId": zod.string().min(1),
}).strip();
export const agentSpawnPendingSchema = zod.object({
  "type": zod.literal("agent.spawn.pending"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "name": zod.string().min(1),
  "paneId": zod.string().min(1),
  "waitedMs": zod.number().int().min(0),
  "orchestratorRole": zod.literal("not-set").optional(),
}).strip();
export const agentSpawnReleaseResultSchema = zod.object({
  "type": zod.literal("agent.spawn.release.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "startAttemptId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
  "outcome": zod.enum(["confirm", "operator-release"]),
  "confirmationToken": zod.string().regex(new RegExp("^[\\s\\S]{1,81}$", "u")).optional(),
  "paneVerified": zod.boolean().optional(),
  "reservation": zod.object({
    "name": zod.string(),
    "kind": zod.string().min(1),
    "phase": zod.enum(["create", "start", "live"]),
    "paneId": zod.string().min(1).optional(),
  }).strip().optional(),
  "message": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  if (message["outcome"] === "confirm" && (message["confirmationToken"] === null || message["confirmationToken"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["confirmationToken"],
      message: "confirmationToken must be present when outcome equals \"confirm\"",
    });
  }
}).superRefine((message, context) => {
  if (message["outcome"] === "confirm" && (message["reservation"] === null || message["reservation"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["reservation"],
      message: "reservation must be present when outcome equals \"confirm\"",
    });
  }
});
export const agentSpawnStuckListedSchema = zod.object({
  "type": zod.literal("agent.spawn.stuck.listed"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "starts": zod.array(zod.object({
    "startAttemptId": zod.string().regex(new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "u")),
    "name": zod.string(),
    "paneId": zod.string().min(1).optional(),
    "createdAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
    "liveAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")).optional(),
    "held": zod.boolean().optional(),
    "reason": zod.string().min(1).optional(),
    "settled": zod.boolean().optional(),
  }).strip()),
}).strip();
const directoryListingValidator = zod.object({
  "type": zod.literal("directory.listing"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "relativePath": zod.string(),
  "directories": zod.array(zod.object({
    "name": zod.string().min(1),
    "relativePath": zod.string(),
  }).strip()),
  "truncated": zod.boolean(),
  "absolutePath": zod.string().min(1).optional(),
  "displayName": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["absolutePath"] !== undefined && message["displayName"] === undefined)) + Number((message["displayName"] !== undefined && message["absolutePath"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["absolutePath"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const directoryListingSchema: zod.ZodType<DirectoryListingMessage> = directoryListingValidator as zod.ZodType<DirectoryListingMessage>;
const directoryResolvedValidator = zod.object({
  "type": zod.literal("directory.resolved"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "relativePath": zod.string().optional(),
  "absolutePath": zod.string().min(1).optional(),
  "reason": zod.enum(["outside_root", "not_found", "not_directory", "invalid"]).optional(),
}).strip().superRefine((message, context) => {
  const variantMatchCount = Number((message["relativePath"] !== undefined && message["absolutePath"] !== undefined && message["reason"] === undefined)) + Number((message["relativePath"] !== undefined && message["absolutePath"] === undefined && message["reason"] === undefined)) + Number((message["reason"] !== undefined && message["relativePath"] === undefined && message["absolutePath"] === undefined));
  if (variantMatchCount !== 1) {
    context.addIssue({
      code: "custom",
      path: ["relativePath"],
      message: "exactly one message address variant must be present",
    });
  }
});
export const directoryResolvedSchema: zod.ZodType<DirectoryResolvedMessage> = directoryResolvedValidator as zod.ZodType<DirectoryResolvedMessage>;
export const corpusDocumentSchema = zod.object({
  "type": zod.literal("corpus.document"),
  "requestId": zod.string().min(1),
  "relativePath": zod.string(),
  "content": zod.string(),
  "source": zod.literal("host-folder"),
  "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
}).strip();
export const corpusListingSchema = zod.object({
  "type": zod.literal("corpus.listing"),
  "requestId": zod.string().min(1),
  "prefix": zod.string(),
  "cursor": zod.string().min(1).optional(),
  "nextCursor": zod.string().min(1).nullable(),
  "documents": zod.array(zod.object({
    "relativePath": zod.string().min(1),
    "title": zod.string().min(1),
    "kind": zod.string().min(1),
    "modifiedAt": zod.string().min(1),
  }).strip()),
  "truncated": zod.boolean(),
  "source": zod.literal("host-folder"),
  "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
}).strip();
export const corpusPrefixListingSchema = zod.object({
  "type": zod.literal("corpus.prefixListing"),
  "requestId": zod.string().min(1),
  "prefix": zod.string(),
  "cursor": zod.string().min(1).optional(),
  "nextCursor": zod.string().min(1).nullable(),
  "directDocumentCount": zod.number().int().min(0),
  "prefixes": zod.array(zod.object({
    "relativePath": zod.string().min(1),
    "documentCount": zod.number().int().min(0),
    "countComplete": zod.boolean(),
  }).strip()),
  "truncated": zod.boolean(),
  "countsComplete": zod.boolean(),
  "source": zod.literal("host-folder"),
  "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
}).strip();
export const corpusStateSchema = zod.object({
  "type": zod.literal("corpus.state"),
  "requestId": zod.string().min(1),
  "source": zod.literal("host-folder"),
  "readAt": zod.string().regex(new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$", "u")),
}).strip();
export const corpusPublicationStateSchema = zod.object({
  "type": zod.literal("corpus.publication.state"),
  "requestId": zod.string().min(1),
  "canonicalNodeId": zod.string().min(1).nullable(),
  "evidence": zod.discriminatedUnion("kind", [zod.object({
    "kind": zod.literal("sample"),
    "sampleId": zod.number().int().min(1),
    "sampleAgeMilliseconds": zod.number().int().min(0),
    "result": zod.discriminatedUnion("kind", [zod.object({
      "kind": zod.literal("none-yet"),
    }).strict(), zod.object({
      "kind": zod.literal("clean"),
      "commitCheck": zod.enum(["equal", "ahead", "behind", "diverged"]),
      "unpublishedCommits": zod.number().int().min(0),
      "remoteOnlyCommits": zod.number().int().min(0),
    }).strict(), zod.object({
      "kind": zod.literal("lag"),
      "lagMilliseconds": zod.number().int().min(0),
      "basis": zod.enum(["commit-time", "file-time"]),
      "clockSkew": zod.boolean(),
      "pendingPaths": zod.number().int().min(0),
      "uncommittedPaths": zod.number().int().min(0),
      "committedPaths": zod.number().int().min(0).nullable(),
      "unpublishedCommits": zod.number().int().min(0).nullable(),
      "remoteOnlyCommits": zod.number().int().min(0).nullable(),
      "commitCheck": zod.enum(["equal", "ahead", "behind", "diverged", "remote-unreachable", "remote-timeout", "remote-main-missing", "remote-tip-not-local", "history-failed"]),
    }).strict(), zod.object({
      "kind": zod.literal("failed"),
      "reason": zod.enum(["corpus-config-missing", "corpus-config-invalid", "not-canonical-host", "authoring-root-missing", "authoring-root-not-git", "head-unborn", "unexpected-branch", "checkout-remote-mismatch", "status-failed", "status-timeout", "stat-failed", "collection-timeout", "remote-unreachable", "remote-timeout", "remote-main-missing", "remote-tip-not-local", "history-failed"]),
    }).strict()]),
  }).strict(), zod.object({
    "kind": zod.literal("no-sample"),
    "reason": zod.string().min(1),
  }).strict()]),
}).strip();
export const corpusApprovalResultSchema = zod.object({
  "type": zod.literal("corpus.approval.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "controlEpoch": zod.string().min(1),
  "result": zod.discriminatedUnion("outcome", [zod.object({
    "outcome": zod.literal("state"),
    "rootId": zod.string().min(1),
    "approvalRequired": zod.boolean(),
    "unproved": zod.string().optional(),
  }).strict(), zod.object({
    "outcome": zod.literal("invalid-policy"),
  }).strict(), zod.object({
    "outcome": zod.literal("operator-session-required"),
  }).strict(), zod.object({
    "outcome": zod.literal("unsupported"),
  }).strict(), zod.object({
    "outcome": zod.literal("wrong-root"),
  }).strict(), zod.object({
    "outcome": zod.literal("refused"),
    "reason": zod.string().optional(),
  }).strict(), zod.object({
    "outcome": zod.literal("audit-failed"),
  }).strict(), zod.object({
    "outcome": zod.literal("unknown"),
  }).strict()]),
}).strip();
export const corpusInboxListingSchema = zod.object({
  "type": zod.literal("corpus.inbox.listing"),
  "requestId": zod.string().min(1),
  "entries": zod.array(zod.object({
    "stagedRelativePath": zod.string().min(1),
    "promotesTo": zod.string().min(1),
    "title": zod.string().min(1),
    "op": zod.enum(["create", "update", "create-topic"]),
    "source": zod.string().min(1).nullable(),
    "stagedAt": zod.string().min(1).nullable(),
    "updatesPath": zod.string().min(1).nullable(),
    "baseSha256": zod.string().min(1).nullable(),
    "proposedTopics": zod.array(zod.string().min(1)),
    "proposedStatus": zod.enum(["Idea", "Scoping", "Investigating", "Final Review", "Reference", "Review", "Postmortem", "Guide"]).nullable(),
    "clearProposedStatus": zod.boolean(),
    "modifiedAt": zod.string().min(1),
    "bytes": zod.number().int().min(0),
    "contentSha256": zod.string().min(1),
    "diff": zod.array(zod.object({
      "type": zod.enum(["add", "del", "ctx"]),
      "text": zod.string(),
    }).strip()).nullable(),
    "stagedBody": zod.string().nullable(),
    "stagedBodyTruncated": zod.boolean(),
  }).strip()),
}).strip();
export const corpusPromotedSchema = zod.object({
  "type": zod.literal("corpus.promoted"),
  "requestId": zod.string().min(1),
  "stagedRelativePath": zod.string().min(1),
  "promotesTo": zod.string().min(1),
  "stagedCleanupFailed": zod.boolean(),
  "lockReleaseFailed": zod.boolean(),
  "proposals": zod.object({
    "topicsApplied": zod.array(zod.string().min(1)),
    "topicsSkipped": zod.array(zod.string().min(1)),
    "topicsFailed": zod.array(zod.string().min(1)),
    "statusApplied": zod.enum(["Idea", "Scoping", "Investigating", "Final Review", "Reference", "Review", "Postmortem", "Guide"]).nullable(),
    "statusCleared": zod.boolean(),
  }).strip().optional(),
}).strip();
export const corpusDiscardedSchema = zod.object({
  "type": zod.literal("corpus.discarded"),
  "requestId": zod.string().min(1),
  "stagedRelativePath": zod.string().min(1),
}).strip();
export const agentKillAckSchema = zod.object({
  "type": zod.literal("agent.kill.ack"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "daemonResult": zod.enum(["accepted", "unknown"]),
  "reportDueMs": zod.number().int().min(0).optional(),
}).strip();
export const agentKillStalledSchema = zod.object({
  "type": zod.literal("agent.kill.stalled"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "waitedMs": zod.number().int().min(0),
  "evidence": zod.enum(["departure-timeout", "post-reset-occupant"]),
}).strip();
export const agentKillReportSchema = zod.object({
  "type": zod.literal("agent.kill.report"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "sessionId": zod.string().min(1),
  "paneId": zod.string().min(1),
  "revision": zod.number().int().min(1).max(2),
  "departure": zod.enum(["pane-closed-seen", "pane-exited-seen", "snapshot-absent", "not-confirmed"]),
  "departureReason": zod.enum(["stalled", "post-reset-occupant", "feed-unavailable", "deadline"]).optional(),
  "verdict": zod.enum(["not-observed", "survivors", "not-fully-observed", "none-running"]),
  "fullyRemoved": zod.boolean(),
  "agentProcess": zod.enum(["gone", "running", "unobserved"]),
  "agentIdentified": zod.boolean(),
  "agentProvider": zod.enum(["antigravity"]).optional(),
  "coverage": zod.enum(["complete", "partial"]),
  "captureReason": zod.string().min(1).optional(),
  "rereadReason": zod.string().min(1).optional(),
  "unobservedCount": zod.number().int().min(0),
  "survivors": zod.array(zod.object({
    "pid": zod.number().int().min(0),
    "basename": zod.string().min(1),
    "label": zod.enum(["agent", "launcher", "started-by-agent", "other-process-in-pane", "relationship-unknown"]),
  }).strip()),
  "zombies": zod.array(zod.object({
    "pid": zod.number().int().min(0),
    "basename": zod.string().min(1),
    "label": zod.enum(["agent", "launcher", "started-by-agent", "other-process-in-pane", "relationship-unknown"]),
  }).strip()),
  "sampledAt": zod.string().min(1).optional(),
  "rereadAt": zod.string().min(1).optional(),
}).strip().superRefine((message, context) => {
  if (message["departure"] === "not-confirmed" && (message["departureReason"] === null || message["departureReason"] === undefined)) {
    context.addIssue({
      code: "custom",
      path: ["departureReason"],
      message: "departureReason must be present when departure equals \"not-confirmed\"",
    });
  }
}).superRefine((message, context) => {
  if (message["departure"] !== "not-confirmed" && (message["departureReason"] !== null && message["departureReason"] !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["departureReason"],
      message: "departureReason must be absent or null when departure not-equals \"not-confirmed\"",
    });
  }
});
export const agentForgetResultSchema = zod.object({
  "type": zod.literal("agent.forget.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "kind": zod.enum(["pane_closed", "record_dropped", "unknown_agent", "no_leg", "live_agent", "record_kept"]),
}).strip();
export const agentParentSetResultSchema = zod.object({
  "type": zod.literal("agent.parent.set.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "feedDueMs": zod.number().int().min(1),
  "outcome": zod.enum(["updated", "parent-not-found", "not-orchestrator", "self-parent", "cycle", "agent-starting", "unsupported", "write-failed", "stale-fence", "stale-leg", "stale-daemon-generation", "budget-expired", "budget-too-large", "cancelled"]),
}).strip();
export const agentPaneSizeSetResultSchema = zod.object({
  "type": zod.literal("agent.pane-size.set.result"),
  "requestId": zod.string().min(1),
  "outcome": zod.enum(["done", "unavailable"]),
}).strip();
export const agentTicketSetResultSchema = zod.object({
  "type": zod.literal("agent.ticket.set.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "outcome": zod.enum(["updated", "not-lane", "unbound", "unsupported"]),
}).strip();
export const agentRenameResultSchema = zod.object({
  "type": zod.literal("agent.rename.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "outcome": zod.enum(["renamed", "invalid-name", "name-taken", "agent-starting", "unsupported"]),
  "name": zod.string(),
  "feedDueMs": zod.number().int().min(1),
}).strip();
export const agentRestartResultSchema = zod.object({
  "type": zod.literal("agent.restart.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "permissionMode": zod.enum(["default", "bypass"]),
  "outcome": zod.enum(["switching", "unsent-text", "same-mode", "no-conversation", "conversation-unreadable", "conversation-saved-twice", "bypass-not-allowed", "unsupported", "no-name", "not-read-yet", "profile-pinned", "home-folder", "in-progress", "wrap-up-timeout"]),
  "sessionId": zod.string().min(1).optional(),
  "switchId": zod.string().min(1).optional(),
}).strip();
export const agentModelRestartResultSchema = zod.object({
  "type": zod.literal("agent.model.restart.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "model": zod.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$", "u")),
  "effort": zod.enum(["low", "medium", "high", "xhigh", "max", "ultra", "minimal"]).nullable(),
  "outcome": zod.enum(["switching", "working", "draft", "background-task", "queued", "question", "in-progress", "same-pair", "model-not-served", "models-unread", "model-not-passed", "mode-unread", "screen-unread", "bypass-not-allowed", "no-conversation", "conversation-unreadable", "conversation-saved-twice", "no-name", "unsupported"]),
  "sessionId": zod.string().min(1).optional(),
  "switchId": zod.string().min(1).optional(),
}).strip();
export const agentSpeedRestartResultSchema = zod.object({
  "type": zod.literal("agent.speed.restart.result"),
  "requestId": zod.string().min(1),
  "nodeId": zod.string().min(1),
  "agentId": zod.string().min(1),
  "occurrenceId": zod.string().min(1),
  "codexSpeed": zod.enum(["default", "priority"]),
  "outcome": zod.enum(["switching", "unsent-text", "same-mode", "no-conversation", "conversation-unreadable", "conversation-saved-twice", "bypass-not-allowed", "unsupported", "no-name", "not-read-yet", "profile-pinned", "home-folder", "in-progress", "wrap-up-timeout"]),
  "sessionId": zod.string().min(1).optional(),
  "switchId": zod.string().min(1).optional(),
}).strip();

export const wireMessageSchemas = {
  "local-sign-ins-changed": localSignInsChangedSchema,
  "fleet.health.get": fleetHealthGetSchema,
  "fleet.health.snapshot": fleetHealthSnapshotSchema,
  "terminal.open": terminalOpenSchema,
  "terminal.keys": terminalKeysSchema,
  "terminal.keys.accepted": terminalKeysAcceptedSchema,
  "terminal.close": terminalCloseSchema,
  "terminal.list.subscribe": terminalListSubscribeSchema,
  "terminal.opened": terminalOpenedSchema,
  "terminal.closed": terminalClosedSchema,
  "terminal.list": terminalListSchema,
  "terminal.recent.read": terminalRecentReadSchema,
  "terminal.recent": terminalRecentSchema,
  "fleet.rail-groups.request": fleetRailGroupsRequestSchema,
  "fleet.rail-groups.snapshot": fleetRailGroupsSnapshotSchema,
  "agent.roles.request": agentRolesRequestSchema,
  "agent.roles.snapshot": agentRolesSnapshotSchema,
  "director.role.request": directorRoleRequestSchema,
  "director.role.result": directorRoleResultSchema,
  "director.pane-size.request": directorPaneSizeRequestSchema,
  "director.pane-size.result": directorPaneSizeResultSchema,
  "director.crew.request": directorCrewRequestSchema,
  "director.crew.result": directorCrewResultSchema,
  "repository.rename.request": repositoryRenameRequestSchema,
  "repository.rename.result": repositoryRenameResultSchema,
  "director.inbox.request": directorInboxRequestSchema,
  "director.inbox.result": directorInboxResultSchema,
  "fleet-agents-request": fleetAgentsRequestSchema,
  "fleet-agents-result": fleetAgentsResultSchema,
  "agent.inbox.request": agentInboxRequestSchema,
  "agent.inbox.result": agentInboxResultSchema,
  "agent.previous-conversation.request": agentPreviousConversationRequestSchema,
  "agent.previous-conversation.result": agentPreviousConversationResultSchema,
  "workflow-change.request": workflowChangeRequestSchema,
  "workflow-change.result": workflowChangeResultSchema,
  "design-decision.request": designDecisionRequestSchema,
  "receipt-check.request": receiptCheckRequestSchema,
  "receipt-check.result": receiptCheckResultSchema,
  "design-decision.result": designDecisionResultSchema,
  "pull-request-agent.request": pullRequestAgentRequestSchema,
  "pull-request-agent.find": pullRequestAgentFindSchema,
  "pull-request-agent.result": pullRequestAgentResultSchema,
  "operator.ruling.request": operatorRulingRequestSchema,
  "operator.ruling.result": operatorRulingResultSchema,
  "operator.ask.request": operatorAskRequestSchema,
  "operator.ask.run": operatorAskRunSchema,
  "operator.ask.output": operatorAskOutputSchema,
  "machine.update.run": machineUpdateRunSchema,
  "machine.update.check": machineUpdateCheckSchema,
  "machine.update.output": machineUpdateOutputSchema,
  "machine.update.subscribe": machineUpdateSubscribeSchema,
  "machine.update.result": machineUpdateResultSchema,
  "machine.update.list": machineUpdateListSchema,
  "operator.ask.result": operatorAskResultSchema,
  "usage.get": usageGetSchema,
  "usage.snapshot": usageSnapshotSchema,
  "tracked-work.page.get": trackedWorkPageGetSchema,
  "tracked-work.page.snapshot": trackedWorkPageSnapshotSchema,
  "tracked-work.summary.get": trackedWorkSummaryGetSchema,
  "tracked-work.summary.snapshot": trackedWorkSummarySnapshotSchema,
  "tracked-work.slice.get": trackedWorkSliceGetSchema,
  "tracked-work.slice.snapshot": trackedWorkSliceSnapshotSchema,
  "tracked-work.may-start.get": trackedWorkMayStartGetSchema,
  "tracked-work.may-start.result": trackedWorkMayStartResultSchema,
  "tracked-work.pull-request.merge-check": trackedWorkPullRequestMergeCheckSchema,
  "tracked-work.pull-request.merge-check.result": trackedWorkPullRequestMergeCheckResultSchema,
  "tracked-work.pull-request.get": trackedWorkPullRequestGetSchema,
  "tracked-work.pull-request.result": trackedWorkPullRequestResultSchema,
  "tracked-work.register": trackedWorkRegisterSchema,
  "tracked-work.registered": trackedWorkRegisteredSchema,
  "tracked-work.remove": trackedWorkRemoveSchema,
  "tracked-work.removed": trackedWorkRemovedSchema,
  "tracked-work.orchestrator.set": trackedWorkOrchestratorSetSchema,
  "tracked-work.orchestrator.saved": trackedWorkOrchestratorSavedSchema,
  "tracked-work.workflow.set": trackedWorkWorkflowSetSchema,
  "tracked-work.workflow.saved": trackedWorkWorkflowSavedSchema,
  "tracked-work.lifted-stops.get": trackedWorkLiftedStopsGetSchema,
  "tracked-work.lifted-stops.result": trackedWorkLiftedStopsResultSchema,
  "director.startup-asks.request": directorStartupAsksRequestSchema,
  "director.startup-asks.result": directorStartupAsksResultSchema,
  "lane-model-settings.request": laneModelSettingsRequestSchema,
  "lane-model-settings.result": laneModelSettingsResultSchema,
  "review-model-settings.request": reviewModelSettingsRequestSchema,
  "review-model-settings.result": reviewModelSettingsResultSchema,
  "director.gateway.request": directorGatewayRequestSchema,
  "director.gateway.result": directorGatewayResultSchema,
  "gateway.pause.request": gatewayPauseRequestSchema,
  "gateway.pause.result": gatewayPauseResultSchema,
  "gateway.move.agents.request": gatewayMoveAgentsRequestSchema,
  "gateway.move.agents.result": gatewayMoveAgentsResultSchema,
  "tracked-work.director.request": trackedWorkDirectorRequestSchema,
  "tracked-work.director.result": trackedWorkDirectorResultSchema,
  "tracked-work.board-setting.request": trackedWorkBoardSettingRequestSchema,
  "tracked-work.board-setting.result": trackedWorkBoardSettingResultSchema,
  "tracked-work.workflow-setting.request": trackedWorkWorkflowSettingRequestSchema,
  "tracked-work.workflow-setting.result": trackedWorkWorkflowSettingResultSchema,
  "glossary.define": glossaryDefineSchema,
  "glossary.definition": glossaryDefinitionSchema,
  "fleet.join.answer": fleetJoinAnswerSchema,
  "fleet.join.result": fleetJoinResultSchema,
  "update.notice": updateNoticeSchema,
  "fleet.join.requests": fleetJoinRequestsSchema,
  "hello": helloSchema,
  "transport.drop": transportDropSchema,
  "agent.feed.subscribe": agentFeedSubscribeSchema,
  "agent.feed.unsubscribe": agentFeedUnsubscribeSchema,
  "pane.attach": paneAttachSchema,
  "pane.resize": paneResizeSchema,
  "pane.detach": paneDetachSchema,
  "pane.recent.read": paneRecentReadSchema,
  "agent.command.request": agentCommandRequestSchema,
  "agent.message.request": agentMessageRequestSchema,
  "agent.compact.request": agentCompactRequestSchema,
  "lane.copies.request": laneCopiesRequestSchema,
  "agent.restarts.request": agentRestartsRequestSchema,
  "agent.sessions.list": agentSessionsListSchema,
  "transcript.read": transcriptReadSchema,
  "transcript.item.read": transcriptItemReadSchema,
  "lease.claim": leaseClaimSchema,
  "lease.renew": leaseRenewSchema,
  "lease.release": leaseReleaseSchema,
  "session.input": sessionInputSchema,
  "session.keys": sessionKeysSchema,
  "occurrence.keys": occurrenceKeysSchema,
  "session.prompt": sessionPromptSchema,
  "report.status.get": reportStatusGetSchema,
  "agent.spawn": agentSpawnSchema,
  "agent.spawn.managed": agentSpawnManagedSchema,
  "agent.spawn.release": agentSpawnReleaseSchema,
  "agent.spawn.stuck.list": agentSpawnStuckListSchema,
  "agent.spawn.placement": agentSpawnPlacementSchema,
  "directory.list": directoryListSchema,
  "directory.resolve": directoryResolveSchema,
  "corpus.read": corpusReadSchema,
  "corpus.cancel": corpusCancelSchema,
  "corpus.list": corpusListSchema,
  "corpus.prefixes": corpusPrefixesSchema,
  "corpus.status": corpusStatusSchema,
  "corpus.publication": corpusPublicationSchema,
  "corpus.inbox": corpusInboxSchema,
  "corpus.approval": corpusApprovalSchema,
  "profile.read": profileReadSchema,
  "profile.propose": profileProposeSchema,
  "profile.result": profileResultSchema,
  "corpus.promote": corpusPromoteSchema,
  "corpus.discard": corpusDiscardSchema,
  "agent.kill": agentKillSchema,
  "agent.parent.set": agentParentSetSchema,
  "agent.ticket.set": agentTicketSetSchema,
  "agent.pane-size.set": agentPaneSizeSetSchema,
  "fleet.machine.name.saved": fleetMachineNameSavedSchema,
  "fleet.machine.name.set": fleetMachineNameSetSchema,
  "agent.rename": agentRenameSchema,
  "agent.restart": agentRestartSchema,
  "agent.model.restart": agentModelRestartSchema,
  "agent.speed.restart": agentSpeedRestartSchema,
  "agent.forget": agentForgetSchema,
  "agent.question.answer": agentQuestionAnswerSchema,
  "error": errorSchema,
  "transport.drop.ack": transportDropAckSchema,
  "hello.ack": helloAckSchema,
  "agent.feed.status": agentFeedStatusSchema,
  "agent.state": agentStateSchema,
  "agent.gone": agentGoneSchema,
  "pane.attached": paneAttachedSchema,
  "pane.snapshot": paneSnapshotSchema,
  "pane.output": paneOutputSchema,
  "pane.resync-required": paneResyncRequiredSchema,
  "pane.resized": paneResizedSchema,
  "pane.detached": paneDetachedSchema,
  "pane.recent": paneRecentSchema,
  "agent.command.result": agentCommandResultSchema,
  "agent.message.result": agentMessageResultSchema,
  "agent.compact.result": agentCompactResultSchema,
  "lane.copies.result": laneCopiesResultSchema,
  "agent.restarts.result": agentRestartsResultSchema,
  "agent.sessions.listed": agentSessionsListedSchema,
  "transcript.page": transcriptPageSchema,
  "transcript.item.chunk": transcriptItemChunkSchema,
  "lease.granted": leaseGrantedSchema,
  "lease.rejected": leaseRejectedSchema,
  "lease.released": leaseReleasedSchema,
  "lease.transferred": leaseTransferredSchema,
  "input.accepted": inputAcceptedSchema,
  "keys.accepted": keysAcceptedSchema,
  "prompt.accepted": promptAcceptedSchema,
  "prompt.delivered": promptDeliveredSchema,
  "report.status": reportStatusSchema,
  "prompt.pending": promptPendingSchema,
  "question.answer.accepted": questionAnswerAcceptedSchema,
  "agent.spawned": agentSpawnedSchema,
  "agent.spawn.delivered": agentSpawnDeliveredSchema,
  "agent.spawn.pending": agentSpawnPendingSchema,
  "agent.spawn.release.result": agentSpawnReleaseResultSchema,
  "agent.spawn.stuck.listed": agentSpawnStuckListedSchema,
  "directory.listing": directoryListingSchema,
  "directory.resolved": directoryResolvedSchema,
  "corpus.document": corpusDocumentSchema,
  "corpus.listing": corpusListingSchema,
  "corpus.prefixListing": corpusPrefixListingSchema,
  "corpus.state": corpusStateSchema,
  "corpus.publication.state": corpusPublicationStateSchema,
  "corpus.approval.result": corpusApprovalResultSchema,
  "corpus.inbox.listing": corpusInboxListingSchema,
  "corpus.promoted": corpusPromotedSchema,
  "corpus.discarded": corpusDiscardedSchema,
  "agent.kill.ack": agentKillAckSchema,
  "agent.kill.stalled": agentKillStalledSchema,
  "agent.kill.report": agentKillReportSchema,
  "agent.forget.result": agentForgetResultSchema,
  "agent.parent.set.result": agentParentSetResultSchema,
  "agent.pane-size.set.result": agentPaneSizeSetResultSchema,
  "agent.ticket.set.result": agentTicketSetResultSchema,
  "agent.rename.result": agentRenameResultSchema,
  "agent.restart.result": agentRestartResultSchema,
  "agent.model.restart.result": agentModelRestartResultSchema,
  "agent.speed.restart.result": agentSpeedRestartResultSchema,
} as const;

export const clientMessageSchema: zod.ZodType<ClientMessage> = zod.discriminatedUnion("type", [
  fleetHealthGetSchema,
  terminalOpenSchema,
  terminalKeysSchema,
  terminalCloseSchema,
  terminalListSubscribeSchema,
  terminalRecentReadSchema,
  fleetRailGroupsRequestSchema,
  agentRolesRequestSchema,
  directorRoleRequestSchema,
  directorPaneSizeRequestSchema,
  directorCrewRequestSchema,
  repositoryRenameRequestSchema,
  directorInboxRequestSchema,
  fleetAgentsRequestSchema,
  agentInboxRequestSchema,
  agentPreviousConversationRequestSchema,
  workflowChangeRequestSchema,
  designDecisionRequestSchema,
  receiptCheckRequestSchema,
  pullRequestAgentRequestSchema,
  pullRequestAgentFindSchema,
  operatorRulingRequestSchema,
  operatorAskRequestSchema,
  operatorAskRunSchema,
  operatorAskOutputSchema,
  machineUpdateRunSchema,
  machineUpdateCheckSchema,
  machineUpdateOutputSchema,
  machineUpdateSubscribeSchema,
  usageGetSchema,
  trackedWorkPageGetSchema,
  trackedWorkSummaryGetSchema,
  trackedWorkSliceGetSchema,
  trackedWorkMayStartGetSchema,
  trackedWorkPullRequestMergeCheckSchema,
  trackedWorkPullRequestGetSchema,
  trackedWorkRegisterSchema,
  trackedWorkRemoveSchema,
  trackedWorkOrchestratorSetSchema,
  trackedWorkWorkflowSetSchema,
  trackedWorkLiftedStopsGetSchema,
  directorStartupAsksRequestSchema,
  laneModelSettingsRequestSchema,
  reviewModelSettingsRequestSchema,
  directorGatewayRequestSchema,
  gatewayPauseRequestSchema,
  gatewayMoveAgentsRequestSchema,
  trackedWorkDirectorRequestSchema,
  trackedWorkBoardSettingRequestSchema,
  trackedWorkWorkflowSettingRequestSchema,
  glossaryDefineSchema,
  fleetJoinAnswerSchema,
  helloSchema,
  transportDropSchema,
  agentFeedSubscribeSchema,
  agentFeedUnsubscribeSchema,
  paneAttachValidator,
  paneResizeValidator,
  paneDetachValidator,
  paneRecentReadSchema,
  agentCommandRequestSchema,
  agentMessageRequestSchema,
  agentCompactRequestSchema,
  laneCopiesRequestSchema,
  agentRestartsRequestSchema,
  agentSessionsListSchema,
  transcriptReadSchema,
  transcriptItemReadSchema,
  leaseClaimValidator,
  leaseRenewValidator,
  leaseReleaseValidator,
  sessionInputSchema,
  sessionKeysSchema,
  occurrenceKeysSchema,
  sessionPromptSchema,
  reportStatusGetSchema,
  agentSpawnSchema,
  agentSpawnManagedSchema,
  agentSpawnReleaseSchema,
  agentSpawnStuckListSchema,
  directoryListSchema,
  directoryResolveSchema,
  corpusReadSchema,
  corpusCancelSchema,
  corpusListSchema,
  corpusPrefixesSchema,
  corpusStatusSchema,
  corpusPublicationSchema,
  corpusInboxSchema,
  corpusApprovalSchema,
  profileReadSchema,
  profileProposeSchema,
  corpusPromoteSchema,
  corpusDiscardSchema,
  agentKillSchema,
  agentParentSetSchema,
  agentTicketSetSchema,
  agentPaneSizeSetSchema,
  fleetMachineNameSetSchema,
  agentRenameSchema,
  agentRestartSchema,
  agentModelRestartSchema,
  agentSpeedRestartSchema,
  agentForgetSchema,
  agentQuestionAnswerSchema,
]) as zod.ZodType<ClientMessage>;
export const serverMessageSchema: zod.ZodType<ServerMessage> = zod.discriminatedUnion("type", [
  localSignInsChangedSchema,
  fleetHealthSnapshotSchema,
  terminalKeysAcceptedSchema,
  terminalOpenedSchema,
  terminalClosedSchema,
  terminalListSchema,
  terminalRecentSchema,
  fleetRailGroupsSnapshotSchema,
  agentRolesSnapshotSchema,
  directorRoleResultSchema,
  directorPaneSizeResultSchema,
  directorCrewResultSchema,
  repositoryRenameResultSchema,
  directorInboxResultSchema,
  fleetAgentsResultSchema,
  agentInboxResultSchema,
  agentPreviousConversationResultSchema,
  workflowChangeResultSchema,
  receiptCheckResultSchema,
  designDecisionResultSchema,
  pullRequestAgentResultSchema,
  operatorRulingResultSchema,
  machineUpdateResultSchema,
  machineUpdateListSchema,
  operatorAskResultSchema,
  usageSnapshotSchema,
  trackedWorkPageSnapshotSchema,
  trackedWorkSummarySnapshotSchema,
  trackedWorkSliceSnapshotSchema,
  trackedWorkMayStartResultSchema,
  trackedWorkPullRequestMergeCheckResultSchema,
  trackedWorkPullRequestResultSchema,
  trackedWorkRegisteredSchema,
  trackedWorkRemovedSchema,
  trackedWorkOrchestratorSavedSchema,
  trackedWorkWorkflowSavedSchema,
  trackedWorkLiftedStopsResultSchema,
  directorStartupAsksResultSchema,
  laneModelSettingsResultSchema,
  reviewModelSettingsResultSchema,
  directorGatewayResultSchema,
  gatewayPauseResultSchema,
  gatewayMoveAgentsResultSchema,
  trackedWorkDirectorResultSchema,
  trackedWorkBoardSettingResultSchema,
  trackedWorkWorkflowSettingResultSchema,
  glossaryDefinitionSchema,
  fleetJoinResultSchema,
  updateNoticeSchema,
  fleetJoinRequestsSchema,
  agentSpawnPlacementSchema,
  profileResultSchema,
  fleetMachineNameSavedSchema,
  errorSchema,
  transportDropAckSchema,
  helloAckSchema,
  agentFeedStatusSchema,
  agentStateSchema,
  agentGoneSchema,
  paneAttachedValidator,
  paneSnapshotValidator,
  paneOutputValidator,
  paneResyncRequiredValidator,
  paneResizedValidator,
  paneDetachedValidator,
  paneRecentSchema,
  agentCommandResultSchema,
  agentMessageResultSchema,
  agentCompactResultSchema,
  laneCopiesResultSchema,
  agentRestartsResultSchema,
  agentSessionsListedSchema,
  transcriptPageSchema,
  transcriptItemChunkSchema,
  leaseGrantedValidator,
  leaseRejectedValidator,
  leaseReleasedValidator,
  leaseTransferredValidator,
  inputAcceptedSchema,
  keysAcceptedValidator,
  promptAcceptedValidator,
  promptDeliveredSchema,
  reportStatusSchema,
  promptPendingValidator,
  questionAnswerAcceptedSchema,
  agentSpawnedSchema,
  agentSpawnDeliveredSchema,
  agentSpawnPendingSchema,
  agentSpawnReleaseResultSchema,
  agentSpawnStuckListedSchema,
  directoryListingValidator,
  directoryResolvedValidator,
  corpusDocumentSchema,
  corpusListingSchema,
  corpusPrefixListingSchema,
  corpusStateSchema,
  corpusPublicationStateSchema,
  corpusApprovalResultSchema,
  corpusInboxListingSchema,
  corpusPromotedSchema,
  corpusDiscardedSchema,
  agentKillAckSchema,
  agentKillStalledSchema,
  agentKillReportSchema,
  agentForgetResultSchema,
  agentParentSetResultSchema,
  agentPaneSizeSetResultSchema,
  agentTicketSetResultSchema,
  agentRenameResultSchema,
  agentRestartResultSchema,
  agentModelRestartResultSchema,
  agentSpeedRestartResultSchema,
]) as zod.ZodType<ServerMessage>;
export const wireMessageSchema: zod.ZodType<WireMessage> = zod.discriminatedUnion("type", [
  fleetHealthGetSchema,
  terminalOpenSchema,
  terminalKeysSchema,
  terminalCloseSchema,
  terminalListSubscribeSchema,
  terminalRecentReadSchema,
  fleetRailGroupsRequestSchema,
  agentRolesRequestSchema,
  directorRoleRequestSchema,
  directorPaneSizeRequestSchema,
  directorCrewRequestSchema,
  repositoryRenameRequestSchema,
  directorInboxRequestSchema,
  fleetAgentsRequestSchema,
  agentInboxRequestSchema,
  agentPreviousConversationRequestSchema,
  workflowChangeRequestSchema,
  designDecisionRequestSchema,
  receiptCheckRequestSchema,
  pullRequestAgentRequestSchema,
  pullRequestAgentFindSchema,
  operatorRulingRequestSchema,
  operatorAskRequestSchema,
  operatorAskRunSchema,
  operatorAskOutputSchema,
  machineUpdateRunSchema,
  machineUpdateCheckSchema,
  machineUpdateOutputSchema,
  machineUpdateSubscribeSchema,
  usageGetSchema,
  trackedWorkPageGetSchema,
  trackedWorkSummaryGetSchema,
  trackedWorkSliceGetSchema,
  trackedWorkMayStartGetSchema,
  trackedWorkPullRequestMergeCheckSchema,
  trackedWorkPullRequestGetSchema,
  trackedWorkRegisterSchema,
  trackedWorkRemoveSchema,
  trackedWorkOrchestratorSetSchema,
  trackedWorkWorkflowSetSchema,
  trackedWorkLiftedStopsGetSchema,
  directorStartupAsksRequestSchema,
  laneModelSettingsRequestSchema,
  reviewModelSettingsRequestSchema,
  directorGatewayRequestSchema,
  gatewayPauseRequestSchema,
  gatewayMoveAgentsRequestSchema,
  trackedWorkDirectorRequestSchema,
  trackedWorkBoardSettingRequestSchema,
  trackedWorkWorkflowSettingRequestSchema,
  glossaryDefineSchema,
  fleetJoinAnswerSchema,
  helloSchema,
  transportDropSchema,
  agentFeedSubscribeSchema,
  agentFeedUnsubscribeSchema,
  paneAttachValidator,
  paneResizeValidator,
  paneDetachValidator,
  paneRecentReadSchema,
  agentCommandRequestSchema,
  agentMessageRequestSchema,
  agentCompactRequestSchema,
  laneCopiesRequestSchema,
  agentRestartsRequestSchema,
  agentSessionsListSchema,
  transcriptReadSchema,
  transcriptItemReadSchema,
  leaseClaimValidator,
  leaseRenewValidator,
  leaseReleaseValidator,
  sessionInputSchema,
  sessionKeysSchema,
  occurrenceKeysSchema,
  sessionPromptSchema,
  reportStatusGetSchema,
  agentSpawnSchema,
  agentSpawnManagedSchema,
  agentSpawnReleaseSchema,
  agentSpawnStuckListSchema,
  directoryListSchema,
  directoryResolveSchema,
  corpusReadSchema,
  corpusCancelSchema,
  corpusListSchema,
  corpusPrefixesSchema,
  corpusStatusSchema,
  corpusPublicationSchema,
  corpusInboxSchema,
  corpusApprovalSchema,
  profileReadSchema,
  profileProposeSchema,
  corpusPromoteSchema,
  corpusDiscardSchema,
  agentKillSchema,
  agentParentSetSchema,
  agentTicketSetSchema,
  agentPaneSizeSetSchema,
  fleetMachineNameSetSchema,
  agentRenameSchema,
  agentRestartSchema,
  agentModelRestartSchema,
  agentSpeedRestartSchema,
  agentForgetSchema,
  agentQuestionAnswerSchema,
  localSignInsChangedSchema,
  fleetHealthSnapshotSchema,
  terminalKeysAcceptedSchema,
  terminalOpenedSchema,
  terminalClosedSchema,
  terminalListSchema,
  terminalRecentSchema,
  fleetRailGroupsSnapshotSchema,
  agentRolesSnapshotSchema,
  directorRoleResultSchema,
  directorPaneSizeResultSchema,
  directorCrewResultSchema,
  repositoryRenameResultSchema,
  directorInboxResultSchema,
  fleetAgentsResultSchema,
  agentInboxResultSchema,
  agentPreviousConversationResultSchema,
  workflowChangeResultSchema,
  receiptCheckResultSchema,
  designDecisionResultSchema,
  pullRequestAgentResultSchema,
  operatorRulingResultSchema,
  machineUpdateResultSchema,
  machineUpdateListSchema,
  operatorAskResultSchema,
  usageSnapshotSchema,
  trackedWorkPageSnapshotSchema,
  trackedWorkSummarySnapshotSchema,
  trackedWorkSliceSnapshotSchema,
  trackedWorkMayStartResultSchema,
  trackedWorkPullRequestMergeCheckResultSchema,
  trackedWorkPullRequestResultSchema,
  trackedWorkRegisteredSchema,
  trackedWorkRemovedSchema,
  trackedWorkOrchestratorSavedSchema,
  trackedWorkWorkflowSavedSchema,
  trackedWorkLiftedStopsResultSchema,
  directorStartupAsksResultSchema,
  laneModelSettingsResultSchema,
  reviewModelSettingsResultSchema,
  directorGatewayResultSchema,
  gatewayPauseResultSchema,
  gatewayMoveAgentsResultSchema,
  trackedWorkDirectorResultSchema,
  trackedWorkBoardSettingResultSchema,
  trackedWorkWorkflowSettingResultSchema,
  glossaryDefinitionSchema,
  fleetJoinResultSchema,
  updateNoticeSchema,
  fleetJoinRequestsSchema,
  agentSpawnPlacementSchema,
  profileResultSchema,
  fleetMachineNameSavedSchema,
  errorSchema,
  transportDropAckSchema,
  helloAckSchema,
  agentFeedStatusSchema,
  agentStateSchema,
  agentGoneSchema,
  paneAttachedValidator,
  paneSnapshotValidator,
  paneOutputValidator,
  paneResyncRequiredValidator,
  paneResizedValidator,
  paneDetachedValidator,
  paneRecentSchema,
  agentCommandResultSchema,
  agentMessageResultSchema,
  agentCompactResultSchema,
  laneCopiesResultSchema,
  agentRestartsResultSchema,
  agentSessionsListedSchema,
  transcriptPageSchema,
  transcriptItemChunkSchema,
  leaseGrantedValidator,
  leaseRejectedValidator,
  leaseReleasedValidator,
  leaseTransferredValidator,
  inputAcceptedSchema,
  keysAcceptedValidator,
  promptAcceptedValidator,
  promptDeliveredSchema,
  reportStatusSchema,
  promptPendingValidator,
  questionAnswerAcceptedSchema,
  agentSpawnedSchema,
  agentSpawnDeliveredSchema,
  agentSpawnPendingSchema,
  agentSpawnReleaseResultSchema,
  agentSpawnStuckListedSchema,
  directoryListingValidator,
  directoryResolvedValidator,
  corpusDocumentSchema,
  corpusListingSchema,
  corpusPrefixListingSchema,
  corpusStateSchema,
  corpusPublicationStateSchema,
  corpusApprovalResultSchema,
  corpusInboxListingSchema,
  corpusPromotedSchema,
  corpusDiscardedSchema,
  agentKillAckSchema,
  agentKillStalledSchema,
  agentKillReportSchema,
  agentForgetResultSchema,
  agentParentSetResultSchema,
  agentPaneSizeSetResultSchema,
  agentTicketSetResultSchema,
  agentRenameResultSchema,
  agentRestartResultSchema,
  agentModelRestartResultSchema,
  agentSpeedRestartResultSchema,
]) as zod.ZodType<WireMessage>;

type AssertMutuallyAssignable<DeclaredType, InferredType> =
  [DeclaredType] extends [InferredType]
    ? [InferredType] extends [DeclaredType]
      ? true
      : never
    : never;

type LocalSignInsChangedMessageConformance = AssertMutuallyAssignable<LocalSignInsChangedMessage, zod.infer<typeof localSignInsChangedSchema>>;
void (true satisfies LocalSignInsChangedMessageConformance);
type FleetHealthGetMessageConformance = AssertMutuallyAssignable<FleetHealthGetMessage, zod.infer<typeof fleetHealthGetSchema>>;
void (true satisfies FleetHealthGetMessageConformance);
type FleetHealthSnapshotMessageConformance = AssertMutuallyAssignable<FleetHealthSnapshotMessage, zod.infer<typeof fleetHealthSnapshotSchema>>;
void (true satisfies FleetHealthSnapshotMessageConformance);
type TerminalOpenMessageConformance = AssertMutuallyAssignable<TerminalOpenMessage, zod.infer<typeof terminalOpenSchema>>;
void (true satisfies TerminalOpenMessageConformance);
type TerminalKeysMessageConformance = AssertMutuallyAssignable<TerminalKeysMessage, zod.infer<typeof terminalKeysSchema>>;
void (true satisfies TerminalKeysMessageConformance);
type TerminalKeysAcceptedMessageConformance = AssertMutuallyAssignable<TerminalKeysAcceptedMessage, zod.infer<typeof terminalKeysAcceptedSchema>>;
void (true satisfies TerminalKeysAcceptedMessageConformance);
type TerminalCloseMessageConformance = AssertMutuallyAssignable<TerminalCloseMessage, zod.infer<typeof terminalCloseSchema>>;
void (true satisfies TerminalCloseMessageConformance);
type TerminalListSubscribeMessageConformance = AssertMutuallyAssignable<TerminalListSubscribeMessage, zod.infer<typeof terminalListSubscribeSchema>>;
void (true satisfies TerminalListSubscribeMessageConformance);
type TerminalOpenedMessageConformance = AssertMutuallyAssignable<TerminalOpenedMessage, zod.infer<typeof terminalOpenedSchema>>;
void (true satisfies TerminalOpenedMessageConformance);
type TerminalClosedMessageConformance = AssertMutuallyAssignable<TerminalClosedMessage, zod.infer<typeof terminalClosedSchema>>;
void (true satisfies TerminalClosedMessageConformance);
type TerminalListMessageConformance = AssertMutuallyAssignable<TerminalListMessage, zod.infer<typeof terminalListSchema>>;
void (true satisfies TerminalListMessageConformance);
type TerminalRecentReadMessageConformance = AssertMutuallyAssignable<TerminalRecentReadMessage, zod.infer<typeof terminalRecentReadSchema>>;
void (true satisfies TerminalRecentReadMessageConformance);
type TerminalRecentMessageConformance = AssertMutuallyAssignable<TerminalRecentMessage, zod.infer<typeof terminalRecentSchema>>;
void (true satisfies TerminalRecentMessageConformance);
type FleetRailGroupsRequestMessageConformance = AssertMutuallyAssignable<FleetRailGroupsRequestMessage, zod.infer<typeof fleetRailGroupsRequestSchema>>;
void (true satisfies FleetRailGroupsRequestMessageConformance);
type FleetRailGroupsSnapshotMessageConformance = AssertMutuallyAssignable<FleetRailGroupsSnapshotMessage, zod.infer<typeof fleetRailGroupsSnapshotSchema>>;
void (true satisfies FleetRailGroupsSnapshotMessageConformance);
type AgentRolesRequestMessageConformance = AssertMutuallyAssignable<AgentRolesRequestMessage, zod.infer<typeof agentRolesRequestSchema>>;
void (true satisfies AgentRolesRequestMessageConformance);
type AgentRolesSnapshotMessageConformance = AssertMutuallyAssignable<AgentRolesSnapshotMessage, zod.infer<typeof agentRolesSnapshotSchema>>;
void (true satisfies AgentRolesSnapshotMessageConformance);
type DirectorRoleRequestMessageConformance = AssertMutuallyAssignable<DirectorRoleRequestMessage, zod.infer<typeof directorRoleRequestSchema>>;
void (true satisfies DirectorRoleRequestMessageConformance);
type DirectorRoleResultMessageConformance = AssertMutuallyAssignable<DirectorRoleResultMessage, zod.infer<typeof directorRoleResultSchema>>;
void (true satisfies DirectorRoleResultMessageConformance);
type DirectorPaneSizeRequestMessageConformance = AssertMutuallyAssignable<DirectorPaneSizeRequestMessage, zod.infer<typeof directorPaneSizeRequestSchema>>;
void (true satisfies DirectorPaneSizeRequestMessageConformance);
type DirectorPaneSizeResultMessageConformance = AssertMutuallyAssignable<DirectorPaneSizeResultMessage, zod.infer<typeof directorPaneSizeResultSchema>>;
void (true satisfies DirectorPaneSizeResultMessageConformance);
type DirectorCrewRequestMessageConformance = AssertMutuallyAssignable<DirectorCrewRequestMessage, zod.infer<typeof directorCrewRequestSchema>>;
void (true satisfies DirectorCrewRequestMessageConformance);
type DirectorCrewResultMessageConformance = AssertMutuallyAssignable<DirectorCrewResultMessage, zod.infer<typeof directorCrewResultSchema>>;
void (true satisfies DirectorCrewResultMessageConformance);
type RepositoryRenameRequestMessageConformance = AssertMutuallyAssignable<RepositoryRenameRequestMessage, zod.infer<typeof repositoryRenameRequestSchema>>;
void (true satisfies RepositoryRenameRequestMessageConformance);
type RepositoryRenameResultMessageConformance = AssertMutuallyAssignable<RepositoryRenameResultMessage, zod.infer<typeof repositoryRenameResultSchema>>;
void (true satisfies RepositoryRenameResultMessageConformance);
type DirectorInboxRequestMessageConformance = AssertMutuallyAssignable<DirectorInboxRequestMessage, zod.infer<typeof directorInboxRequestSchema>>;
void (true satisfies DirectorInboxRequestMessageConformance);
type DirectorInboxResultMessageConformance = AssertMutuallyAssignable<DirectorInboxResultMessage, zod.infer<typeof directorInboxResultSchema>>;
void (true satisfies DirectorInboxResultMessageConformance);
type FleetAgentsRequestMessageConformance = AssertMutuallyAssignable<FleetAgentsRequestMessage, zod.infer<typeof fleetAgentsRequestSchema>>;
void (true satisfies FleetAgentsRequestMessageConformance);
type FleetAgentsResultMessageConformance = AssertMutuallyAssignable<FleetAgentsResultMessage, zod.infer<typeof fleetAgentsResultSchema>>;
void (true satisfies FleetAgentsResultMessageConformance);
type AgentInboxRequestMessageConformance = AssertMutuallyAssignable<AgentInboxRequestMessage, zod.infer<typeof agentInboxRequestSchema>>;
void (true satisfies AgentInboxRequestMessageConformance);
type AgentInboxResultMessageConformance = AssertMutuallyAssignable<AgentInboxResultMessage, zod.infer<typeof agentInboxResultSchema>>;
void (true satisfies AgentInboxResultMessageConformance);
type AgentPreviousConversationRequestMessageConformance = AssertMutuallyAssignable<AgentPreviousConversationRequestMessage, zod.infer<typeof agentPreviousConversationRequestSchema>>;
void (true satisfies AgentPreviousConversationRequestMessageConformance);
type AgentPreviousConversationResultMessageConformance = AssertMutuallyAssignable<AgentPreviousConversationResultMessage, zod.infer<typeof agentPreviousConversationResultSchema>>;
void (true satisfies AgentPreviousConversationResultMessageConformance);
type WorkflowChangeRequestMessageConformance = AssertMutuallyAssignable<WorkflowChangeRequestMessage, zod.infer<typeof workflowChangeRequestSchema>>;
void (true satisfies WorkflowChangeRequestMessageConformance);
type WorkflowChangeResultMessageConformance = AssertMutuallyAssignable<WorkflowChangeResultMessage, zod.infer<typeof workflowChangeResultSchema>>;
void (true satisfies WorkflowChangeResultMessageConformance);
type DesignDecisionRequestMessageConformance = AssertMutuallyAssignable<DesignDecisionRequestMessage, zod.infer<typeof designDecisionRequestSchema>>;
void (true satisfies DesignDecisionRequestMessageConformance);
type ReceiptCheckRequestMessageConformance = AssertMutuallyAssignable<ReceiptCheckRequestMessage, zod.infer<typeof receiptCheckRequestSchema>>;
void (true satisfies ReceiptCheckRequestMessageConformance);
type ReceiptCheckResultMessageConformance = AssertMutuallyAssignable<ReceiptCheckResultMessage, zod.infer<typeof receiptCheckResultSchema>>;
void (true satisfies ReceiptCheckResultMessageConformance);
type DesignDecisionResultMessageConformance = AssertMutuallyAssignable<DesignDecisionResultMessage, zod.infer<typeof designDecisionResultSchema>>;
void (true satisfies DesignDecisionResultMessageConformance);
type PullRequestAgentRequestMessageConformance = AssertMutuallyAssignable<PullRequestAgentRequestMessage, zod.infer<typeof pullRequestAgentRequestSchema>>;
void (true satisfies PullRequestAgentRequestMessageConformance);
type PullRequestAgentFindMessageConformance = AssertMutuallyAssignable<PullRequestAgentFindMessage, zod.infer<typeof pullRequestAgentFindSchema>>;
void (true satisfies PullRequestAgentFindMessageConformance);
type PullRequestAgentResultMessageConformance = AssertMutuallyAssignable<PullRequestAgentResultMessage, zod.infer<typeof pullRequestAgentResultSchema>>;
void (true satisfies PullRequestAgentResultMessageConformance);
type OperatorRulingRequestMessageConformance = AssertMutuallyAssignable<OperatorRulingRequestMessage, zod.infer<typeof operatorRulingRequestSchema>>;
void (true satisfies OperatorRulingRequestMessageConformance);
type OperatorRulingResultMessageConformance = AssertMutuallyAssignable<OperatorRulingResultMessage, zod.infer<typeof operatorRulingResultSchema>>;
void (true satisfies OperatorRulingResultMessageConformance);
type OperatorAskRequestMessageConformance = AssertMutuallyAssignable<OperatorAskRequestMessage, zod.infer<typeof operatorAskRequestSchema>>;
void (true satisfies OperatorAskRequestMessageConformance);
type OperatorAskRunMessageConformance = AssertMutuallyAssignable<OperatorAskRunMessage, zod.infer<typeof operatorAskRunSchema>>;
void (true satisfies OperatorAskRunMessageConformance);
type OperatorAskOutputMessageConformance = AssertMutuallyAssignable<OperatorAskOutputMessage, zod.infer<typeof operatorAskOutputSchema>>;
void (true satisfies OperatorAskOutputMessageConformance);
type MachineUpdateRunMessageConformance = AssertMutuallyAssignable<MachineUpdateRunMessage, zod.infer<typeof machineUpdateRunSchema>>;
void (true satisfies MachineUpdateRunMessageConformance);
type MachineUpdateCheckMessageConformance = AssertMutuallyAssignable<MachineUpdateCheckMessage, zod.infer<typeof machineUpdateCheckSchema>>;
void (true satisfies MachineUpdateCheckMessageConformance);
type MachineUpdateOutputMessageConformance = AssertMutuallyAssignable<MachineUpdateOutputMessage, zod.infer<typeof machineUpdateOutputSchema>>;
void (true satisfies MachineUpdateOutputMessageConformance);
type MachineUpdateSubscribeMessageConformance = AssertMutuallyAssignable<MachineUpdateSubscribeMessage, zod.infer<typeof machineUpdateSubscribeSchema>>;
void (true satisfies MachineUpdateSubscribeMessageConformance);
type MachineUpdateResultMessageConformance = AssertMutuallyAssignable<MachineUpdateResultMessage, zod.infer<typeof machineUpdateResultSchema>>;
void (true satisfies MachineUpdateResultMessageConformance);
type MachineUpdateListMessageConformance = AssertMutuallyAssignable<MachineUpdateListMessage, zod.infer<typeof machineUpdateListSchema>>;
void (true satisfies MachineUpdateListMessageConformance);
type OperatorAskResultMessageConformance = AssertMutuallyAssignable<OperatorAskResultMessage, zod.infer<typeof operatorAskResultSchema>>;
void (true satisfies OperatorAskResultMessageConformance);
type UsageGetMessageConformance = AssertMutuallyAssignable<UsageGetMessage, zod.infer<typeof usageGetSchema>>;
void (true satisfies UsageGetMessageConformance);
type UsageSnapshotMessageConformance = AssertMutuallyAssignable<UsageSnapshotMessage, zod.infer<typeof usageSnapshotSchema>>;
void (true satisfies UsageSnapshotMessageConformance);
type TrackedWorkPageGetMessageConformance = AssertMutuallyAssignable<TrackedWorkPageGetMessage, zod.infer<typeof trackedWorkPageGetSchema>>;
void (true satisfies TrackedWorkPageGetMessageConformance);
type TrackedWorkPageSnapshotMessageConformance = AssertMutuallyAssignable<TrackedWorkPageSnapshotMessage, zod.infer<typeof trackedWorkPageSnapshotSchema>>;
void (true satisfies TrackedWorkPageSnapshotMessageConformance);
type TrackedWorkSummaryGetMessageConformance = AssertMutuallyAssignable<TrackedWorkSummaryGetMessage, zod.infer<typeof trackedWorkSummaryGetSchema>>;
void (true satisfies TrackedWorkSummaryGetMessageConformance);
type TrackedWorkSummarySnapshotMessageConformance = AssertMutuallyAssignable<TrackedWorkSummarySnapshotMessage, zod.infer<typeof trackedWorkSummarySnapshotSchema>>;
void (true satisfies TrackedWorkSummarySnapshotMessageConformance);
type TrackedWorkSliceGetMessageConformance = AssertMutuallyAssignable<TrackedWorkSliceGetMessage, zod.infer<typeof trackedWorkSliceGetSchema>>;
void (true satisfies TrackedWorkSliceGetMessageConformance);
type TrackedWorkSliceSnapshotMessageConformance = AssertMutuallyAssignable<TrackedWorkSliceSnapshotMessage, zod.infer<typeof trackedWorkSliceSnapshotSchema>>;
void (true satisfies TrackedWorkSliceSnapshotMessageConformance);
type TrackedWorkMayStartGetMessageConformance = AssertMutuallyAssignable<TrackedWorkMayStartGetMessage, zod.infer<typeof trackedWorkMayStartGetSchema>>;
void (true satisfies TrackedWorkMayStartGetMessageConformance);
type TrackedWorkMayStartResultMessageConformance = AssertMutuallyAssignable<TrackedWorkMayStartResultMessage, zod.infer<typeof trackedWorkMayStartResultSchema>>;
void (true satisfies TrackedWorkMayStartResultMessageConformance);
type TrackedWorkPullRequestMergeCheckMessageConformance = AssertMutuallyAssignable<TrackedWorkPullRequestMergeCheckMessage, zod.infer<typeof trackedWorkPullRequestMergeCheckSchema>>;
void (true satisfies TrackedWorkPullRequestMergeCheckMessageConformance);
type TrackedWorkPullRequestMergeCheckResultMessageConformance = AssertMutuallyAssignable<TrackedWorkPullRequestMergeCheckResultMessage, zod.infer<typeof trackedWorkPullRequestMergeCheckResultSchema>>;
void (true satisfies TrackedWorkPullRequestMergeCheckResultMessageConformance);
type TrackedWorkPullRequestGetMessageConformance = AssertMutuallyAssignable<TrackedWorkPullRequestGetMessage, zod.infer<typeof trackedWorkPullRequestGetSchema>>;
void (true satisfies TrackedWorkPullRequestGetMessageConformance);
type TrackedWorkPullRequestResultMessageConformance = AssertMutuallyAssignable<TrackedWorkPullRequestResultMessage, zod.infer<typeof trackedWorkPullRequestResultSchema>>;
void (true satisfies TrackedWorkPullRequestResultMessageConformance);
type TrackedWorkRegisterMessageConformance = AssertMutuallyAssignable<TrackedWorkRegisterMessage, zod.infer<typeof trackedWorkRegisterSchema>>;
void (true satisfies TrackedWorkRegisterMessageConformance);
type TrackedWorkRegisteredMessageConformance = AssertMutuallyAssignable<TrackedWorkRegisteredMessage, zod.infer<typeof trackedWorkRegisteredSchema>>;
void (true satisfies TrackedWorkRegisteredMessageConformance);
type TrackedWorkRemoveMessageConformance = AssertMutuallyAssignable<TrackedWorkRemoveMessage, zod.infer<typeof trackedWorkRemoveSchema>>;
void (true satisfies TrackedWorkRemoveMessageConformance);
type TrackedWorkRemovedMessageConformance = AssertMutuallyAssignable<TrackedWorkRemovedMessage, zod.infer<typeof trackedWorkRemovedSchema>>;
void (true satisfies TrackedWorkRemovedMessageConformance);
type TrackedWorkOrchestratorSetMessageConformance = AssertMutuallyAssignable<TrackedWorkOrchestratorSetMessage, zod.infer<typeof trackedWorkOrchestratorSetSchema>>;
void (true satisfies TrackedWorkOrchestratorSetMessageConformance);
type TrackedWorkOrchestratorSavedMessageConformance = AssertMutuallyAssignable<TrackedWorkOrchestratorSavedMessage, zod.infer<typeof trackedWorkOrchestratorSavedSchema>>;
void (true satisfies TrackedWorkOrchestratorSavedMessageConformance);
type TrackedWorkWorkflowSetMessageConformance = AssertMutuallyAssignable<TrackedWorkWorkflowSetMessage, zod.infer<typeof trackedWorkWorkflowSetSchema>>;
void (true satisfies TrackedWorkWorkflowSetMessageConformance);
type TrackedWorkWorkflowSavedMessageConformance = AssertMutuallyAssignable<TrackedWorkWorkflowSavedMessage, zod.infer<typeof trackedWorkWorkflowSavedSchema>>;
void (true satisfies TrackedWorkWorkflowSavedMessageConformance);
type TrackedWorkLiftedStopsGetMessageConformance = AssertMutuallyAssignable<TrackedWorkLiftedStopsGetMessage, zod.infer<typeof trackedWorkLiftedStopsGetSchema>>;
void (true satisfies TrackedWorkLiftedStopsGetMessageConformance);
type TrackedWorkLiftedStopsResultMessageConformance = AssertMutuallyAssignable<TrackedWorkLiftedStopsResultMessage, zod.infer<typeof trackedWorkLiftedStopsResultSchema>>;
void (true satisfies TrackedWorkLiftedStopsResultMessageConformance);
type DirectorStartupAsksRequestMessageConformance = AssertMutuallyAssignable<DirectorStartupAsksRequestMessage, zod.infer<typeof directorStartupAsksRequestSchema>>;
void (true satisfies DirectorStartupAsksRequestMessageConformance);
type DirectorStartupAsksResultMessageConformance = AssertMutuallyAssignable<DirectorStartupAsksResultMessage, zod.infer<typeof directorStartupAsksResultSchema>>;
void (true satisfies DirectorStartupAsksResultMessageConformance);
type LaneModelSettingsRequestMessageConformance = AssertMutuallyAssignable<LaneModelSettingsRequestMessage, zod.infer<typeof laneModelSettingsRequestSchema>>;
void (true satisfies LaneModelSettingsRequestMessageConformance);
type LaneModelSettingsResultMessageConformance = AssertMutuallyAssignable<LaneModelSettingsResultMessage, zod.infer<typeof laneModelSettingsResultSchema>>;
void (true satisfies LaneModelSettingsResultMessageConformance);
type ReviewModelSettingsRequestMessageConformance = AssertMutuallyAssignable<ReviewModelSettingsRequestMessage, zod.infer<typeof reviewModelSettingsRequestSchema>>;
void (true satisfies ReviewModelSettingsRequestMessageConformance);
type ReviewModelSettingsResultMessageConformance = AssertMutuallyAssignable<ReviewModelSettingsResultMessage, zod.infer<typeof reviewModelSettingsResultSchema>>;
void (true satisfies ReviewModelSettingsResultMessageConformance);
type DirectorGatewayRequestMessageConformance = AssertMutuallyAssignable<DirectorGatewayRequestMessage, zod.infer<typeof directorGatewayRequestSchema>>;
void (true satisfies DirectorGatewayRequestMessageConformance);
type DirectorGatewayResultMessageConformance = AssertMutuallyAssignable<DirectorGatewayResultMessage, zod.infer<typeof directorGatewayResultSchema>>;
void (true satisfies DirectorGatewayResultMessageConformance);
type GatewayPauseRequestMessageConformance = AssertMutuallyAssignable<GatewayPauseRequestMessage, zod.infer<typeof gatewayPauseRequestSchema>>;
void (true satisfies GatewayPauseRequestMessageConformance);
type GatewayPauseResultMessageConformance = AssertMutuallyAssignable<GatewayPauseResultMessage, zod.infer<typeof gatewayPauseResultSchema>>;
void (true satisfies GatewayPauseResultMessageConformance);
type GatewayMoveAgentsRequestMessageConformance = AssertMutuallyAssignable<GatewayMoveAgentsRequestMessage, zod.infer<typeof gatewayMoveAgentsRequestSchema>>;
void (true satisfies GatewayMoveAgentsRequestMessageConformance);
type GatewayMoveAgentsResultMessageConformance = AssertMutuallyAssignable<GatewayMoveAgentsResultMessage, zod.infer<typeof gatewayMoveAgentsResultSchema>>;
void (true satisfies GatewayMoveAgentsResultMessageConformance);
type TrackedWorkDirectorRequestMessageConformance = AssertMutuallyAssignable<TrackedWorkDirectorRequestMessage, zod.infer<typeof trackedWorkDirectorRequestSchema>>;
void (true satisfies TrackedWorkDirectorRequestMessageConformance);
type TrackedWorkDirectorResultMessageConformance = AssertMutuallyAssignable<TrackedWorkDirectorResultMessage, zod.infer<typeof trackedWorkDirectorResultSchema>>;
void (true satisfies TrackedWorkDirectorResultMessageConformance);
type TrackedWorkBoardSettingRequestMessageConformance = AssertMutuallyAssignable<TrackedWorkBoardSettingRequestMessage, zod.infer<typeof trackedWorkBoardSettingRequestSchema>>;
void (true satisfies TrackedWorkBoardSettingRequestMessageConformance);
type TrackedWorkBoardSettingResultMessageConformance = AssertMutuallyAssignable<TrackedWorkBoardSettingResultMessage, zod.infer<typeof trackedWorkBoardSettingResultSchema>>;
void (true satisfies TrackedWorkBoardSettingResultMessageConformance);
type TrackedWorkWorkflowSettingRequestMessageConformance = AssertMutuallyAssignable<TrackedWorkWorkflowSettingRequestMessage, zod.infer<typeof trackedWorkWorkflowSettingRequestSchema>>;
void (true satisfies TrackedWorkWorkflowSettingRequestMessageConformance);
type TrackedWorkWorkflowSettingResultMessageConformance = AssertMutuallyAssignable<TrackedWorkWorkflowSettingResultMessage, zod.infer<typeof trackedWorkWorkflowSettingResultSchema>>;
void (true satisfies TrackedWorkWorkflowSettingResultMessageConformance);
type GlossaryDefineMessageConformance = AssertMutuallyAssignable<GlossaryDefineMessage, zod.infer<typeof glossaryDefineSchema>>;
void (true satisfies GlossaryDefineMessageConformance);
type GlossaryDefinitionMessageConformance = AssertMutuallyAssignable<GlossaryDefinitionMessage, zod.infer<typeof glossaryDefinitionSchema>>;
void (true satisfies GlossaryDefinitionMessageConformance);
type FleetJoinAnswerMessageConformance = AssertMutuallyAssignable<FleetJoinAnswerMessage, zod.infer<typeof fleetJoinAnswerSchema>>;
void (true satisfies FleetJoinAnswerMessageConformance);
type FleetJoinResultMessageConformance = AssertMutuallyAssignable<FleetJoinResultMessage, zod.infer<typeof fleetJoinResultSchema>>;
void (true satisfies FleetJoinResultMessageConformance);
type UpdateNoticeMessageConformance = AssertMutuallyAssignable<UpdateNoticeMessage, zod.infer<typeof updateNoticeSchema>>;
void (true satisfies UpdateNoticeMessageConformance);
type FleetJoinRequestsMessageConformance = AssertMutuallyAssignable<FleetJoinRequestsMessage, zod.infer<typeof fleetJoinRequestsSchema>>;
void (true satisfies FleetJoinRequestsMessageConformance);
type HelloMessageConformance = AssertMutuallyAssignable<HelloMessage, zod.infer<typeof helloSchema>>;
void (true satisfies HelloMessageConformance);
type TransportDropMessageConformance = AssertMutuallyAssignable<TransportDropMessage, zod.infer<typeof transportDropSchema>>;
void (true satisfies TransportDropMessageConformance);
type AgentFeedSubscribeMessageConformance = AssertMutuallyAssignable<AgentFeedSubscribeMessage, zod.infer<typeof agentFeedSubscribeSchema>>;
void (true satisfies AgentFeedSubscribeMessageConformance);
type AgentFeedUnsubscribeMessageConformance = AssertMutuallyAssignable<AgentFeedUnsubscribeMessage, zod.infer<typeof agentFeedUnsubscribeSchema>>;
void (true satisfies AgentFeedUnsubscribeMessageConformance);
type PaneAttachMessageConformance = AssertMutuallyAssignable<PaneAttachMessage, zod.infer<typeof paneAttachSchema>>;
void (true satisfies PaneAttachMessageConformance);
type PaneResizeMessageConformance = AssertMutuallyAssignable<PaneResizeMessage, zod.infer<typeof paneResizeSchema>>;
void (true satisfies PaneResizeMessageConformance);
type PaneDetachMessageConformance = AssertMutuallyAssignable<PaneDetachMessage, zod.infer<typeof paneDetachSchema>>;
void (true satisfies PaneDetachMessageConformance);
type PaneRecentReadMessageConformance = AssertMutuallyAssignable<PaneRecentReadMessage, zod.infer<typeof paneRecentReadSchema>>;
void (true satisfies PaneRecentReadMessageConformance);
type AgentCommandRequestMessageConformance = AssertMutuallyAssignable<AgentCommandRequestMessage, zod.infer<typeof agentCommandRequestSchema>>;
void (true satisfies AgentCommandRequestMessageConformance);
type AgentMessageRequestMessageConformance = AssertMutuallyAssignable<AgentMessageRequestMessage, zod.infer<typeof agentMessageRequestSchema>>;
void (true satisfies AgentMessageRequestMessageConformance);
type AgentCompactRequestMessageConformance = AssertMutuallyAssignable<AgentCompactRequestMessage, zod.infer<typeof agentCompactRequestSchema>>;
void (true satisfies AgentCompactRequestMessageConformance);
type LaneCopiesRequestMessageConformance = AssertMutuallyAssignable<LaneCopiesRequestMessage, zod.infer<typeof laneCopiesRequestSchema>>;
void (true satisfies LaneCopiesRequestMessageConformance);
type AgentRestartsRequestMessageConformance = AssertMutuallyAssignable<AgentRestartsRequestMessage, zod.infer<typeof agentRestartsRequestSchema>>;
void (true satisfies AgentRestartsRequestMessageConformance);
type AgentSessionsListMessageConformance = AssertMutuallyAssignable<AgentSessionsListMessage, zod.infer<typeof agentSessionsListSchema>>;
void (true satisfies AgentSessionsListMessageConformance);
type TranscriptReadMessageConformance = AssertMutuallyAssignable<TranscriptReadMessage, zod.infer<typeof transcriptReadSchema>>;
void (true satisfies TranscriptReadMessageConformance);
type TranscriptItemReadMessageConformance = AssertMutuallyAssignable<TranscriptItemReadMessage, zod.infer<typeof transcriptItemReadSchema>>;
void (true satisfies TranscriptItemReadMessageConformance);
type LeaseClaimMessageConformance = AssertMutuallyAssignable<LeaseClaimMessage, zod.infer<typeof leaseClaimSchema>>;
void (true satisfies LeaseClaimMessageConformance);
type LeaseRenewMessageConformance = AssertMutuallyAssignable<LeaseRenewMessage, zod.infer<typeof leaseRenewSchema>>;
void (true satisfies LeaseRenewMessageConformance);
type LeaseReleaseMessageConformance = AssertMutuallyAssignable<LeaseReleaseMessage, zod.infer<typeof leaseReleaseSchema>>;
void (true satisfies LeaseReleaseMessageConformance);
type SessionInputMessageConformance = AssertMutuallyAssignable<SessionInputMessage, zod.infer<typeof sessionInputSchema>>;
void (true satisfies SessionInputMessageConformance);
type SessionKeysMessageConformance = AssertMutuallyAssignable<SessionKeysMessage, zod.infer<typeof sessionKeysSchema>>;
void (true satisfies SessionKeysMessageConformance);
type OccurrenceKeysMessageConformance = AssertMutuallyAssignable<OccurrenceKeysMessage, zod.infer<typeof occurrenceKeysSchema>>;
void (true satisfies OccurrenceKeysMessageConformance);
type SessionPromptMessageConformance = AssertMutuallyAssignable<SessionPromptMessage, zod.infer<typeof sessionPromptSchema>>;
void (true satisfies SessionPromptMessageConformance);
type ReportStatusGetMessageConformance = AssertMutuallyAssignable<ReportStatusGetMessage, zod.infer<typeof reportStatusGetSchema>>;
void (true satisfies ReportStatusGetMessageConformance);
type AgentSpawnMessageConformance = AssertMutuallyAssignable<AgentSpawnMessage, zod.infer<typeof agentSpawnSchema>>;
void (true satisfies AgentSpawnMessageConformance);
type AgentSpawnManagedMessageConformance = AssertMutuallyAssignable<AgentSpawnManagedMessage, zod.infer<typeof agentSpawnManagedSchema>>;
void (true satisfies AgentSpawnManagedMessageConformance);
type AgentSpawnReleaseMessageConformance = AssertMutuallyAssignable<AgentSpawnReleaseMessage, zod.infer<typeof agentSpawnReleaseSchema>>;
void (true satisfies AgentSpawnReleaseMessageConformance);
type AgentSpawnStuckListMessageConformance = AssertMutuallyAssignable<AgentSpawnStuckListMessage, zod.infer<typeof agentSpawnStuckListSchema>>;
void (true satisfies AgentSpawnStuckListMessageConformance);
type AgentSpawnPlacementMessageConformance = AssertMutuallyAssignable<AgentSpawnPlacementMessage, zod.infer<typeof agentSpawnPlacementSchema>>;
void (true satisfies AgentSpawnPlacementMessageConformance);
type DirectoryListMessageConformance = AssertMutuallyAssignable<DirectoryListMessage, zod.infer<typeof directoryListSchema>>;
void (true satisfies DirectoryListMessageConformance);
type DirectoryResolveMessageConformance = AssertMutuallyAssignable<DirectoryResolveMessage, zod.infer<typeof directoryResolveSchema>>;
void (true satisfies DirectoryResolveMessageConformance);
type CorpusReadMessageConformance = AssertMutuallyAssignable<CorpusReadMessage, zod.infer<typeof corpusReadSchema>>;
void (true satisfies CorpusReadMessageConformance);
type CorpusCancelMessageConformance = AssertMutuallyAssignable<CorpusCancelMessage, zod.infer<typeof corpusCancelSchema>>;
void (true satisfies CorpusCancelMessageConformance);
type CorpusListMessageConformance = AssertMutuallyAssignable<CorpusListMessage, zod.infer<typeof corpusListSchema>>;
void (true satisfies CorpusListMessageConformance);
type CorpusPrefixesMessageConformance = AssertMutuallyAssignable<CorpusPrefixesMessage, zod.infer<typeof corpusPrefixesSchema>>;
void (true satisfies CorpusPrefixesMessageConformance);
type CorpusStatusMessageConformance = AssertMutuallyAssignable<CorpusStatusMessage, zod.infer<typeof corpusStatusSchema>>;
void (true satisfies CorpusStatusMessageConformance);
type CorpusPublicationMessageConformance = AssertMutuallyAssignable<CorpusPublicationMessage, zod.infer<typeof corpusPublicationSchema>>;
void (true satisfies CorpusPublicationMessageConformance);
type CorpusInboxMessageConformance = AssertMutuallyAssignable<CorpusInboxMessage, zod.infer<typeof corpusInboxSchema>>;
void (true satisfies CorpusInboxMessageConformance);
type CorpusApprovalMessageConformance = AssertMutuallyAssignable<CorpusApprovalMessage, zod.infer<typeof corpusApprovalSchema>>;
void (true satisfies CorpusApprovalMessageConformance);
type ProfileReadMessageConformance = AssertMutuallyAssignable<ProfileReadMessage, zod.infer<typeof profileReadSchema>>;
void (true satisfies ProfileReadMessageConformance);
type ProfileProposeMessageConformance = AssertMutuallyAssignable<ProfileProposeMessage, zod.infer<typeof profileProposeSchema>>;
void (true satisfies ProfileProposeMessageConformance);
type ProfileResultMessageConformance = AssertMutuallyAssignable<ProfileResultMessage, zod.infer<typeof profileResultSchema>>;
void (true satisfies ProfileResultMessageConformance);
type CorpusPromoteMessageConformance = AssertMutuallyAssignable<CorpusPromoteMessage, zod.infer<typeof corpusPromoteSchema>>;
void (true satisfies CorpusPromoteMessageConformance);
type CorpusDiscardMessageConformance = AssertMutuallyAssignable<CorpusDiscardMessage, zod.infer<typeof corpusDiscardSchema>>;
void (true satisfies CorpusDiscardMessageConformance);
type AgentKillMessageConformance = AssertMutuallyAssignable<AgentKillMessage, zod.infer<typeof agentKillSchema>>;
void (true satisfies AgentKillMessageConformance);
type AgentParentSetMessageConformance = AssertMutuallyAssignable<AgentParentSetMessage, zod.infer<typeof agentParentSetSchema>>;
void (true satisfies AgentParentSetMessageConformance);
type AgentTicketSetMessageConformance = AssertMutuallyAssignable<AgentTicketSetMessage, zod.infer<typeof agentTicketSetSchema>>;
void (true satisfies AgentTicketSetMessageConformance);
type AgentPaneSizeSetMessageConformance = AssertMutuallyAssignable<AgentPaneSizeSetMessage, zod.infer<typeof agentPaneSizeSetSchema>>;
void (true satisfies AgentPaneSizeSetMessageConformance);
type FleetMachineNameSavedMessageConformance = AssertMutuallyAssignable<FleetMachineNameSavedMessage, zod.infer<typeof fleetMachineNameSavedSchema>>;
void (true satisfies FleetMachineNameSavedMessageConformance);
type FleetMachineNameSetMessageConformance = AssertMutuallyAssignable<FleetMachineNameSetMessage, zod.infer<typeof fleetMachineNameSetSchema>>;
void (true satisfies FleetMachineNameSetMessageConformance);
type AgentRenameMessageConformance = AssertMutuallyAssignable<AgentRenameMessage, zod.infer<typeof agentRenameSchema>>;
void (true satisfies AgentRenameMessageConformance);
type AgentRestartMessageConformance = AssertMutuallyAssignable<AgentRestartMessage, zod.infer<typeof agentRestartSchema>>;
void (true satisfies AgentRestartMessageConformance);
type AgentModelRestartMessageConformance = AssertMutuallyAssignable<AgentModelRestartMessage, zod.infer<typeof agentModelRestartSchema>>;
void (true satisfies AgentModelRestartMessageConformance);
type AgentSpeedRestartMessageConformance = AssertMutuallyAssignable<AgentSpeedRestartMessage, zod.infer<typeof agentSpeedRestartSchema>>;
void (true satisfies AgentSpeedRestartMessageConformance);
type AgentForgetMessageConformance = AssertMutuallyAssignable<AgentForgetMessage, zod.infer<typeof agentForgetSchema>>;
void (true satisfies AgentForgetMessageConformance);
type AgentQuestionAnswerMessageConformance = AssertMutuallyAssignable<AgentQuestionAnswerMessage, zod.infer<typeof agentQuestionAnswerSchema>>;
void (true satisfies AgentQuestionAnswerMessageConformance);
type ErrorMessageConformance = AssertMutuallyAssignable<ErrorMessage, zod.infer<typeof errorSchema>>;
void (true satisfies ErrorMessageConformance);
type TransportDropAckMessageConformance = AssertMutuallyAssignable<TransportDropAckMessage, zod.infer<typeof transportDropAckSchema>>;
void (true satisfies TransportDropAckMessageConformance);
type HelloAckMessageConformance = AssertMutuallyAssignable<HelloAckMessage, zod.infer<typeof helloAckSchema>>;
void (true satisfies HelloAckMessageConformance);
type AgentFeedStatusMessageConformance = AssertMutuallyAssignable<AgentFeedStatusMessage, zod.infer<typeof agentFeedStatusSchema>>;
void (true satisfies AgentFeedStatusMessageConformance);
type AgentStateMessageConformance = AssertMutuallyAssignable<AgentStateMessage, zod.infer<typeof agentStateSchema>>;
void (true satisfies AgentStateMessageConformance);
type AgentGoneMessageConformance = AssertMutuallyAssignable<AgentGoneMessage, zod.infer<typeof agentGoneSchema>>;
void (true satisfies AgentGoneMessageConformance);
type PaneAttachedMessageConformance = AssertMutuallyAssignable<PaneAttachedMessage, zod.infer<typeof paneAttachedSchema>>;
void (true satisfies PaneAttachedMessageConformance);
type PaneSnapshotMessageConformance = AssertMutuallyAssignable<PaneSnapshotMessage, zod.infer<typeof paneSnapshotSchema>>;
void (true satisfies PaneSnapshotMessageConformance);
type PaneOutputMessageConformance = AssertMutuallyAssignable<PaneOutputMessage, zod.infer<typeof paneOutputSchema>>;
void (true satisfies PaneOutputMessageConformance);
type PaneResyncRequiredMessageConformance = AssertMutuallyAssignable<PaneResyncRequiredMessage, zod.infer<typeof paneResyncRequiredSchema>>;
void (true satisfies PaneResyncRequiredMessageConformance);
type PaneResizedMessageConformance = AssertMutuallyAssignable<PaneResizedMessage, zod.infer<typeof paneResizedSchema>>;
void (true satisfies PaneResizedMessageConformance);
type PaneDetachedMessageConformance = AssertMutuallyAssignable<PaneDetachedMessage, zod.infer<typeof paneDetachedSchema>>;
void (true satisfies PaneDetachedMessageConformance);
type PaneRecentMessageConformance = AssertMutuallyAssignable<PaneRecentMessage, zod.infer<typeof paneRecentSchema>>;
void (true satisfies PaneRecentMessageConformance);
type AgentCommandResultMessageConformance = AssertMutuallyAssignable<AgentCommandResultMessage, zod.infer<typeof agentCommandResultSchema>>;
void (true satisfies AgentCommandResultMessageConformance);
type AgentMessageResultMessageConformance = AssertMutuallyAssignable<AgentMessageResultMessage, zod.infer<typeof agentMessageResultSchema>>;
void (true satisfies AgentMessageResultMessageConformance);
type AgentCompactResultMessageConformance = AssertMutuallyAssignable<AgentCompactResultMessage, zod.infer<typeof agentCompactResultSchema>>;
void (true satisfies AgentCompactResultMessageConformance);
type LaneCopiesResultMessageConformance = AssertMutuallyAssignable<LaneCopiesResultMessage, zod.infer<typeof laneCopiesResultSchema>>;
void (true satisfies LaneCopiesResultMessageConformance);
type AgentRestartsResultMessageConformance = AssertMutuallyAssignable<AgentRestartsResultMessage, zod.infer<typeof agentRestartsResultSchema>>;
void (true satisfies AgentRestartsResultMessageConformance);
type AgentSessionsListedMessageConformance = AssertMutuallyAssignable<AgentSessionsListedMessage, zod.infer<typeof agentSessionsListedSchema>>;
void (true satisfies AgentSessionsListedMessageConformance);
type TranscriptPageMessageConformance = AssertMutuallyAssignable<TranscriptPageMessage, zod.infer<typeof transcriptPageSchema>>;
void (true satisfies TranscriptPageMessageConformance);
type TranscriptItemChunkMessageConformance = AssertMutuallyAssignable<TranscriptItemChunkMessage, zod.infer<typeof transcriptItemChunkSchema>>;
void (true satisfies TranscriptItemChunkMessageConformance);
type LeaseGrantedMessageConformance = AssertMutuallyAssignable<LeaseGrantedMessage, zod.infer<typeof leaseGrantedSchema>>;
void (true satisfies LeaseGrantedMessageConformance);
type LeaseRejectedMessageConformance = AssertMutuallyAssignable<LeaseRejectedMessage, zod.infer<typeof leaseRejectedSchema>>;
void (true satisfies LeaseRejectedMessageConformance);
type LeaseReleasedMessageConformance = AssertMutuallyAssignable<LeaseReleasedMessage, zod.infer<typeof leaseReleasedSchema>>;
void (true satisfies LeaseReleasedMessageConformance);
type LeaseTransferredMessageConformance = AssertMutuallyAssignable<LeaseTransferredMessage, zod.infer<typeof leaseTransferredSchema>>;
void (true satisfies LeaseTransferredMessageConformance);
type InputAcceptedMessageConformance = AssertMutuallyAssignable<InputAcceptedMessage, zod.infer<typeof inputAcceptedSchema>>;
void (true satisfies InputAcceptedMessageConformance);
type KeysAcceptedMessageConformance = AssertMutuallyAssignable<KeysAcceptedMessage, zod.infer<typeof keysAcceptedSchema>>;
void (true satisfies KeysAcceptedMessageConformance);
type PromptAcceptedMessageConformance = AssertMutuallyAssignable<PromptAcceptedMessage, zod.infer<typeof promptAcceptedSchema>>;
void (true satisfies PromptAcceptedMessageConformance);
type PromptDeliveredMessageConformance = AssertMutuallyAssignable<PromptDeliveredMessage, zod.infer<typeof promptDeliveredSchema>>;
void (true satisfies PromptDeliveredMessageConformance);
type ReportStatusMessageConformance = AssertMutuallyAssignable<ReportStatusMessage, zod.infer<typeof reportStatusSchema>>;
void (true satisfies ReportStatusMessageConformance);
type PromptPendingMessageConformance = AssertMutuallyAssignable<PromptPendingMessage, zod.infer<typeof promptPendingSchema>>;
void (true satisfies PromptPendingMessageConformance);
type QuestionAnswerAcceptedMessageConformance = AssertMutuallyAssignable<QuestionAnswerAcceptedMessage, zod.infer<typeof questionAnswerAcceptedSchema>>;
void (true satisfies QuestionAnswerAcceptedMessageConformance);
type AgentSpawnedMessageConformance = AssertMutuallyAssignable<AgentSpawnedMessage, zod.infer<typeof agentSpawnedSchema>>;
void (true satisfies AgentSpawnedMessageConformance);
type AgentSpawnDeliveredMessageConformance = AssertMutuallyAssignable<AgentSpawnDeliveredMessage, zod.infer<typeof agentSpawnDeliveredSchema>>;
void (true satisfies AgentSpawnDeliveredMessageConformance);
type AgentSpawnPendingMessageConformance = AssertMutuallyAssignable<AgentSpawnPendingMessage, zod.infer<typeof agentSpawnPendingSchema>>;
void (true satisfies AgentSpawnPendingMessageConformance);
type AgentSpawnReleaseResultMessageConformance = AssertMutuallyAssignable<AgentSpawnReleaseResultMessage, zod.infer<typeof agentSpawnReleaseResultSchema>>;
void (true satisfies AgentSpawnReleaseResultMessageConformance);
type AgentSpawnStuckListedMessageConformance = AssertMutuallyAssignable<AgentSpawnStuckListedMessage, zod.infer<typeof agentSpawnStuckListedSchema>>;
void (true satisfies AgentSpawnStuckListedMessageConformance);
type DirectoryListingMessageConformance = AssertMutuallyAssignable<DirectoryListingMessage, zod.infer<typeof directoryListingSchema>>;
void (true satisfies DirectoryListingMessageConformance);
type DirectoryResolvedMessageConformance = AssertMutuallyAssignable<DirectoryResolvedMessage, zod.infer<typeof directoryResolvedSchema>>;
void (true satisfies DirectoryResolvedMessageConformance);
type CorpusDocumentMessageConformance = AssertMutuallyAssignable<CorpusDocumentMessage, zod.infer<typeof corpusDocumentSchema>>;
void (true satisfies CorpusDocumentMessageConformance);
type CorpusListingMessageConformance = AssertMutuallyAssignable<CorpusListingMessage, zod.infer<typeof corpusListingSchema>>;
void (true satisfies CorpusListingMessageConformance);
type CorpusPrefixListingMessageConformance = AssertMutuallyAssignable<CorpusPrefixListingMessage, zod.infer<typeof corpusPrefixListingSchema>>;
void (true satisfies CorpusPrefixListingMessageConformance);
type CorpusStateMessageConformance = AssertMutuallyAssignable<CorpusStateMessage, zod.infer<typeof corpusStateSchema>>;
void (true satisfies CorpusStateMessageConformance);
type CorpusPublicationStateMessageConformance = AssertMutuallyAssignable<CorpusPublicationStateMessage, zod.infer<typeof corpusPublicationStateSchema>>;
void (true satisfies CorpusPublicationStateMessageConformance);
type CorpusApprovalResultMessageConformance = AssertMutuallyAssignable<CorpusApprovalResultMessage, zod.infer<typeof corpusApprovalResultSchema>>;
void (true satisfies CorpusApprovalResultMessageConformance);
type CorpusInboxListingMessageConformance = AssertMutuallyAssignable<CorpusInboxListingMessage, zod.infer<typeof corpusInboxListingSchema>>;
void (true satisfies CorpusInboxListingMessageConformance);
type CorpusPromotedMessageConformance = AssertMutuallyAssignable<CorpusPromotedMessage, zod.infer<typeof corpusPromotedSchema>>;
void (true satisfies CorpusPromotedMessageConformance);
type CorpusDiscardedMessageConformance = AssertMutuallyAssignable<CorpusDiscardedMessage, zod.infer<typeof corpusDiscardedSchema>>;
void (true satisfies CorpusDiscardedMessageConformance);
type AgentKillAckMessageConformance = AssertMutuallyAssignable<AgentKillAckMessage, zod.infer<typeof agentKillAckSchema>>;
void (true satisfies AgentKillAckMessageConformance);
type AgentKillStalledMessageConformance = AssertMutuallyAssignable<AgentKillStalledMessage, zod.infer<typeof agentKillStalledSchema>>;
void (true satisfies AgentKillStalledMessageConformance);
type AgentKillReportMessageConformance = AssertMutuallyAssignable<AgentKillReportMessage, zod.infer<typeof agentKillReportSchema>>;
void (true satisfies AgentKillReportMessageConformance);
type AgentForgetResultMessageConformance = AssertMutuallyAssignable<AgentForgetResultMessage, zod.infer<typeof agentForgetResultSchema>>;
void (true satisfies AgentForgetResultMessageConformance);
type AgentParentSetResultMessageConformance = AssertMutuallyAssignable<AgentParentSetResultMessage, zod.infer<typeof agentParentSetResultSchema>>;
void (true satisfies AgentParentSetResultMessageConformance);
type AgentPaneSizeSetResultMessageConformance = AssertMutuallyAssignable<AgentPaneSizeSetResultMessage, zod.infer<typeof agentPaneSizeSetResultSchema>>;
void (true satisfies AgentPaneSizeSetResultMessageConformance);
type AgentTicketSetResultMessageConformance = AssertMutuallyAssignable<AgentTicketSetResultMessage, zod.infer<typeof agentTicketSetResultSchema>>;
void (true satisfies AgentTicketSetResultMessageConformance);
type AgentRenameResultMessageConformance = AssertMutuallyAssignable<AgentRenameResultMessage, zod.infer<typeof agentRenameResultSchema>>;
void (true satisfies AgentRenameResultMessageConformance);
type AgentRestartResultMessageConformance = AssertMutuallyAssignable<AgentRestartResultMessage, zod.infer<typeof agentRestartResultSchema>>;
void (true satisfies AgentRestartResultMessageConformance);
type AgentModelRestartResultMessageConformance = AssertMutuallyAssignable<AgentModelRestartResultMessage, zod.infer<typeof agentModelRestartResultSchema>>;
void (true satisfies AgentModelRestartResultMessageConformance);
type AgentSpeedRestartResultMessageConformance = AssertMutuallyAssignable<AgentSpeedRestartResultMessage, zod.infer<typeof agentSpeedRestartResultSchema>>;
void (true satisfies AgentSpeedRestartResultMessageConformance);

type WireMessageSchemaMapKeyConformance = AssertMutuallyAssignable<WireMessageType, keyof typeof wireMessageSchemas>;
void (true satisfies WireMessageSchemaMapKeyConformance);
type ClientMessageSchemaTypeConformance = AssertMutuallyAssignable<ClientMessageType, zod.infer<typeof clientMessageSchema>["type"]>;
void (true satisfies ClientMessageSchemaTypeConformance);
type ServerMessageSchemaTypeConformance = AssertMutuallyAssignable<ServerMessageType, zod.infer<typeof serverMessageSchema>["type"]>;
void (true satisfies ServerMessageSchemaTypeConformance);
type WireMessageSchemaTypeConformance = AssertMutuallyAssignable<WireMessageType, zod.infer<typeof wireMessageSchema>["type"]>;
void (true satisfies WireMessageSchemaTypeConformance);

export function parseClientMessage(input: unknown): ClientMessage {
  return clientMessageSchema.parse(input);
}

export function parseServerMessage(input: unknown): ServerMessage {
  return serverMessageSchema.parse(input);
}

export function parseWireMessage(input: unknown): WireMessage {
  return wireMessageSchema.parse(input);
}
