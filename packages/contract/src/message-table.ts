import { AGENT_SWITCH_REASONS, AGENT_SWITCH_STATES, CODEX_SPEEDS, SWITCH_MODEL_CHOICES } from "./agent-switch.ts";
import { PERSON_CHECK_PROOF_MAX } from "./person-check.ts";
import { ASK_ID_PATTERN, ASK_TEXT_MAX_CHARS } from "./ask-id.ts";
import { DESIGN_DECISION_CHECKS, DESIGN_DECISION_MAX_WORDS_CHARS, DESIGN_DECISION_TICKET_STATES, RECEIPT_UNREAD_REASONS, RECEIPT_WORDS_FOUND } from "./design-decision.ts";
import { AGENT_ROLES } from "./agent-role.ts";
import { AGENT_CONFIG_REASON_MAX } from "./fleet/harness.ts";
import { TRANSPORT_DROP_CLOSE_CODES, TRANSPORT_DROP_CLOSE_REASONS } from "./protocol.ts";
import { PROMPT_IMAGE_TYPES, SENT_IMAGE_STATES } from "./prompt-attachments.ts";
import { PROMPT_SENDER_KINDS, PROMPT_SENDER_REF_KINDS, PROMPT_SENDER_RELATIONS, PROMPT_SENDER_VIAS } from "./prompt-sender.ts";
import { CAIRN_AGENT_ID_PATTERN } from "./fleet/agent-id.ts";
import { MAX_INPUT_LINE_JSON_BYTES, MAX_INPUT_LINE_ROWS } from "./input-line.ts";
import { MAX_SLASH_COMMANDS, SLASH_COMMAND_NAME_PATTERN, SLASH_COMMAND_DESCRIPTION_PATTERN } from "./slash-commands.ts";
import { machineNamePattern } from "./fleet/join.ts";
import { FLEET_NODE_ROLES } from "./fleet/registry-role.ts";
import { LIVE_PERMISSION_MODES } from "./fleet/feed-types.ts";
import { LANE_TICKET_PATTERN } from "./fleet/lane-ticket.ts";
import { CLAUDE_RESUME_PROFILE_STATUSES } from "./fleet/claude-resume.ts";
import { TERMINAL_ID_PATTERN } from "./fleet/terminal-id.ts";
// Protocol version 3 adds not-implemented and optional nodeId attribution on feed and lease events.
// Protocol version 7 carries the pane stream as render frames: full, observer geometry, and the
// reason the epoch began, plus the frame-too-large resync reason.
import { AGENT_EFFORT_LEVELS, UNRECORDED_LAUNCH_VALUE } from "./agent-effort.ts";
import { SUPPORTED_AGENT_KINDS, type SupportedAgentKind } from "./agent-kinds.ts";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "./model-balancer-ids.ts";
import { GATEWAY_KEY_FAILURE_REASONS } from "./fleet/gateway-keys.ts";
import { AGENT_REPORT_MODEL_PATTERN, MAX_AGENT_REPORT_DIAGNOSTIC_COUNT, RECORD_UNKNOWN_REASONS } from "./agent-report-values.ts";
import { MAY_START_MAX_BLOCKERS, MAY_START_MAX_LABELS } from "./tracked-work-may-start.ts";
import { AGENT_PERMISSION_MODES, LAUNCH_ROUTE_LABEL_PATTERN, RESUME_SESSION_ID_PATTERN } from "./fleet/launch-route.ts";
import { AGENT_MODEL_RESTART_OUTCOMES, AGENT_RESTART_OUTCOMES } from "./agent-restart.ts";
import { PANE_READ_COVERAGES } from "./pane-read-coverage.ts";
import { CORPUS_OPERATION_ID_PATTERN } from "./corpus-operation-id.ts";
import { DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_INBOX_MAX_UNREAD_ENTRIES, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS, HOST_INBOX_BOXES, HOST_INBOX_LIMITS } from "./director-inbox.ts";
import { MAX_USAGE_SNAPSHOT_BYTES } from "./fleet/provider-account-usage.ts";
import { AGENT_NAME_PATTERN, NAMED_ORCHESTRATOR_STATES, TRACKED_WORK_PAGE_MAX_BYTES, TRACKED_WORK_REQUEST_MAX_BYTES } from "./tracked-work-page.ts";
import { BOARD_SETTING_FIELDS, BOARD_SETTING_LIMIT, BOARD_SETTING_OPERATOR_FROM_ROUND, KEEL_TICKET_KEY, REVIEW_MISSING_LIMITS, REVIEW_TOUCHES, WAITING_FOR_BATCH_WORD } from "./tracked-work.ts";
import { REQUIRED_CHECK_ANSWERS } from "./readiness-checks.ts";
import {
  MAX_PANE_RESIZE_DIMENSION,
  MIN_PANE_RESIZE_DIMENSION,
  PINNED_SIZE_STATES,
} from "./pane-geometry.ts";

import { askLabelField, utcMillisecondTimestampField } from "./wire-fields.ts";
export { askLabelField } from "./wire-fields.ts";
import type { FieldDefinition, FieldTable, WireMessageTable } from "./wire-fields.ts";
export type { FieldDefinition, FieldTable, MessageDefinition, MessageDirection, RefinementCondition, RefinementDefinition, RefinementValue, WireMessageTable } from "./wire-fields.ts";


const modelPairFields = {
  model: { kind: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
  effort: { kind: "enum", values: AGENT_EFFORT_LEVELS, nullable: true },
} as const;

const codexSpeedField = { kind: "enum", values: CODEX_SPEEDS } as const;

/** The open switch a row and the not-back list carry. */
const agentSwitchField = {
  kind: "object",
  optional: true,
  fields: {
    id: { kind: "string", pattern: "^.+$" },
    permissionMode: { kind: "enum", values: ["default", "bypass"] },
    state: { kind: "enum", values: AGENT_SWITCH_STATES },
    reason: { kind: "enum", values: AGENT_SWITCH_REASONS, optional: true },
    detail: { kind: "string", pattern: "^.+$", optional: true },
    launch: { kind: "object", optional: true, fields: {
      to: { kind: "object", fields: modelPairFields },
      from: { kind: "object", optional: true, fields: modelPairFields },
      next: { kind: "enum", values: SWITCH_MODEL_CHOICES, optional: true },
    } },
    forRole: { kind: "literal", value: true, optional: true },
    codexSpeed: { ...codexSpeedField, optional: true },
  },
} as const;

const inputLineRowsField = {
  kind: "array", maxItems: MAX_INPUT_LINE_ROWS, maxJsonBytes: MAX_INPUT_LINE_JSON_BYTES, items: { kind: "string" },
} as const;

/** The most waiting messages one Cancel takes back. */
export const MAX_WAITING_SENDS = 32;
/** "canceled" only when the agent's record names every send; "partly" when it took back something else too. */
export const CANCEL_OUTCOMES = ["canceled", "partly", "already-received", "refused", "unknown"] as const;
export type CancelOutcome = (typeof CANCEL_OUTCOMES)[number];

const waitingSendIdsField = { kind: "array", maxItems: MAX_WAITING_SENDS, items: { kind: "string" } } as const;

const slashCommandListField = {
  kind: "array",
  maxItems: MAX_SLASH_COMMANDS,
  items: {
    kind: "object",
    fields: {
      name: { kind: "string", pattern: SLASH_COMMAND_NAME_PATTERN },
      description: { kind: "string", pattern: SLASH_COMMAND_DESCRIPTION_PATTERN },
    },
  },
} as const;
const machineSlashCommandsField = {
  kind: "object",
  optional: true,
  nullable: true,
  fields: {
    revision: { kind: "string", pattern: "^[0-9a-f]{64}$" },
    claude: slashCommandListField,
    codex: slashCommandListField,
    muse: slashCommandListField,
    gemini: { ...slashCommandListField, optional: true },
  } satisfies Readonly<Record<SupportedAgentKind | "revision", FieldTable[string]>>,
} as const;

const requiredIdentifier = { kind: "string", minLength: 1 } as const;
export const AGENT_COMPACT_CAPABILITY = "agent.compact";
export const RAIL_GROUPS_CAPABILITY = "fleet.rail-groups";
/**
 * The sidecar answers tracked-work summary and slice reads. Without it, a browser reads the full page; a lane reads no
 * tracked work, because a host that does not send it refuses every lane read.
 */
export const TRACKED_WORK_SLICES_CAPABILITY = "tracked-work.slices";
export const RAIL_GROUP_NAME_MAX_LENGTH = 40;

const railGroupsField = {
  kind: "array", items: { kind: "object", fields: {
    id: { kind: "string", minLength: 1 },
    name: { kind: "string", minLength: 1, maxLength: RAIL_GROUP_NAME_MAX_LENGTH },
    memberIds: { kind: "array", items: { kind: "string", pattern: CAIRN_AGENT_ID_PATTERN.source } },
    expanded: { kind: "boolean" },
  } },
} as const;

const requestIdField = { kind: "string", minLength: 1 } as const;
const transportDropRequestIdPattern = "^[A-Za-z0-9._-]{1,64}$";
const maxUsageRequestIdLength = 64;
const usageRequestIdPattern = `^[A-Za-z0-9._-]{1,${maxUsageRequestIdLength}}$`;
const usageRequestIdField = { kind: "string", pattern: usageRequestIdPattern } as const;
const usageRequestIdRegex = new RegExp(usageRequestIdPattern, "u");
const balancerMachineField = { kind: "object", optional: true, fields: { machine: { kind: "string", minLength: 1, optional: true } } } as const;

const pullFactField = (value: FieldDefinition): FieldDefinition => ({
  kind: "union",
  discriminator: "kind",
  variants: {
    read: { value, readAt: { kind: "string", minLength: 1 } },
    "not-read": { reason: { kind: "string", minLength: 1 } },
  },
});

const pullJudgedCheck = {
  kind: "object",
  fields: {
    name: { kind: "string", minLength: 1 },
    app: { kind: "integer", min: 1, nullable: true },
    answer: { kind: "enum", values: REQUIRED_CHECK_ANSWERS },
    reason: { kind: "string", minLength: 1, optional: true },
    checkRun: { kind: "integer", min: 1, optional: true },
    workflowRun: { kind: "integer", min: 1, optional: true },
  },
} as const satisfies FieldDefinition;
const pullJudgedCheckList: FieldTable = {
  checks: { kind: "array", items: pullJudgedCheck },
  inQueue: { kind: "literal", value: true, optional: true },
  conflictUnknown: { kind: "literal", value: true, optional: true },
  mergeCommitIncomplete: { kind: "literal", value: true, optional: true },
};

const pullRequiredField: FieldDefinition = {
  kind: "array",
  items: {
    kind: "object",
    fields: {
      name: { kind: "string", minLength: 1 },
      app: { kind: "integer", min: 1, nullable: true },
      sources: { kind: "array", items: { kind: "enum", values: ["rule", "protection"] } },
    },
  },
};

const pullChecksField: FieldDefinition = {
  kind: "union",
  discriminator: "answer",
  variants: {
    conflict: {},
    "nothing-required": { inQueue: { kind: "literal", value: true, optional: true }, conflictUnknown: { kind: "literal", value: true, optional: true } },
    failed: pullJudgedCheckList,
    "not-read": pullJudgedCheckList,
    running: pullJudgedCheckList,
    missing: pullJudgedCheckList,
    "from-queue": pullJudgedCheckList,
    skipped: pullJudgedCheckList,
    neutral: pullJudgedCheckList,
    passed: pullJudgedCheckList,
  },
};

const pullReviewField: FieldDefinition = {
  kind: "union",
  discriminator: "kind",
  variants: {
    round: {
      round: {
        kind: "object",
        fields: {
          number: { kind: "integer", min: 1 },
          result: { kind: "enum", values: ["SHIP", "HOLD", "no-result", "findings-not-recorded", "not-recorded"] },
          commit: { kind: "string", minLength: 1 },
          at: { kind: "string", minLength: 1 },
          worst: { kind: "enum", values: ["critical", "high", "medium", "low", "none", "not-recorded"] },
          touches: { kind: "array", items: { kind: "enum", values: [...REVIEW_TOUCHES, "not-recorded"] } },
          missing: { kind: "array", maxItems: REVIEW_MISSING_LIMITS.entries, items: { kind: "string", minLength: 1 }, optional: true },
          targetBranch: { kind: "string", minLength: 1, nullable: true },
          note: { kind: "string", minLength: 1, optional: true },
        },
      },
    },
    "none-for-this-commit": {
      olderCommit: { kind: "string", minLength: 1, nullable: true },
    },
  },
};

const pullTicketField: FieldDefinition = {
  kind: "union",
  discriminator: "kind",
  variants: {
    "no-stored-link": {},
    linked: {
      link: { kind: "object", fields: { key: { kind: "string", minLength: 1 }, readAt: { kind: "string", minLength: 1 } } },
      state: pullFactField({
        kind: "object",
        fields: {
          key: { kind: "string", minLength: 1 },
          title: { kind: "string", minLength: 1 },
          status: {
            kind: "object",
            fields: {
              name: { kind: "string", minLength: 1 },
              category: { kind: "enum", values: ["triage", "backlog", "unstarted", "started", "completed", "canceled"] },
            },
          },
          project: { kind: "string", minLength: 1, nullable: true },
          updatedAt: { kind: "string", minLength: 1 },
        },
      }),
      otherLinksNotRead: { kind: "string", minLength: 1, optional: true },
    },
  },
};
const balancerMachinesField = {
  kind: "object",
  optional: true,
  fields: { claude: balancerMachineField, codex: balancerMachineField, gemini: balancerMachineField } satisfies Readonly<Record<ModelBalancerId, FieldDefinition>>,
} as const;
/** Room for every balancer with the longest machine name. */
const longestEntry = { machine: "x".repeat(64) };
const emptyUsageReply = JSON.stringify({ type: "usage.snapshot", requestId: "", snapshot: "",
  balancers: { claude: longestEntry, codex: longestEntry, gemini: longestEntry } });

export const USAGE_REQUEST_DEADLINE_MS = 5_000;
export const USAGE_LIMITS_WAIT_MS = 20_000;
export const USAGE_LIMITS_POLL_MS = 1_000;
/** Shared outer timeout for commands and tools waiting on Gemini limits: one request margin plus the full limits wait. */
export const USAGE_TOTAL_DEADLINE_MS = USAGE_REQUEST_DEADLINE_MS + USAGE_LIMITS_WAIT_MS;
export const MAX_USAGE_REPLY_BYTES = 2 * MAX_USAGE_SNAPSHOT_BYTES + emptyUsageReply.length + maxUsageRequestIdLength;

const emptyTrackedWorkReply = JSON.stringify({ type: "tracked-work.page.snapshot", requestId: "", page: "" });
/** One deadline for the browser's tracked work read and the route that answers it. */
export const TRACKED_WORK_REQUEST_DEADLINE_MS = 10_000;
/** Escaping at most doubles the page's JSON inside the reply's string field. */
/** Room for the largest registration (4000 characters of words) even when every character is escaped. */
const TRACKED_WORK_REGISTRATION_MAX_LENGTH = 32_768;
export const MAX_TRACKED_WORK_REPLY_BYTES = 2 * TRACKED_WORK_PAGE_MAX_BYTES + emptyTrackedWorkReply.length + maxUsageRequestIdLength;

/** The longest term a glossary lookup carries: the inline code span's text, cut to fit. */
export const GLOSSARY_TERM_MAX_CHARS = 80;
/** The longest context a glossary lookup carries: the text of the block around the term, cut to fit. */
export const GLOSSARY_CONTEXT_MAX_CHARS = 500;
const GLOSSARY_DEFINITION_MAX_CHARS = 600;
const GLOSSARY_LINK_MAX_CHARS = 2048;
const GLOSSARY_LINK_LABEL_MAX_CHARS = 80;

export function isUsageMessageType(value: unknown): boolean {
  return value === "usage.get" || value === "usage.snapshot";
}

export function usageRequestId(value: unknown): string | undefined {
  return typeof value === "string" && usageRequestIdRegex.test(value) ? value : undefined;
}

const nodeIdField = { kind: "string", minLength: 1 } as const;
const nonEmptyStringField = { kind: "string", minLength: 1 } as const;
const fleetAgentStateField = { kind: "enum", values: ["working", "background", "idle", "in PR", WAITING_FOR_BATCH_WORD, "waiting on run", "question", "blocked",
  "starting", "running", "checking the screen", "input unknown, screen not read", "input unknown", "activity unknown"], nullable: true } as const;
const optionalTextField = { ...nonEmptyStringField, optional: true } as const;
const decisionMergeText = { ...optionalTextField, pattern: `^[\\s\\S]{0,${DESIGN_DECISION_MAX_WORDS_CHARS}}$` } as const;
const mergeRunFields = { machine: nonEmptyStringField, runId: nonEmptyStringField, commit: nonEmptyStringField } as const;
const mergeFindingFields = {
  commit: nonEmptyStringField, round: nonEmptyStringField, id: nonEmptyStringField, summary: nonEmptyStringField,
  critical: { kind: "boolean", optional: true },
  touches: { kind: "array", items: { kind: "enum", values: REVIEW_TOUCHES }, optional: true },
  ticket: optionalTextField, ground: optionalTextField,
} as const;
const requiredReviewField = { kind: "enum", values: ["none", "quick", "full"] } as const;
const achievedReviewField = { kind: "enum", values: ["neither", "quick", "full"] } as const;
const reviewShortfallFields = {
  repository: nonEmptyStringField, pr: { kind: "integer", min: 1 }, head: nonEmptyStringField,
  targetBranch: nonEmptyStringField, mergeBase: nonEmptyStringField, required: requiredReviewField,
  achieved: { ...achievedReviewField, nullable: true },
  deficits: { kind: "array", items: nonEmptyStringField },
} as const;
const pullMayMergeField = {
  kind: "object",
  fields: {
    answer: { kind: "enum", values: ["may-merge", "waits"] },
    ruleVersion: { kind: "integer", min: 1 },
    decisionsHash: optionalTextField,
    factsAt: nonEmptyStringField,
    watchingOnly: { kind: "literal", value: true },
    note: nonEmptyStringField,
    reviewNeed: { kind: "object", optional: true, fields: {
      status: { kind: "enum", values: ["answered", "calculating", "could-not-decide"] },
      required: requiredReviewField,
      reasons: { kind: "array", items: nonEmptyStringField },
      achieved: { ...achievedReviewField, optional: true },
      creditedBasis: optionalTextField,
    } },
    reasons: { kind: "array", items: { kind: "object", refinements: [
      ...["decisionId", "line", "evidenceHash", "decisionWords", "decisionDate"].map((field) => ({
        kind: "field-nullability", field, when: { field: "kind", operator: "equals", value: "design-decision" }, requirement: "non-null",
      } as const)),
      { kind: "field-nullability", field: "cause", when: { field: "kind", operator: "equals", value: "design-decision-not-read" }, requirement: "non-null" },
    ], fields: {
      kind: { kind: "enum", values: ["conflict", "mergeable-unknown", "required-checks-not-read", "checks-not-read", "in-merge-queue", "required-check", "review", "serious-findings", "repair-check", "review-size", "pr-size", "pr-size-not-read", "readiness", "design-decision", "design-decision-not-read"] },
      missing: nonEmptyStringField,
      owner: { kind: "enum", values: ["pull-request-agent", "orchestrator", "github-ci"] },
      decisionId: optionalTextField, line: decisionMergeText, evidenceHash: optionalTextField,
      decisionWords: { kind: "string", optional: true, pattern: decisionMergeText.pattern },
      decisionDate: optionalTextField, chose: decisionMergeText, proposal: decisionMergeText, cause: decisionMergeText,
      check: { ...pullJudgedCheck, optional: true },
      reviewState: { kind: "enum", values: ["held", "findings-not-recorded", "not-recorded", "no-result", "not-read"], optional: true },
      reviewed: optionalTextField,
      shortfall: { kind: "object", optional: true, fields: reviewShortfallFields },
      prSize: { kind: "object", optional: true, fields: { lines: { kind: "integer", min: 0 }, limit: { kind: "integer", min: 1 } } },
      findings: { kind: "array", items: { kind: "object", fields: mergeFindingFields }, optional: true },
      openHolds: { kind: "array", items: { kind: "object", fields: { ...mergeRunFields, reviewer: nonEmptyStringField } }, optional: true },
      unrecordedRuns: { kind: "array", items: { kind: "object", fields: mergeRunFields }, optional: true },
      repair: { kind: "object", optional: true, fields: {
        result: { kind: "enum", values: ["pass", "fail", "not-checked", "not-read", "not-needed"] },
        cause: optionalTextField, pr: { kind: "integer", min: 1 }, head: nonEmptyStringField,
        targetBranch: nonEmptyStringField, reviewDigest: optionalTextField,
      } },
    } } },
    declaredWrong: { kind: "array", items: { kind: "object", fields: {
      ...mergeFindingFields, by: { ...nonEmptyStringField, nullable: true }, reason: nonEmptyStringField,
    } } },
    declinedHolds: { kind: "array", items: { kind: "object", fields: {
      ...mergeRunFields, reviewer: nonEmptyStringField, reason: nonEmptyStringField, recordedBy: optionalTextField,
    } } },
  },
} as const satisfies FieldDefinition;
const openPullRequestsField = {
  kind: "object", optional: true, fields: {
    lastGoodAt: { ...nonEmptyStringField, nullable: true },
    failure: { ...nonEmptyStringField, nullable: true },
    pulls: { kind: "array", items: { kind: "object", fields: {
      number: { kind: "integer", min: 1 }, head: nonEmptyStringField, base: nonEmptyStringField,
      changedAt: nonEmptyStringField, bundle: { kind: "boolean" }, mayMerge: { ...pullMayMergeField, optional: true },
    } } },
  },
} as const satisfies FieldDefinition;
// One shape both ways, so the move program sends the busy entries back untouched.
const gatewayMoveAgentFields = {
  machine: nonEmptyStringField,
  agentId: nonEmptyStringField,
  name: nonEmptyStringField,
  kind: nonEmptyStringField,
  sessionId: { ...nonEmptyStringField, optional: true },
  state: { kind: "enum", values: ["working", "blocked", "unknown"], optional: true },
  route: { kind: "enum", values: ["gateway", "not-known"], optional: true },
} as const;
const terminalIdField = { kind: "string", pattern: TERMINAL_ID_PATTERN.source } as const;
/** A recorded terminal; the pane names are absent until its open is confirmed. */
const terminalRowFields = {
  id: terminalIdField,
  nodeId: nodeIdField,
  folder: nonEmptyStringField,
  label: { kind: "string" },
  openedAt: { kind: "integer", min: 0 },
  state: { kind: "enum", values: ["pending", "open"] },
  paneId: { ...nonEmptyStringField, optional: true },
  terminalId: { ...nonEmptyStringField, optional: true },
} as const;

const rulingOffsetField = { kind: "integer", min: 1 } as const;
const rulingRevisionField = { kind: "integer", min: 0 } as const;
const rulingRevisionFields: FieldTable = { storeId: nonEmptyStringField, revision: rulingRevisionField };
const rulingWordsFields: FieldTable = {
  words: nonEmptyStringField,
  at: nonEmptyStringField,
  session: nonEmptyStringField,
};
const rulingScopeField = { kind: "array", items: nonEmptyStringField, minItems: 1 } as const;
const rulingConfirmedField = { kind: "object", optional: true, fields: {
  ...rulingWordsFields, card: { kind: "string", pattern: "^[0-9a-f]{16}$" },
} } as const;
const rulingEntryField = {
  kind: "object",
  fields: {
    id: nonEmptyStringField,
    kind: { kind: "enum", values: ["temporary", "standing", "work-bound"] },
    rule: nonEmptyStringField,
    raw: { kind: "object", fields: {
      ...rulingWordsFields,
      words: { ...nonEmptyStringField, optional: true },
      option: { ...nonEmptyStringField, optional: true },
      session: { ...nonEmptyStringField, nullable: true },
    } },
    until: { ...nonEmptyStringField, optional: true },
    work: { kind: "array", items: nonEmptyStringField, optional: true },
    setAt: nonEmptyStringField,
    setBy: nonEmptyStringField,
    unavailable: { kind: "array", items: nonEmptyStringField, optional: true },
    scope: { ...rulingScopeField, optional: true },
    clearedAt: { ...nonEmptyStringField, optional: true },
    clearedReason: { ...nonEmptyStringField, optional: true },
    confirmed: rulingConfirmedField,
    earlierScopes: { kind: "array", optional: true, items: { kind: "object", fields: {
      scope: { ...rulingScopeField, optional: true },
      confirmed: { ...rulingConfirmedField, optional: false },
    } } },
    retired: { kind: "object", optional: true, fields: rulingWordsFields },
    legacy: { kind: "literal", value: true, optional: true },
  },
} satisfies FieldDefinition;
const rulingOriginField = { kind: "object", fields: {
  machine: nonEmptyStringField, receivedAt: nonEmptyStringField,
} } satisfies FieldDefinition;

/** The posting agent's checked owner/repo when it posted. Absent when the host had none. */
const postedRepositoryField = { ...nonEmptyStringField, optional: true } as const;
export const OPERATOR_ASKS_PATH = "/operator-asks";
const askIdField = { kind: "string", pattern: ASK_ID_PATTERN } as const;
const askTextField = { kind: "string", pattern: `^(?=[\\s\\S]{1,${ASK_TEXT_MAX_CHARS}}$)[\\s\\S]*\\S[\\s\\S]*$` } as const;
const receiptSourceField = { kind: "union", discriminator: "kind", variants: {
  message: { id: nonEmptyStringField, machine: nonEmptyStringField },
  ask: { id: nonEmptyStringField },
  none: { reason: nonEmptyStringField, conversation: nonEmptyStringField },
} } as const;
const receiptCheckFields: FieldTable = {
  result: { kind: "enum", values: DESIGN_DECISION_CHECKS },
  how: { kind: "enum", values: RECEIPT_WORDS_FOUND, optional: true },
  reason: { kind: "enum", values: RECEIPT_UNREAD_REASONS, optional: true },
  text: { ...nonEmptyStringField, optional: true },
  textLength: { kind: "integer", min: 1, optional: true },
  question: { ...nonEmptyStringField, optional: true },
  questionLength: { kind: "integer", min: 1, optional: true },
};
const rulingSourceField = { ...receiptSourceField, optional: true } as const;
/** `words` are those of a clear, which the entry has no place for. */
const rulingCheckFields: FieldTable = { ...receiptCheckFields, words: { ...nonEmptyStringField, optional: true } };
const rulingReceiptsField = { kind: "object", optional: true, fields: {
  raw: { kind: "object", fields: rulingCheckFields },
  confirmed: { kind: "object", optional: true, fields: rulingCheckFields },
  ended: { kind: "object", optional: true, fields: rulingCheckFields },
  earlier: { kind: "array", items: { kind: "object", fields: rulingCheckFields } },
} } satisfies FieldDefinition;
const designDecisionViewFields: FieldTable = {
  id: askIdField,
  // Empty when the operator chose an option and typed nothing.
  words: { kind: "string" },
  chose: { ...nonEmptyStringField, optional: true },
  proposal: { ...nonEmptyStringField, optional: true },
  replaces: { ...askIdField, optional: true },
  question: { ...askIdField, optional: true },
  saidAt: nonEmptyStringField,
  receipt: receiptSourceField,
  covers: nonEmptyStringField,
  proof: nonEmptyStringField,
  tickets: { kind: "array", items: { kind: "object", fields: {
    key: nonEmptyStringField, state: { kind: "enum", values: DESIGN_DECISION_TICKET_STATES },
  } } },
  check: { kind: "object", fields: { ...receiptCheckFields, at: { ...nonEmptyStringField, optional: true } } },
  nobodyBuilds: { kind: "boolean" },
  writtenBy: { ...nonEmptyStringField, optional: true },
  node: nonEmptyStringField,
  writtenAt: nonEmptyStringField,
};

// The operator has to see what runs. The set is what is allowed, because a forbidden list always misses one more
// character. Of the allowed classes, only what draws nothing is taken out again.
const askCommandCharacters = "(?=.*\\S)(?:(?![\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc])[\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ])+$";
const askCommandLineField = (longest?: number) =>
  ({ kind: "string", pattern: `^${longest === undefined ? "" : `(?=.{1,${longest}}$)`}${askCommandCharacters}` }) as const;
/** The one command an ask offers the operator to run. */
const askCommandField = { kind: "object", optional: true, fields: {
  nodeId: askCommandLineField(120), folder: askCommandLineField(1024), text: askCommandLineField(),
} } as const;
/** The latest click on an ask's command. It holds no command and no output. */
const askRunFields = {
  id: askIdField, state: { kind: "enum", values: ["opening", "sending", "running", "exited", "ended", "not-started"] },
  exitCode: { kind: "integer", optional: true }, note: { ...nonEmptyStringField, optional: true },
  // For an operator only.
  terminalId: { ...askIdField, optional: true },
} as const;
/** A machine's latest update, for an operator only: the run of an ask, and the builds that settle it. */
const machineUpdateRunFields = {
  ...askRunFields, nodeId: requiredIdentifier, wantedBuild: nonEmptyStringField,
  // What the machine said about itself after the click.
  reportedBuild: { ...nonEmptyStringField, optional: true },
  // Service readiness after the click. Older saved runs may still carry a failed fault, code, and reason.
  check: { kind: "object", optional: true, fields: {
    state: { kind: "enum", values: ["checking", "passed", "failed"] },
    fault: { kind: "enum", values: ["build", "outside", "uncertain"], optional: true },
    code: { ...nonEmptyStringField, optional: true }, reason: { ...nonEmptyStringField, optional: true },
  } },
} as const;
const askOptionsField = { kind: "array", maxItems: 12, items: askLabelField } as const;
/** The Linear key an ask is about, uppercased; the tracked work page joins it to its ticket. */
const askTicketField = { kind: "string", pattern: `^(?=.{1,64}$)${KEEL_TICKET_KEY.source.slice(1)}`, optional: true } as const;
const reviewRoundFields = {
  repository: { kind: "string", pattern: "^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}/[a-z0-9_.-]{1,100}$" },
  pr: { kind: "integer", min: 1, max: Number.MAX_SAFE_INTEGER },
  round: { kind: "integer", min: 2, max: Number.MAX_SAFE_INTEGER },
  checkpoint: { kind: "integer", min: 0, max: 8.64e15 },
} as const;
const reviewAnswersField = { kind: "array", minItems: 3, maxItems: 3, items: askTextField, optional: true } as const;
const askSummaryFields = {
  id: askIdField, crew: askLabelField, title: askLabelField, createdAt: nonEmptyStringField, machine: nonEmptyStringField,
  status: { kind: "enum", values: ["open", "answered", "withdrawn"] },
} as const;
const askDeliveryFields = {
  delivery: { kind: "enum", values: ["sending", "delivered", "not-delivered", "unconfirmed"], optional: true },
  deliveryPane: { ...nonEmptyStringField, optional: true },
  deliveryAgent: { ...nonEmptyStringField, optional: true },
  deliveryReason: { ...nonEmptyStringField, optional: true },
  deliveryCheckedAt: { ...nonEmptyStringField, optional: true },
  retryableDelivery: { kind: "boolean", optional: true },
  // Set when the answer was held back because the agent's input line holds text.
  deliveryInputLine: {
    kind: "object", optional: true,
    // The conversation that refused: Clear line is offered only while the pane still holds it.
    fields: { rows: { ...inputLineRowsField, optional: true }, tooLong: { kind: "literal", value: true, optional: true }, unread: { kind: "literal", value: true, optional: true },
      clearable: { kind: "literal", value: false, optional: true },
      sessionId: { ...nonEmptyStringField, optional: true }, occurrenceId: { ...nonEmptyStringField, optional: true } },
  },
} as const;
export const OPERATOR_ANSWERS_PATH = "/operator-answers";
const answerSummaryFields = {
  id: askIdField, crew: askLabelField, title: askLabelField, createdAt: nonEmptyStringField, machine: nonEmptyStringField,
  question: { kind: "string", pattern: "^(?=[\\s\\S]{1,1000}$)[\\s\\S]*\\S[\\s\\S]*$" },
  readAt: { ...nonEmptyStringField, nullable: true },
} as const;
const corpusOperationIdField = { kind: "string", pattern: CORPUS_OPERATION_ID_PATTERN, optional: true } as const;
const epochField = { kind: "integer", min: 1 } as const;
const sequenceField = { kind: "integer", min: 0 } as const;
const base64BytesField = { kind: "base64" } as const;
const parentAgentIdField = { kind: "string", minLength: 1, nullable: true } as const;
const parentLabelField = { kind: "string", minLength: 1, optional: true } as const;
// Assignments use stable identities qualified by machine; legacy entries retain their name or
// unresolved terminal ID. An absent reference means a legacy frame.
const parentRefField = {
  kind: "object",
  optional: true,
  fields: {
    kind: { kind: "enum", values: ["name", "id", "cairn", "session"] },
    node: { kind: "string", minLength: 1 },
    value: { kind: "string", minLength: 1 },
  },
} as const;
const directorRefField = { ...parentRefField, optional: false, fields: {
  ...parentRefField.fields, kind: { kind: "enum", values: ["cairn", "session"] },
} } as const;
const directorDesignationField = { kind: "object", nullable: true, fields: {
  ref: directorRefField, label: { ...nonEmptyStringField, nullable: true }, updatedAt: nonEmptyStringField,
} } as const;
const agentRoleField = { kind: "enum", values: AGENT_ROLES, optional: true } as const;
const requiredAgentRoleField = { kind: "enum", values: AGENT_ROLES } as const;
const promptSenderRefField = {
  kind: "object", optional: true,
  fields: { kind: { kind: "enum", values: PROMPT_SENDER_REF_KINDS }, value: nonEmptyStringField },
} as const;
const transcriptSenderField = {
  kind: "object", optional: true,
  fields: {
    kind: { kind: "enum", values: PROMPT_SENDER_KINDS },
    relation: { kind: "enum", values: PROMPT_SENDER_RELATIONS, optional: true },
    name: { ...nonEmptyStringField, optional: true },
    machine: { ...nodeIdField, optional: true },
    via: { kind: "enum", values: PROMPT_SENDER_VIAS, optional: true },
  },
} as const;
// The images the operator sent with this prompt, named only to the operator; the bytes come from SENT_IMAGE_PATH_PREFIX.
const sentImagesField = {
  kind: "array", optional: true,
  items: {
    kind: "object",
    fields: {
      id: nonEmptyStringField,
      type: { kind: "enum", values: PROMPT_IMAGE_TYPES },
      sizeBytes: { kind: "integer", min: 1 },
      state: { kind: "enum", values: SENT_IMAGE_STATES },
    },
  },
} as const;
const promptAttachmentsField = {
  kind: "array", optional: true, minItems: 1,
  items: { kind: "object", fields: { data: nonEmptyStringField } },
} as const;
// The operator's own web sends that this prompt's record holds, each checked against its saved delivery; named only to the operator.
const operatorSendsField = { kind: "array", optional: true, items: nonEmptyStringField } as const;
const agentRoleEntryField = {
  kind: "object",
  fields: {
    ref: directorRefField, role: requiredAgentRoleField, updatedAt: nonEmptyStringField,
    // Absent means the operator set it.
    setByDirector: { kind: "object", optional: true, fields: { ref: directorRefField, name: { ...nonEmptyStringField, nullable: true } } },
  },
} as const;
const agentKindField = { kind: "enum", values: SUPPORTED_AGENT_KINDS, optional: true } as const;
const changingObservationSource = { kind: "enum", values: ["live", "at-start", "unconfirmed"] } as const;
const reportDiagnosticCount = { kind: "integer", min: 0, max: MAX_AGENT_REPORT_DIAGNOSTIC_COUNT } as const;
// What the spawn asked for, reported back. Omitted means a sidecar older than CAI-1879; the
// literal "unknown" means this sidecar holds no record. The two must stay distinguishable.
const spawnEffortField = { kind: "enum", values: AGENT_EFFORT_LEVELS, optional: true } as const;
const permissionModeField = { kind: "enum", values: AGENT_PERMISSION_MODES } as const;
const reportedHarnessField = { kind: "string", minLength: 1, optional: true } as const;
const reportedModelField = { kind: "string", minLength: 1, optional: true } as const;
const reportedEffortField = {
  kind: "enum",
  values: [...AGENT_EFFORT_LEVELS, UNRECORDED_LAUNCH_VALUE],
  optional: true,
} as const;
// Where model and effort came from: the spawn request this sidecar recorded, the pane's launch
// argv as the connector read it, or neither.
const launchSourceField = {
  kind: "enum",
  values: ["requested", "observed", "unknown"],
  optional: true,
} as const;
const questionIdField = { kind: "string", minLength: 1, nullable: true } as const;
const nullableIdentifier = { kind: "string", minLength: 1, nullable: true } as const;
// Minted by the sidecar per observed launch; equal values mean the same launch; two different
// values do not prove two launches, because a feed reset re-mints ids for live occupants.
const occurrenceIdField = { kind: "string", minLength: 1 } as const;
// Names the pane a session-keyed write goes to, because two panes can resume one session (CAI-2431).
const targetOccurrenceIdField = { ...occurrenceIdField, optional: true } as const;
// A session change the feed saw directly in one pane: the same terminal, pane, name and agent kind
// listed in two consecutive rosters with no absence between them (CAI-2219). The departing launch
// names its successor, and the successor names the launch it replaced so a replay can still find
// the chain. A successor that has no session yet is named by its occurrence alone.
const replacedByField = {
  kind: "object",
  optional: true,
  fields: {
    occurrenceId: occurrenceIdField,
    sessionId: { ...requiredIdentifier, optional: true },
  },
} as const;
const replacesField = {
  kind: "object",
  optional: true,
  fields: {
    occurrenceId: occurrenceIdField,
    sessionId: requiredIdentifier,
  },
} as const;
const versionRangeField = {
  kind: "object",
  fields: {
    min: { kind: "integer", min: 1 },
    max: { kind: "integer", min: 1 },
  },
  refinements: [
    { kind: "field-order", lowerField: "min", upperField: "max" },
  ],
} as const;
const capabilitiesField = {
  kind: "array",
  items: { kind: "string" },
} as const;
const launchModelListField = {
  kind: "array",
  items: { kind: "string", minLength: 1 },
  minItems: 1,
  optional: true,
} as const;
// Per agent kind, from that machine's connector: codex from its own catalog, claude produced by
// the connector (documented aliases plus built-in names) because Claude Code lists none. A kind
// that could not be produced is absent, and the browser offers its built-in table for that kind.
const launchModelsField = {
  kind: "object",
  fields: {
    claude: launchModelListField,
    codex: launchModelListField,
    muse: launchModelListField,
    gemini: launchModelListField,
  } satisfies Readonly<Record<SupportedAgentKind, FieldTable[string]>>,
  optional: true,
} as const;
const geminiRouteModelsField = {
  kind: "object",
  fields: {
    gateway: launchModelListField,
    "own-login": launchModelListField,
  },
  optional: true,
} as const;
const codexModelEffortsField = {
  kind: "array",
  items: {
    kind: "object",
    fields: {
      model: { kind: "string", minLength: 1 },
      efforts: { kind: "array", items: { kind: "enum", values: AGENT_EFFORT_LEVELS }, minItems: 1 },
    },
  },
  optional: true,
} as const;
// Reason codes stay strings, as on the uplink, so a newer connector's code still reaches the page.
const managedRouteField = {
  kind: "object",
  fields: {
    label: { kind: "string", pattern: LAUNCH_ROUTE_LABEL_PATTERN.source },
    revision: { kind: "string", pattern: "^[0-9a-f]{64}$" },
    native: { kind: "enum", values: ["muse", "gemini"], optional: true },
  },
} as const;
const managedStartId = { kind: "string", pattern: RESUME_SESSION_ID_PATTERN.source } as const;
const startReleaseToken = { kind: "string", pattern: "^[\\s\\S]{1,81}$", optional: true } as const;
// The paid key's name in Settings. Only the operator's page sends it; the relay has no field.
const paidKeyField = { kind: "string", pattern: "^[a-z0-9-]{1,32}$", optional: true } as const;
/** The ticket a web start names, which becomes the lane's ticket. The host drops one `lane start --ticket` would not take. */
const startTicketField = { kind: "string", optional: true } as const;
const managedOfferField = {
  kind: "object",
  fields: { nodeId: nodeIdField, startId: managedStartId, kind: requiredIdentifier, route: managedRouteField, paidKey: paidKeyField },
} as const;
const placementFields = {
  version: { kind: "literal", value: "1" },
  startId: managedStartId,
  confirmation: { ...managedOfferField, optional: true },
} as const;
const managedPlacementField = {
  kind: "union",
  discriminator: "mode",
  variants: {
    automatic: placementFields,
    explicit: { ...placementFields, nodeId: nodeIdField },
  },
} as const;
const spawnLaunchFields = {
  name: requiredIdentifier,
  kind: requiredIdentifier,
  workingDirectory: requiredIdentifier,
  parentAgentId: parentAgentIdField,
  // Absent means the selected parent is on the machine being spawned onto.
  parentNodeId: { ...nodeIdField, optional: true },
  // Absent means the harness default, which is the launch with no flag.
  model: { kind: "string", minLength: 1, optional: true },
  effort: spawnEffortField,
  // Absent means default, so callers that predate the field keep their meaning (CAI-2458).
  permissionMode: { ...permissionModeField, optional: true },
  // The past conversation to continue; absent starts a new one (CAI-2460).
  resumeSessionId: { kind: "string", pattern: RESUME_SESSION_ID_PATTERN.source, optional: true },
  // The host closes the lane once its completion report reached its parent; absent is an ordinary lane.
  oneShot: { kind: "boolean", optional: true },
  // The operator starts this agent as an orchestrator; absent is a lane.
  orchestrator: { kind: "literal", value: true, optional: true },
  // Set by a saved-setup start: the host numbers a name already in use instead of refusing it.
  numberTakenName: { kind: "boolean", optional: true },
} as const;
const launchRouteField = {
  kind: "union",
  discriminator: "route",
  optional: true,
  variants: {
    none: {},
    configured: { label: nonEmptyStringField },
    unusable: { reason: nonEmptyStringField },
  },
} as const;
// Per agent kind, the route the machine's connector reported (CAI-2048); browser protocol 22.
const launchRoutesField = {
  kind: "object",
  fields: {
    claude: launchRouteField,
    codex: launchRouteField,
    muse: launchRouteField,
    gemini: launchRouteField,
  } satisfies Readonly<Record<SupportedAgentKind, FieldTable[string]>>,
  optional: true,
} as const;
const launchEnvironmentField = {
  kind: "object",
  fields: {
    anthropicApiKey: {
      kind: "union",
      discriminator: "status",
      variants: {
        present: {},
        absent: {},
        "could-not-check": { reason: nonEmptyStringField },
      },
    },
    observedAgeMilliseconds: { kind: "integer", min: 0, optional: true },
  },
  optional: true,
} as const;
const fleetSettingsField = {
  kind: "object",
  fields: {
    family: { kind: "literal", value: "models" },
    appliedVersion: { kind: "string", minLength: 1, nullable: true },
    pinned: { kind: "array", items: { kind: "string", minLength: 1 } },
    recordState: { kind: "enum", values: ["present", "absent", "unreadable", "malformed", "failed"] },
    freshness: { kind: "enum", values: ["current", "stale"] },
    error: { kind: "enum", values: ["file-missing", "file-incomplete", "file-unreadable", "file-malformed", "record-unreadable", "record-malformed", "record-foreign", "apply-failed", "observation-failed"], optional: true },
  },
  optional: true,
} as const;
// A machine's harness versions and the host's judgement of them (CAI-2440). Reason codes stay
// strings so a newer sidecar's code still reaches the page; an older page strips the whole key.
function harnessReadingField(value: FieldTable) {
  return {
    kind: "union",
    discriminator: "status",
    variants: { read: { value: { kind: "object", fields: value } }, unknown: { reason: nonEmptyStringField } },
  } as const;
}
const harnessGenerationField = { kind: "integer", min: 0, nullable: true } as const;
const harnessAgentConfigFields = {
  result: { kind: "enum", values: ["success", "failed"] },
  commit: { kind: "string", pattern: "^[0-9a-f]{40}$", nullable: true },
  time: nonEmptyStringField,
  reason: { kind: "string", pattern: `^[\\s\\S]{0,${AGENT_CONFIG_REASON_MAX}}$` },
  skipped: { kind: "array", optional: true, items: nonEmptyStringField },
} as const;
const harnessVersionFields = { version: nonEmptyStringField } as const;
// A CLI reading carries its source, primary path and the other copies found beside the reading.
const harnessCliExtraFields = {
  source: { kind: "enum", values: ["pane", "service"], optional: true },
  path: { ...nonEmptyStringField, optional: true },
  alternates: {
    kind: "array",
    optional: true,
    items: {
      kind: "object",
      fields: {
        path: nonEmptyStringField,
        origin: { kind: "enum", values: ["pane", "service", "both"] },
        version: harnessReadingField(harnessVersionFields),
      },
    },
  },
  alternatesTruncated: { kind: "object", optional: true, fields: { total: { kind: "integer", min: 0 } } },
} as const;
const harnessCliReadingField = {
  kind: "union",
  discriminator: "status",
  variants: {
    read: { value: { kind: "object", fields: harnessVersionFields }, ...harnessCliExtraFields },
    unknown: { reason: nonEmptyStringField, ...harnessCliExtraFields },
  },
} as const;
const harnessRouteReadingField = {
  kind: "union",
  discriminator: "status",
  variants: {
    read: {
      value: {
        kind: "union",
        discriminator: "kind",
        variants: {
          endpoint: { host: nonEmptyStringField, port: { kind: "integer", min: 1, max: 65_535 } },
          "not-set": {},
        },
      },
    },
    unknown: { reason: nonEmptyStringField },
  },
} as const;
const harnessDriftEntryField = {
  kind: "object",
  fields: {
    state: { kind: "enum", values: ["current", "behind", "ahead", "differs", "unknown", "failed"] },
    reason: { ...nonEmptyStringField, optional: true },
  },
} as const;
const harnessField = {
  kind: "object",
  optional: true,
  fields: {
    report: {
      kind: "object",
      nullable: true,
      fields: {
        cairn: harnessReadingField({ version: nonEmptyStringField, build: nonEmptyStringField, generation: harnessGenerationField }),
        agentConfig: harnessReadingField(harnessAgentConfigFields),
        claudeCode: harnessCliReadingField,
        codex: harnessCliReadingField,
        muse: { ...harnessCliReadingField, optional: true },
        agy: { ...harnessCliReadingField, optional: true },
        routing: { kind: "object", fields: { claude: harnessRouteReadingField, codex: harnessRouteReadingField } },
      },
    },
    freshness: { kind: "enum", values: ["current", "stale"] },
    drift: {
      kind: "object",
      fields: {
        cairn: harnessDriftEntryField,
        agentConfig: harnessDriftEntryField,
        claudeCode: harnessDriftEntryField,
        codex: harnessDriftEntryField,
      },
    },
  },
} as const;
const killReportProcessField = {
  kind: "object",
  fields: {
    pid: { kind: "integer", min: 0 },
    basename: { kind: "string", minLength: 1 },
    label: {
      kind: "enum",
      values: ["agent", "launcher", "started-by-agent", "other-process-in-pane", "relationship-unknown"],
    },
  },
} as const;
const releaseSideField = {
  kind: "object",
  fields: {
    protocolVersion: { kind: "integer", min: 0 },
    // A commit, or one of the explicit unknown, not-reported and unreadable values.
    build: { kind: "string", minLength: 1 },
  },
} as const;
// Both sides of a refused connector hello: what the machine's connector speaks and what this plane
// accepts. Present exactly when the machine is unavailable as a version mismatch.
const versionMismatchField = {
  kind: "object",
  optional: true,
  fields: {
    connector: releaseSideField,
    plane: releaseSideField,
  },
} as const;
const actionCapabilitiesField = {
  kind: "array",
  items: {
    kind: "enum",
    values: [
      "workspace.create",
      "agent.start",
      "pane.occupancy",
      "pane.readiness",
      "pane.input",
      "agent.prompt",
      "pane.keys",
      "pane.close",
      "directory.list",
      "directory.resolve",
      "cancel",
      "pane.read",
      "corpus.write",
      "pane.resize",
      "agent.forget",
      "corpus.inbox",
      "corpus.promote",
      "corpus.discard",
      "pane.processes",
      "process.status",
      "transcript.read",
      "transcript.item.read",
      "agent.rename",
      "agent.parent.set",
      "agent.ticket.set",
      "agent.sessions.list",
      "agent.sessions.tokens",
      "agent.restarts",
      "agent.switch",
      "agent.settings.read",
      "agent.paid-model.read",
      "agent.command.proof",
      "agent.compact.proof",
      "gateway.key.issue",
      "gateway.key.store",
      "gateway.keys.reconcile",
      "balancer.accounts",
      "balancer.gatewayEndpoints",
      "balancer.providerKeys",
      "terminal.run",
      "terminal.run.read",
    ],
  },
  optional: true,
} as const;
const paneGeometryField = {
  kind: "object",
  fields: {
    width: { kind: "integer", min: 1 },
    height: { kind: "integer", min: 1 },
  },
} as const;
// The request's own bounds come from the config module, unlike the render geometry above, whose
// floor of 1 is all a frame needs. A resize reaches a real pty, so its ceiling is the daemon's u16.
const paneResizeGeometryField = {
  kind: "object",
  fields: {
    width: { kind: "integer", min: MIN_PANE_RESIZE_DIMENSION, max: MAX_PANE_RESIZE_DIMENSION },
    height: { kind: "integer", min: MIN_PANE_RESIZE_DIMENSION, max: MAX_PANE_RESIZE_DIMENSION },
  },
} as const;
const paneEpochReasonField = {
  kind: "enum",
  values: ["resubscribe", "resize", "overflow", "frame-too-large"],
} as const;
const paneFrameFullField = { kind: "boolean" } as const;
const corpusDocumentEntryField = {
  kind: "object",
  fields: {
    relativePath: nonEmptyStringField,
    title: nonEmptyStringField,
    kind: nonEmptyStringField,
    modifiedAt: nonEmptyStringField,
  },
} as const;
const corpusPrefixEntryField = {
  kind: "object",
  fields: {
    relativePath: nonEmptyStringField,
    documentCount: { kind: "integer", min: 0 },
    countComplete: { kind: "boolean" },
  },
} as const;
const corpusCursorField = { kind: "string", minLength: 1 } as const;
const corpusPageLimitField = { kind: "integer", min: 1, max: 500 } as const;
const corpusCommitGraphLabels = ["equal", "ahead", "behind", "diverged"] as const;
const corpusCommitCheckFailures = [
  "remote-unreachable",
  "remote-timeout",
  "remote-main-missing",
  "remote-tip-not-local",
  "history-failed",
] as const;
const corpusCommitCheckField = {
  kind: "enum",
  values: [...corpusCommitGraphLabels, ...corpusCommitCheckFailures],
} as const;
const corpusCommitGraphField = { kind: "enum", values: corpusCommitGraphLabels } as const;
const countField = { kind: "integer", min: 0 } as const;
const nullableCountField = { kind: "integer", min: 0, nullable: true } as const;
const durationField = { kind: "integer", min: 0 } as const;

const boardProjectsField = { kind: "array", items: nonEmptyStringField } as const;
const workflowOverrideField = { kind: "schema", module: "../tracked-work.ts", schema: "workflowOverrideSchema", type: "WorkflowOverride", nullable: true } as const;
// No bounds here, so a bad value gets its named refusal, after the sender check.
const boardSettingChangeFields = {
  projects: { ...boardProjectsField, optional: true },
  limit: { kind: "integer", optional: true },
  operatorFromRound: { kind: "integer", optional: true },
} as const;
const storedBoardSettingFields = {
  /** 0 is the first setting, which no change made. Null when the setting could not be read. */
  sequence: { kind: "integer", min: 0, nullable: true },
  /** The projects as they were written, before the limit. */
  listed: boardProjectsField,
  limit: { kind: "integer", min: BOARD_SETTING_LIMIT.min, max: BOARD_SETTING_LIMIT.max },
  operatorFromRound: { kind: "integer", min: BOARD_SETTING_OPERATOR_FROM_ROUND.min, max: BOARD_SETTING_OPERATOR_FROM_ROUND.max },
  /** The fields that could not be read, each shown with its fallback. */
  unreadable: { kind: "array", items: { kind: "enum", values: BOARD_SETTING_FIELDS } },
  setAt: { ...nonEmptyStringField, nullable: true },
  setBy: { kind: "union", discriminator: "kind", nullable: true, variants: { director: { name: { ...nonEmptyStringField, nullable: true } }, "host-command": {} } },
} as const;
const boardSettingField = { kind: "object", fields: {
  ...storedBoardSettingFields,
  /** The listed projects within the limit that are tracked, in order. */
  projects: boardProjectsField,
  /** The listed projects within the limit that are no longer tracked. */
  skipped: boardProjectsField,
  previous: { kind: "object", nullable: true, fields: storedBoardSettingFields },
} } as const;

const directorInboxReportBody: FieldDefinition = {
  kind: "schema", module: "../director-inbox.ts", schema: "directorInboxReportSchema", type: "DirectorReport",
};
const directorInboxEntryBody: FieldDefinition = {
  kind: "schema", module: "../director-inbox.ts", schema: "directorInboxEntryBodySchema", type: "DirectorEntryBody",
};
const directorInboxStatusBody: FieldDefinition = {
  kind: "schema", module: "../director-inbox.ts", schema: "directorInboxStatusSchema", type: "DirectorStatus",
};
const directorInboxEntry: FieldDefinition = {
  kind: "object",
  fields: {
    id: askIdField,
    sender: directorRefField,
    director: directorRefField,
    postedAt: utcMillisecondTimestampField,
    body: directorInboxEntryBody,
    acknowledgedAt: { ...utcMillisecondTimestampField, nullable: true },
    askId: { ...askIdField, nullable: true },
    readAt: { ...utcMillisecondTimestampField, optional: true },
    wakeProblem: { kind: "string", pattern: `^[\\s\\S]{1,${DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS}}$`, optional: true },
  },
};
const workflowChangeFileFields: FieldTable = {
  path: { kind: "string" },
  change: { kind: "enum", values: ["added", "changed", "deleted"] },
};
/** What a list shows: never a file's text. */
const workflowChangeSummary: FieldDefinition = {
  kind: "object",
  fields: {
    id: askIdField,
    version: countField,
    repository: nonEmptyStringField,
    branch: nonEmptyStringField,
    title: nonEmptyStringField,
    files: { kind: "array", items: { kind: "object", fields: workflowChangeFileFields } },
    state: { kind: "enum", values: ["open", "withdrawn", "sent"] },
    updatedAt: utcMillisecondTimestampField,
  },
};
// The host's authoring folder, read in place; there is no snapshot commit or fetch time to report.
const corpusFolderSourceField = { kind: "literal", value: "host-folder" } as const;
// Only durations cross machines: every age is measured on the clock of the machine that took it.
const corpusLagFields = {
  lagMilliseconds: durationField,
  basis: { kind: "enum", values: ["commit-time", "file-time"] },
  clockSkew: { kind: "boolean" },
  pendingPaths: countField,
  uncommittedPaths: countField,
  committedPaths: nullableCountField,
  unpublishedCommits: nullableCountField,
  remoteOnlyCommits: nullableCountField,
  commitCheck: corpusCommitCheckField,
} as const;
/** One collection on the canonical machine, as its connector reports it. */
const corpusPublicationResultField = {
  kind: "union",
  discriminator: "kind",
  variants: {
    "none-yet": {},
    clean: {
      commitCheck: corpusCommitGraphField,
      unpublishedCommits: countField,
      remoteOnlyCommits: countField,
    },
    lag: corpusLagFields,
    failed: {
      reason: {
        kind: "enum",
        values: [
          "corpus-config-missing",
          "corpus-config-invalid",
          "not-canonical-host",
          "authoring-root-missing",
          "authoring-root-not-git",
          "head-unborn",
          "unexpected-branch",
          "checkout-remote-mismatch",
          "status-failed",
          "status-timeout",
          "stat-failed",
          "collection-timeout",
          ...corpusCommitCheckFailures,
        ],
      },
    },
  },
} as const;
/** What the sidecar holds, not a derived state, so the asker applies the age limit itself. */
const corpusPublicationEvidenceField = {
  kind: "union",
  discriminator: "kind",
  variants: {
    sample: {
      sampleId: { kind: "integer", min: 1 },
      sampleAgeMilliseconds: durationField,
      result: corpusPublicationResultField,
    },
    "no-sample": { reason: nonEmptyStringField },
  },
} as const;
// Root-relative, `_inbox/` included, so no absolute path on the canonical machine crosses the wire.
const corpusStagedRelativePathField = nonEmptyStringField;
const corpusInboxDiffRowField = {
  kind: "object",
  fields: {
    type: { kind: "enum", values: ["add", "del", "ctx"] },
    text: { kind: "string" },
  },
} as const;
const corpusPreTicketStatusField = {
  kind: "enum",
  values: [
    "Idea",
    "Scoping",
    "Investigating",
    "Final Review",
    "Reference",
    "Review",
    "Postmortem",
    "Guide",
  ],
  nullable: true,
} as const;
// Absent means a plane that predates applying proposals on promote, which the browser must not read
// as "nothing was proposed". topicsFailed names live topics whose membership write threw after the body landed.
const corpusPromotedProposalsField = {
  kind: "object",
  optional: true,
  fields: {
    topicsApplied: { kind: "array", items: nonEmptyStringField },
    topicsSkipped: { kind: "array", items: nonEmptyStringField },
    topicsFailed: { kind: "array", items: nonEmptyStringField },
    statusApplied: corpusPreTicketStatusField,
    statusCleared: { kind: "boolean" },
  },
} as const;
const corpusInboxEntryField = {
  kind: "object",
  fields: {
    stagedRelativePath: corpusStagedRelativePathField,
    promotesTo: nonEmptyStringField,
    title: nonEmptyStringField,
    op: { kind: "enum", values: ["create", "update", "create-topic"] },
    source: { kind: "string", minLength: 1, nullable: true },
    stagedAt: { kind: "string", minLength: 1, nullable: true },
    updatesPath: { kind: "string", minLength: 1, nullable: true },
    baseSha256: { kind: "string", minLength: 1, nullable: true },
    proposedTopics: { kind: "array", items: nonEmptyStringField },
    proposedStatus: corpusPreTicketStatusField,
    clearProposedStatus: { kind: "boolean" },
    modifiedAt: nonEmptyStringField,
    bytes: { kind: "integer", min: 0 },
    contentSha256: nonEmptyStringField,
    // Null for a create, and for an update whose live document has gone.
    diff: { kind: "array", items: corpusInboxDiffRowField, nullable: true },
    // The staged text exactly when diff is null, cut at the corpus content cap when it is larger.
    stagedBody: { kind: "string", nullable: true },
    stagedBodyTruncated: { kind: "boolean" },
  },
} as const;

// The chat view's page of a provider session, as the agent's connector returned it (browser
// protocol 24). The item shapes mirror the uplink's transcript.read result.
const transcriptVendorField = { kind: "enum", values: ["claude", "codex", "gemini", "muse"] } as const;
const transcriptClipField = {
  kind: "object",
  fields: {
    clipped: { kind: "boolean" },
    shownBytes: { kind: "integer", min: 0, optional: true },
    totalBytes: { kind: "integer", min: 1, optional: true },
  },
  refinements: [
    {
      kind: "field-nullability",
      field: "shownBytes",
      when: { field: "clipped", operator: "equals", value: true },
      requirement: "non-null",
    },
    {
      kind: "field-nullability",
      field: "totalBytes",
      when: { field: "clipped", operator: "equals", value: true },
      requirement: "non-null",
    },
    {
      kind: "field-nullability",
      field: "shownBytes",
      when: { field: "clipped", operator: "equals", value: false },
      requirement: "absent-or-null",
    },
    {
      kind: "field-nullability",
      field: "totalBytes",
      when: { field: "clipped", operator: "equals", value: false },
      requirement: "absent-or-null",
    },
  ],
} as const;
const transcriptItemBaseFields = {
  itemId: nonEmptyStringField,
  revision: { kind: "integer", min: 0 },
  recordedAt: { kind: "string", minLength: 1, nullable: true },
} as const;
const transcriptMessageItemFields = {
  ...transcriptItemBaseFields,
  text: { kind: "string" },
  clip: transcriptClipField,
  abandoned: { kind: "boolean" },
} as const;
const transcriptItemField = {
  kind: "union",
  discriminator: "kind",
  variants: {
    you: { ...transcriptMessageItemFields, sender: transcriptSenderField, images: sentImagesField, sends: operatorSendsField,
      // Claude took this message back out of its queue; a page only gets it with the sends it names.
      canceled: { kind: "boolean", optional: true } },
    agent: transcriptMessageItemFields,
    tool: {
      ...transcriptItemBaseFields,
      toolName: nonEmptyStringField,
      inputSummary: { kind: "string" },
      text: { kind: "string", nullable: true },
      clip: transcriptClipField,
      abandoned: { kind: "boolean" },
      noFullOutput: { kind: "boolean", optional: true },
      failed: { kind: "boolean", optional: true },
    },
    divider: {
      ...transcriptItemBaseFields,
      reason: { kind: "enum", values: ["compaction", "rewind", "tools-reconnected"] },
      // Set by the host on "tools-reconnected" when an agent's command made the entry.
      sender: transcriptSenderField,
    },
  },
} as const;

const spawnedFields = {
  nodeId: nodeIdField,
  agentId: requiredIdentifier,
  name: requiredIdentifier,
  // Additive and optional for mixed-version parsing; current sidecars always populate it.
  startedState: {
    kind: "enum",
    values: ["interactive_ready", "working", "blocked"],
    optional: true,
  },
  // Null means the occurrence the feed qualified for readiness was starting; consumers
  // treat it exactly like a starting agent.state.
  sessionId: nullableIdentifier,
  paneId: requiredIdentifier,
  parentAgentId: parentAgentIdField,
  parentRef: parentRefField,
  role: agentRoleField,
  agentKind: agentKindField,
  harness: reportedHarnessField,
  model: reportedModelField,
  effort: reportedEffortField,
  groupingStatus: {
    kind: "enum",
    values: ["grouped", "ungrouped"],
    optional: true,
  },
  groupingReason: { kind: "string", minLength: 1, optional: true },
  // Absent means the sidecar predates the seeding, which the browser reads as not-reported
  // rather than as a folder it can claim was or was not trusted (CAI-1847).
  trustSeeded: {
    kind: "enum",
    values: ["seeded", "already-trusted", "outside-spawn-root", "not-applicable", "failed"],
    optional: true,
  },
  // Gemini only: the route the lane was really started on.
  route: { kind: "enum", values: ["gateway", "own-login"], optional: true },
  // The lane's own Git worktree, or the line that says why it has none.
  ownCopy: { kind: "object", optional: true, fields: {
    folder: nonEmptyStringField, branch: nonEmptyStringField, mainCheckout: nonEmptyStringField,
    others: { kind: "array", items: nonEmptyStringField },
  } },
  ownCopyLine: { kind: "string", minLength: 1, optional: true },
  modelUnchecked: { kind: "boolean", optional: true },
  occurrenceId: occurrenceIdField,
  // The Cairn agent ID minted for this spawn, carried at once whatever the record outcome;
  // agent.state carries it only once a complete list binds it (CAI-2034).
  cairnAgentId: { ...requiredIdentifier, optional: true },
  cairnAgentIdStatus: {
    kind: "enum",
    values: ["recorded", "unrecorded", "store-unreadable"],
    optional: true,
  },
  cairnAgentIdReason: {
    kind: "enum",
    values: ["session-already-listed", "no-store"],
    optional: true,
  },
  // Present only for a bypass launch, so the pending row is marked before the feed shows it.
  permissionMode: { ...permissionModeField, optional: true },
} as const;
const spawnedRefinements = [
  {
    kind: "field-nullability",
    field: "cairnAgentIdReason",
    when: { field: "cairnAgentIdStatus", operator: "equals", value: "unrecorded" },
    requirement: "non-null",
  },
  {
    kind: "field-nullability",
    field: "cairnAgentIdReason",
    when: { field: "cairnAgentIdStatus", operator: "not-equals", value: "unrecorded" },
    requirement: "absent-or-null",
  },
] as const;

const fleetHealthReading = {
  kind: "object",
  fields: {
    kind: { kind: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
    nodeId: nodeIdField,
    route: { kind: "string", pattern: "^[a-z][a-z0-9-]{0,63}$", optional: true },
    source: { kind: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
    state: { kind: "enum", values: ["live", "unavailable", "unknown", "stale", "unsupported", "disabled"] },
    reason: { kind: "enum", values: ["feed-unavailable", "probe-failed", "probe-timeout", "no-reading", "expired", "upgrade-needed", "not-configured", "member-offline", "no-accounts"], optional: true },
    ageMs: { kind: "integer", min: 0, max: 2_147_483_647 },
    expiresInMs: { kind: "integer", min: 0, max: 2_147_483_647 },
  },
} as const satisfies import("./wire-fields.ts").FieldDefinition;

const healthEvidenceAge = { kind: "integer", min: 0, max: 2_147_483_647 } as const;

const diskBytes = { kind: "integer", min: 0, max: Number.MAX_SAFE_INTEGER } as const;
const diskReading = {
  kind: "object",
  fields: {
    nodeId: nodeIdField,
    name: nonEmptyStringField,
    use: { kind: "enum", values: ["state", "lanes"] },
    // Absent means not read.
    space: { kind: "object", optional: true, fields: {
      freeBytes: diskBytes, totalBytes: diskBytes, limitBytes: diskBytes,
      low: { kind: "boolean" }, recovered: { kind: "boolean" },
    } },
    ageMs: healthEvidenceAge,
    expiresInMs: healthEvidenceAge,
  },
} as const satisfies import("./wire-fields.ts").FieldDefinition;

const laneCredentialReading = {
  kind: "object",
  fields: {
    nodeId: nodeIdField,
    agent: { kind: "enum", values: ["claude", "codex"] },
    setup: { kind: "enum", values: ["present", "missing", "unknown"] },
    qualification: { kind: "enum", values: ["allowed", "unavailable", "unknown"] },
    authMode: { kind: "enum", values: ["own-login", "gateway", "configured-route", "pane-key", "unknown"] },
    cliVersion: { kind: "string", pattern: "^\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}(?:[-+][0-9A-Za-z.-]{1,32})?$", optional: true },
    providerAcceptance: { kind: "literal", value: "unverified" },
    ageMs: healthEvidenceAge,
    expiresInMs: healthEvidenceAge,
    localSignIn: { kind: "object", optional: true, fields: {
      state: { kind: "enum", values: ["signed-in", "signed-out", "unknown", "stale"] },
      source: { kind: "enum", values: ["launch-preflight", "local-status"] },
      ageMs: healthEvidenceAge,
      expiresInMs: healthEvidenceAge,
    } },
  },
} as const satisfies import("./wire-fields.ts").FieldDefinition;

const reviewCredentialReading = {
  kind: "object",
  fields: {
    nodeId: nodeIdField,
    seat: { kind: "enum", values: ["codex-gpt-6.2-sol", "sonnet", "conventions", "musewonder-1.0"] },
    requiredAuthMode: { kind: "enum", values: ["codex-chatgpt-file", "claude-first-party", "unknown"] },
    platform: { kind: "enum", values: ["supported", "process-containment-unavailable", "isolation-unqualified", "unknown"] },
    policy: { kind: "enum", values: ["allowed", "unavailable", "unknown"] },
    version: { kind: "enum", values: ["qualified", "unsupported", "unknown"] },
    cliVersion: laneCredentialReading.fields.cliVersion,
    login: { kind: "enum", values: ["signed-in", "unqualified", "unknown", "stale"] },
    providerAcceptance: { kind: "literal", value: "unverified" },
    ageMs: healthEvidenceAge,
    expiresInMs: healthEvidenceAge,
  },
} as const satisfies import("./wire-fields.ts").FieldDefinition;

export const wireMessageTable = {
  "local-sign-ins-changed": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "local-sign-ins-changed" },
      requestId: { ...requestIdField, optional: true },
    },
  },
  "fleet.health.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "fleet.health.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
    },
  },
  "fleet.health.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.health.snapshot" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      readings: { kind: "array", items: fleetHealthReading, minItems: 1 },
      laneCredentials: { kind: "array", optional: true, items: laneCredentialReading },
      reviewCredentials: { kind: "array", optional: true, items: reviewCredentialReading },
      disks: { kind: "array", optional: true, items: diskReading },
      // Empty means that no failure has lasted two minutes; absent means nothing was checked.
      gatewayKeyFailures: {
        kind: "array",
        optional: true,
        items: {
          kind: "object",
          fields: {
            nodeId: nodeIdField,
            balancer: { kind: "enum", values: MODEL_BALANCER_IDS },
            reason: { kind: "enum", values: GATEWAY_KEY_FAILURE_REASONS },
            removedNodeIds: { kind: "array", items: nodeIdField },
            withoutKeyNodeIds: { kind: "array", items: nodeIdField },
          },
        },
      },
      agentReportDiagnostics: {
        kind: "array",
        optional: true,
        items: {
          kind: "object",
          fields: {
            nodeId: nodeIdField,
            agentKind: { kind: "enum", values: SUPPORTED_AGENT_KINDS },
            receiptFailureCount: reportDiagnosticCount,
            unknownShapeCount: reportDiagnosticCount,
            unverifiedVersion: { kind: "boolean" },
          },
        },
      },
    },
  },
  "terminal.open": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "terminal.open" },
      requestId: requestIdField,
      id: terminalIdField,
      nodeId: nodeIdField,
      workingDirectory: nonEmptyStringField,
      label: { ...askLabelField, optional: true },
    },
  },
  // data is what the browser's terminal produced, forwarded as text and never read as key names.
  "terminal.keys": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "terminal.keys" },
      requestId: requestIdField,
      id: terminalIdField,
      data: nonEmptyStringField,
    },
  },
  "terminal.keys.accepted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "terminal.keys.accepted" },
      requestId: requestIdField,
      id: terminalIdField,
    },
  },
  "terminal.close": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "terminal.close" },
      requestId: requestIdField,
      id: terminalIdField,
      // The operator's answer to the refusal of a close that would end a going update.
      stopUpdate: { kind: "literal", value: true, optional: true },
    },
  },
  "terminal.list.subscribe": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "terminal.list.subscribe" },
      requestId: requestIdField,
    },
  },
  "terminal.opened": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "terminal.opened" },
      requestId: requestIdField,
      terminal: { kind: "object", fields: terminalRowFields },
    },
  },
  "terminal.closed": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "terminal.closed" },
      requestId: requestIdField,
      id: terminalIdField,
      alreadyGone: { kind: "boolean" },
    },
  },
  "terminal.list": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "terminal.list" },
      requestId: requestIdField,
      terminals: { kind: "array", items: { kind: "object", fields: terminalRowFields } },
    },
  },
  "terminal.recent.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "terminal.recent.read" },
      requestId: requestIdField,
      id: terminalIdField,
    },
  },
  "terminal.recent": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "terminal.recent" },
      requestId: requestIdField,
      id: terminalIdField,
      text: { kind: "string" },
      truncated: { kind: "boolean" },
      coverage: { kind: "enum", values: PANE_READ_COVERAGES, optional: true },
    },
  },
  "fleet.rail-groups.request": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "fleet.rail-groups.request" },
      requestId: requestIdField,
      operation: { kind: "union", discriminator: "action", variants: {
        read: {},
        replace: { groups: railGroupsField },
        import: { groups: railGroupsField },
      } },
    },
  },
  "fleet.rail-groups.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.rail-groups.snapshot" },
      requestId: { ...requestIdField, optional: true },
      groups: railGroupsField,
    },
  },
  "agent.roles.request": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.roles.request" },
      requestId: requestIdField,
      operation: {
        kind: "union", discriminator: "action",
        variants: { list: {}, set: { ref: directorRefField, role: requiredAgentRoleField }, clear: { ref: directorRefField } },
      },
    },
  },
  "agent.roles.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.roles.snapshot" },
      requestId: { ...requestIdField, optional: true },
      entries: { kind: "array", items: agentRoleEntryField },
    },
  },
  "director.role.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    // No role field: the director gives Orchestrator only.
    fields: {
      type: { kind: "literal", value: "director.role.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          set: { nodeId: nodeIdField, occurrenceId: requiredIdentifier },
          clear: { nodeId: nodeIdField, occurrenceId: requiredIdentifier },
        },
      },
    },
  },
  "director.role.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.role.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["done", "refused"] },
      reason: { ...nonEmptyStringField, optional: true },
    },
  },
  "director.pane-size.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.pane-size.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          read: { nodeId: nodeIdField, occurrenceId: requiredIdentifier },
          keep: { nodeId: nodeIdField, occurrenceId: requiredIdentifier },
          release: { nodeId: nodeIdField, occurrenceId: requiredIdentifier },
        },
      },
    },
  },
  "director.pane-size.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.pane-size.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["done", "refused"] },
      state: { kind: "enum", values: PINNED_SIZE_STATES, optional: true },
      reason: { ...nonEmptyStringField, optional: true },
    },
  },
  "director.crew.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.crew.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      // By name: a crew that closed can still be taken off.
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          add: { crew: { kind: "string", pattern: AGENT_NAME_PATTERN } },
          remove: { crew: { kind: "string", pattern: AGENT_NAME_PATTERN } },
        },
      },
    },
  },
  "director.crew.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.crew.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["done", "refused"] },
      reason: { ...nonEmptyStringField, optional: true },
    },
  },
  // The host checks the two names with GitHub before it records them, so the sender needs no proof of its own.
  "repository.rename.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "repository.rename.request" },
      requestId: requestIdField,
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          renamed: { from: nonEmptyStringField, to: nonEmptyStringField },
          forget: { name: nonEmptyStringField },
        },
      },
    },
  },
  "repository.rename.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "repository.rename.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["done", "refused"] },
      reason: nonEmptyStringField,
    },
  },
  "director.inbox.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.inbox.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          // Confirm only after saving. Retrying the same client UUID returns the saved entry.
          post: { id: askIdField, body: directorInboxReportBody },
          read: {},
          ack: { id: askIdField },
          // Escalation alone creates an ask. Retrying returns the ask UUID saved on the entry.
          escalate: { id: askIdField },
          // The authenticated orchestrator owns one snapshot, separate from unread entries.
          "status-put": { body: directorInboxStatusBody },
          "status-read": {},
        },
      },
    },
  },
  "director.inbox.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "director.inbox.result" },
      requestId: requestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          entry: { entry: directorInboxEntry },
          unread: {
            entries: {
              kind: "array", items: directorInboxEntry,
              maxItems: DIRECTOR_INBOX_MAX_UNREAD_ENTRIES, maxJsonBytes: DIRECTOR_INBOX_MAX_UNREAD_BYTES,
            },
            hasMore: { kind: "boolean" },
          },
          "status-saved": {},
          status: {
            snapshots: { kind: "array", items: { kind: "object", fields: { sender: directorRefField, body: directorInboxStatusBody } } },
          },
          error: {
            code: { kind: "enum", values: ["unauthenticated", "unauthorized", "invalid", "not-found", "conflict", "inbox-full", "unavailable"] },
            detail: { ...nonEmptyStringField, optional: true },
          },
        },
      },
    },
  },
  "fleet-agents-request": {
    direction: "client-to-server", unknownKeys: "strict",
    fields: { type: { kind: "literal", value: "fleet-agents-request" }, requestId: requestIdField, paneId: requiredIdentifier },
  },
  "fleet-agents-result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet-agents-result" }, requestId: requestIdField,
      result: { kind: "union", discriminator: "kind", variants: {
        fleet: {
          agents: { kind: "array", items: { kind: "union", discriminator: "detail", variants: {
            full: { machine: nonEmptyStringField, name: nonEmptyStringField,
              role: { kind: "enum", values: ["director", "orchestrator", "lane", "unknown"] },
              parent: { kind: "union", discriminator: "kind", variants: { named: { name: nonEmptyStringField }, none: {}, unknown: {} } },
              state: fleetAgentStateField,
              stateSeconds: { kind: "integer", min: 0, nullable: true }, ticket: { ...nonEmptyStringField, nullable: true },
              unread: { kind: "integer", min: 0, nullable: true }, model: { ...nonEmptyStringField, nullable: true },
              provider: { ...nonEmptyStringField, nullable: true } },
            summary: { machine: nonEmptyStringField, name: nonEmptyStringField, state: fleetAgentStateField,
              laneCount: { kind: "integer", min: 0, nullable: true }, laneMachines: { kind: "array", items: nonEmptyStringField, nullable: true } },
          } } },
          disconnected: { kind: "array", items: nonEmptyStringField, nullable: true }, unknownMachines: { kind: "array", items: nonEmptyStringField, nullable: true },
          unplaced: { kind: "integer", min: 0, nullable: true },
        },
        error: { detail: nonEmptyStringField },
      } },
    },
  },
  "agent.inbox.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "agent.inbox.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      operation: {
        kind: "union", discriminator: "action", variants: {
          read: {
            box: { kind: "enum", values: HOST_INBOX_BOXES, optional: true },
            cursor: { ...nonEmptyStringField, optional: true },
          },
          ack: { ids: { kind: "array", items: nonEmptyStringField, minItems: 1, maxItems: HOST_INBOX_LIMITS.boxEntries } },
        },
      },
    },
  },
  "agent.inbox.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.inbox.result" },
      requestId: requestIdField,
      result: {
        kind: "union", discriminator: "kind", variants: {
          entries: {
            entries: { kind: "array", maxItems: HOST_INBOX_LIMITS.pageEntries,
              items: { kind: "schema", module: "../director-inbox.ts", schema: "hostInboxEntrySchema", type: "HostInboxEntry" } },
            nextCursor: { ...nonEmptyStringField, optional: true },
            hasMore: { kind: "boolean" },
          },
          acked: {
            results: { kind: "array", minItems: 1, maxItems: HOST_INBOX_LIMITS.boxEntries, items: {
              kind: "object", fields: { id: nonEmptyStringField,
                status: { kind: "enum", values: ["acked", "already-acked", "not-found"] } },
            } },
          },
          error: {
            code: { kind: "enum", values: ["unauthenticated", "unauthorized", "invalid", "not-found", "conflict", "unavailable"] },
            detail: { ...nonEmptyStringField, optional: true },
          },
        },
      },
    },
  },
  "agent.previous-conversation.request": {
    direction: "client-to-server", unknownKeys: "strict",
    fields: { type: { kind: "literal", value: "agent.previous-conversation.request" }, requestId: requestIdField, paneId: requiredIdentifier, cursor: { ...nonEmptyStringField, optional: true } },
  },
  "agent.previous-conversation.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.previous-conversation.result" }, requestId: requestIdField,
      result: { kind: "union", discriminator: "kind", variants: {
        page: { items: { kind: "array", items: transcriptItemField }, cursor: nonEmptyStringField, reachedEnd: { kind: "boolean" } },
        error: { code: { kind: "enum", values: ["unauthenticated", "caller-not-live", "identity-unproven", "no-predecessor", "record-unreadable", "operator-only", "visibility-unreadable", "machine-not-connected", "not-found", "reader-unavailable"] }, detail: nonEmptyStringField },
      } },
    },
  },
  "workflow-change.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "workflow-change.request" },
      requestId: requestIdField,
      paneId: requiredIdentifier,
      // The limits are checked by the host's handler, so that each refusal says which one.
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          send: {
            repository: { kind: "string" },
            branch: { kind: "string" },
            head: { kind: "string" },
            title: { kind: "string" },
            ticket: { kind: "string", optional: true },
            reason: { kind: "string", optional: true },
            files: { kind: "array", items: { kind: "object", fields: { ...workflowChangeFileFields, text: { kind: "string", optional: true } } } },
          },
          list: {},
          withdraw: { id: askIdField },
        },
      },
    },
  },
  "workflow-change.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "workflow-change.result" },
      requestId: requestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          saved: { change: workflowChangeSummary },
          list: { changes: { kind: "array", items: workflowChangeSummary } },
          error: {
            code: { kind: "enum", values: ["unauthenticated", "invalid", "not-found", "unavailable"] },
            detail: nonEmptyStringField,
          },
        },
      },
    },
  },
  "design-decision.request": {
    direction: "client-to-server",
    // Flat, because only the top level refuses a field nobody asked for, such as a check's result.
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "design-decision.request" },
      requestId: requestIdField,
      action: { kind: "enum", values: ["list", "add", "build", "pivot"] },
      paneId: { ...requiredIdentifier, optional: true },
      offset: { kind: "integer", min: 0, optional: true },
      id: { ...askIdField, optional: true },
      words: { kind: "string", optional: true },
      saidAt: { kind: "string", optional: true },
      covers: { kind: "string", optional: true },
      proof: { kind: "string", optional: true },
      message: { kind: "string", optional: true },
      machine: { kind: "string", optional: true },
      ask: { kind: "string", optional: true },
      noMessageReason: { kind: "string", optional: true },
      conversation: { kind: "string", optional: true },
      tickets: { kind: "array", items: { kind: "string" }, optional: true },
      different: { kind: "boolean", optional: true },
      tried: { kind: "string", optional: true },
      showed: { kind: "string", optional: true },
      evidence: { kind: "string", optional: true },
      instead: { kind: "string", optional: true },
      end: { kind: "boolean", optional: true },
    },
  },
  "receipt-check.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "receipt-check.request" },
      requestId: requestIdField,
      words: { kind: "string" },
      message: { kind: "string", optional: true },
      ask: { kind: "string", optional: true },
    },
  },
  "receipt-check.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "receipt-check.result" },
      requestId: requestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          checked: { check: { kind: "object", fields: receiptCheckFields } },
          error: { code: { kind: "enum", values: ["unauthenticated", "invalid", "refused", "unavailable"] }, detail: nonEmptyStringField },
        },
      },
    },
  },
  "design-decision.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "design-decision.result" },
      requestId: requestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          saved: { decision: { kind: "object", fields: designDecisionViewFields } },
          same: { decision: { kind: "object", fields: designDecisionViewFields } },
          asked: { askId: askIdField, outcome: nonEmptyStringField },
          list: { decisions: { kind: "array", items: { kind: "object", fields: designDecisionViewFields } }, total: { kind: "integer", min: 0 }, nextOffset: { kind: "integer", min: 1, optional: true } },
          error: {
            code: { kind: "enum", values: ["unauthenticated", "invalid", "not-found", "unavailable", "unreadable"] },
            detail: nonEmptyStringField,
          },
        },
      },
    },
  },
  "pull-request-agent.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "pull-request-agent.request" },
      requestId: requestIdField,
      // Absent only from the operator's own shell; the host refuses a pane it can't match.
      paneId: { ...requiredIdentifier, optional: true },
      repository: requiredIdentifier,
      number: { kind: "integer", min: 1, max: 2_147_483_647 },
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          read: {},
          // Without an agent the caller names itself.
          name: { agent: { ...requiredIdentifier, optional: true }, machine: { ...requiredIdentifier, optional: true } },
          opened: {},
        },
      },
    },
  },
  "pull-request-agent.find": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "pull-request-agent.find" },
      requestId: requestIdField,
      repository: requiredIdentifier,
      // For a caller that has a commit and no number.
      headOid: requiredIdentifier,
      baseBranch: requiredIdentifier,
    },
  },
  "pull-request-agent.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pull-request-agent.result" },
      requestId: requestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          answer: {
            // As GitHub writes it, when the host knows that.
            repository: requiredIdentifier,
            number: { kind: "integer", min: 1, max: 2_147_483_647, optional: true },
            state: { kind: "enum", values: ["worker", "orchestrator", "nobody", "not-open", "not-known"] },
            agents: { kind: "array", items: { kind: "object", fields: {
              name: requiredIdentifier, node: requiredIdentifier,
              // Absent when the agent was named for the pull request.
              ticket: { ...requiredIdentifier, optional: true },
            } } },
            authorship: { kind: "schema", module: "../pull-request-authorship.ts", schema: "pullRequestAuthorshipSchema", type: "PullRequestAuthorship", optional: true },
            reason: { kind: "string", optional: true },
          },
          named: { repository: requiredIdentifier, name: requiredIdentifier, node: requiredIdentifier },
          error: { code: { kind: "enum", values: ["unauthenticated", "invalid", "refused", "already-named", "unavailable"] }, detail: nonEmptyStringField },
        },
      },
    },
  },
  "operator.ruling.request": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "operator.ruling.request" },
      requestId: requestIdField,
      operation: { kind: "union", discriminator: "action", variants: {
        list: {
          includeEnded: { kind: "boolean" },
          withTexts: { kind: "boolean", optional: true },
          cursor: { kind: "object", optional: true, fields: { ...rulingRevisionFields, offset: rulingOffsetField } },
        },
        add: { entry: rulingEntryField, rawSource: rulingSourceField, confirmedSource: rulingSourceField },
        clear: {
          id: nonEmptyStringField, setAt: nonEmptyStringField, clearedAt: nonEmptyStringField,
          clearedReason: { ...nonEmptyStringField, optional: true },
          words: { ...nonEmptyStringField, optional: true }, source: rulingSourceField,
        },
        retire: { id: nonEmptyStringField, retired: { kind: "object", fields: rulingWordsFields }, source: rulingSourceField },
        scope: { id: nonEmptyStringField, scope: rulingScopeField, confirmed: rulingConfirmedField, source: rulingSourceField },
        import: { entries: { kind: "array", items: rulingEntryField } },
      } },
    },
  },
  "operator.ruling.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "operator.ruling.result" },
      requestId: requestIdField,
      result: { kind: "union", discriminator: "kind", variants: {
        list: {
          ...rulingRevisionFields,
          entries: { kind: "array", items: { kind: "object", fields: {
            entry: rulingEntryField, origin: rulingOriginField, receipts: rulingReceiptsField,
            // The texts that were asked for did not fit in this reply.
            textsLeftOut: { kind: "boolean", optional: true },
          } } },
          nextOffset: { ...rulingOffsetField, nullable: true },
        },
        entry: {
          entry: rulingEntryField, origin: rulingOriginField, revision: rulingRevisionField,
          changed: { kind: "boolean" },
          receipts: rulingReceiptsField,
          // One line for each source that could not be checked.
          notes: { kind: "array", optional: true, items: nonEmptyStringField },
        },
        import: {
          ...rulingRevisionFields,
          imported: { kind: "integer", min: 0 },
          unchanged: { kind: "integer", min: 0 },
        },
        error: {
          code: { kind: "enum", values: [
            "not-host", "unauthenticated", "digest-mismatch", "conflict", "invalid", "too-large", "clock-skew", "not-found", "busy",
          ] },
          detail: { kind: "string", optional: true, pattern: "^[^\\r\\n\\u2028\\u2029]{1,300}$" },
        },
      } },
    },
  },
  "operator.ask.request": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "operator.ask.request" },
      requestId: requestIdField,
      operation: { kind: "union", discriminator: "action", variants: {
        post: { id: askIdField, crew: askLabelField, title: askLabelField, body: askTextField, options: askOptionsField,
          pane: { ...askLabelField, optional: true }, ticket: askTicketField,
          reviewRound: { kind: "object", optional: true, fields: {
            ...reviewRoundFields, checkpoint: { ...reviewRoundFields.checkpoint, optional: true },
          } }, reviewAnswers: reviewAnswersField, command: askCommandField },
        update: { id: askIdField, body: askTextField },
        withdraw: { id: askIdField },
        get: { id: askIdField },
        list: { offset: { kind: "integer", min: 0 } },
        answer: { id: askIdField, answer: askTextField, updatedAt: nonEmptyStringField, option: { ...askLabelField, optional: true }, attachments: promptAttachmentsField,
          personProof: { kind: "string", pattern: `^[\\s\\S]{1,${PERSON_CHECK_PROOF_MAX}}$`, optional: true } },
        retry: { id: askIdField },
        "get-director": {},
        "set-directed": { crew: { kind: "string", pattern: AGENT_NAME_PATTERN }, directed: { kind: "boolean" } },
        "set-crew-repositories": { repositories: { kind: "array", items: nonEmptyStringField } },
        "set-director": { ref: directorRefField, occurrenceId: nonEmptyStringField, expected: { ...nonEmptyStringField, nullable: true } },
        "post-answer": { id: askIdField, crew: askLabelField, title: askLabelField, question: answerSummaryFields.question, body: askTextField,
          pane: { ...askLabelField, optional: true } },
        "get-answer": { id: askIdField },
        "open-answer": { id: askIdField },
        "list-answers": { offset: { kind: "integer", min: 0 } },
        "list-decisions": { ended: { kind: "boolean" } },
      } },
    },
  },
  "operator.ask.run": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "operator.ask.run" },
      requestId: requestIdField, askId: askIdField, runId: askIdField, updatedAt: nonEmptyStringField,
      // The run whose end the page showed. Only a click that names the latest run can start another.
      endedRunId: { ...askIdField, optional: true },
    },
  },
  "operator.ask.output": {
    direction: "client-to-server",
    fields: { type: { kind: "literal", value: "operator.ask.output" }, requestId: requestIdField, askId: askIdField },
  },
  // The host makes the command itself, so a click names the machine only.
  "machine.update.run": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "machine.update.run" },
      requestId: requestIdField, nodeId: nodeIdField, runId: askIdField,
      // The build the page showed at the click; another one by now starts nothing.
      build: nonEmptyStringField,
      // As for an ask: only a click that names the latest run can start another.
      endedRunId: { ...askIdField, optional: true },
    },
  },
  "machine.update.output": {
    direction: "client-to-server",
    fields: { type: { kind: "literal", value: "machine.update.output" }, requestId: requestIdField, nodeId: nodeIdField },
  },
  "machine.update.subscribe": {
    direction: "client-to-server",
    fields: { type: { kind: "literal", value: "machine.update.subscribe" }, requestId: requestIdField },
  },
  "machine.update.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "machine.update.result" },
      requestId: requestIdField,
      result: { kind: "union", discriminator: "kind", variants: {
        run: { run: { kind: "object", fields: machineUpdateRunFields } },
        output: { nodeId: requiredIdentifier, runId: askIdField, output: { kind: "string" } },
      } },
    },
  },
  "machine.update.list": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "machine.update.list" },
      requestId: requestIdField,
      runs: { kind: "array", items: { kind: "object", fields: machineUpdateRunFields } },
    },
  },
  "operator.ask.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "operator.ask.result" },
      requestId: { ...requestIdField, optional: true },
      result: { kind: "union", discriminator: "kind", variants: {
        list: {
          asks: { kind: "array", maxItems: 50, items: { kind: "object", fields: askSummaryFields } },
          openCount: { kind: "integer", min: 0 }, nextOffset: { kind: "integer", min: 1, nullable: true },
          unreadAnswers: { kind: "integer", min: 0, optional: true },
        },
        detail: {
          link: { ...nonEmptyStringField, nullable: true },
          // Set on the reply to a post whose command folder no machine could be asked about.
          folderUnchecked: { kind: "boolean", optional: true },
          ask: { kind: "object", fields: {
            ...askSummaryFields, body: askTextField, options: askOptionsField, updatedAt: nonEmptyStringField,
            answer: { ...askTextField, nullable: true }, answerImages: sentImagesField, ticket: askTicketField,
            reviewRound: { kind: "object", optional: true, fields: reviewRoundFields },
            reviewAnswers: reviewAnswersField, command: askCommandField, githubRepo: postedRepositoryField,
            run: { kind: "object", optional: true, fields: askRunFields },
            reviewReceipt: { kind: "enum", optional: true, values: ["pending", "saved", "unavailable", "already-approved"] },
            /** The design decision this asks about; its answer needs one of the two options. */
            decision: { ...askIdField, optional: true },
            /** What the answer saved, for the agent that asked. */
            decisionOutcome: { ...nonEmptyStringField, optional: true },
            /** An agent stuck while starting; the sidecar owns the ask and the operator answers in the terminal. */
            startup: { kind: "object", optional: true, fields: {
              nodeId: nonEmptyStringField, agentId: nonEmptyStringField, occurrenceId: nonEmptyStringField,
            } },
            ...askDeliveryFields,
            directorDelivery: { kind: "object", optional: true, fields: {
              ...askDeliveryFields, machine: { ...nonEmptyStringField, optional: true },
            } },
          } },
        },
        answers: {
          answers: { kind: "array", maxItems: 50, items: { kind: "object", fields: answerSummaryFields } },
          unreadCount: { kind: "integer", min: 0 }, nextOffset: { kind: "integer", min: 1, nullable: true },
        },
        answer: {
          link: { ...nonEmptyStringField, nullable: true },
          answer: { kind: "object", fields: { ...answerSummaryFields, body: askTextField, githubRepo: postedRepositoryField } },
        },
        director: {
          designation: directorDesignationField,
          directed: { kind: "array", items: { kind: "string", pattern: AGENT_NAME_PATTERN } },
          state: { kind: "enum", values: ["Live", "Gone", "Machine unavailable", "Not set", "Pane unavailable"] },
          canSet: { kind: "boolean" },
          crewAdds: { kind: "array", optional: true, items: { kind: "object", fields: {
            crew: { kind: "string", pattern: AGENT_NAME_PATTERN }, by: { ...nonEmptyStringField, nullable: true }, at: nonEmptyStringField,
          } } },
          crewRepositories: { kind: "array", optional: true, items: nonEmptyStringField },
          // Sent only to a page that may change the list.
          knownRepositories: { kind: "array", optional: true, items: nonEmptyStringField },
          candidates: { kind: "array", items: { kind: "object", fields: {
            ref: directorRefField, name: { ...nonEmptyStringField, nullable: true }, paneId: nonEmptyStringField, occurrenceId: nonEmptyStringField,
          } } },
        },
        decisions: {
          decisions: { kind: "array", items: { kind: "object", fields: {
            id: askIdField, words: { kind: "string" }, chose: { ...nonEmptyStringField, optional: true },
            proposal: { ...nonEmptyStringField, optional: true }, how: { kind: "enum", values: RECEIPT_WORDS_FOUND, optional: true },
            saidAt: nonEmptyStringField,
            tickets: { kind: "array", items: nonEmptyStringField }, writtenBy: { ...nonEmptyStringField, optional: true },
            node: nonEmptyStringField, openAsk: { ...askIdField, optional: true },
            replaces: { ...askIdField, optional: true }, question: { ...askIdField, optional: true },
            ended: { kind: "object", optional: true, fields: { at: nonEmptyStringField, question: askIdField, replacedBy: { ...askIdField, optional: true } } },
          } } },
        },
        run: { askId: askIdField, run: { kind: "object", fields: askRunFields } },
        // For a live operator only; no ask detail carries it.
        output: { askId: askIdField, runId: askIdField, exitCode: { kind: "integer", optional: true }, output: { kind: "string" } },
      } },
    },
  },
  "usage.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "usage.get" },
      requestId: usageRequestIdField,
      version: { kind: "integer", min: 1, max: 2_147_483_647 },
      limits: { kind: "literal", value: true, optional: true },
      resetNews: { kind: "literal", value: true, optional: true },
      museResetNews: { kind: "literal", value: true, optional: true },
      museUsage: { kind: "literal", value: true, optional: true },
    },
  },
  "usage.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "usage.snapshot" },
      requestId: usageRequestIdField,
      snapshot: nonEmptyStringField,
      balancers: balancerMachinesField,
    },
  },
  "tracked-work.page.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.page.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      /** A `TrackedWorkPageRequest` as JSON; `decodeTrackedWorkPageRequest` parses it. */
      request: { kind: "string", pattern: `^[\\s\\S]{1,${TRACKED_WORK_REQUEST_MAX_BYTES}}$` },
    },
  },
  "tracked-work.page.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.page.snapshot" },
      requestId: usageRequestIdField,
      /** A `TrackedWorkPage` as `encodeTrackedWorkPage` writes it. */
      page: nonEmptyStringField,
    },
  },
  "tracked-work.summary.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.summary.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      /** A `TrackedWorkPageRequest` as JSON, the same request the page read takes. */
      request: { kind: "string", pattern: `^[\\s\\S]{1,${TRACKED_WORK_REQUEST_MAX_BYTES}}$` },
    },
  },
  "tracked-work.summary.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.summary.snapshot" },
      requestId: usageRequestIdField,
      /** A `TrackedWorkSummary` as `encodeTrackedWorkSummary` writes it. */
      summary: nonEmptyStringField,
    },
  },
  "tracked-work.slice.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.slice.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      /** A `TrackedWorkSliceRequest` as JSON; `decodeTrackedWorkSliceRequest` parses it. */
      request: { kind: "string", pattern: `^[\\s\\S]{1,${TRACKED_WORK_REQUEST_MAX_BYTES}}$` },
    },
  },
  "tracked-work.slice.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.slice.snapshot" },
      requestId: usageRequestIdField,
      /** A `TrackedWorkSlice` as `encodeTrackedWorkSlice` writes it. */
      slice: nonEmptyStringField,
    },
  },
  "tracked-work.may-start.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.may-start.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      key: { kind: "string", pattern: LANE_TICKET_PATTERN },
    },
  },
  /** Whether a lane may start on the ticket, from its plan and Linear as they were when asked. */
  "tracked-work.may-start.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.may-start.result" },
      requestId: usageRequestIdField,
      ticketFacts: {
        kind: "object",
        optional: true,
        fields: {
          key: nonEmptyStringField,
          project: { ...nonEmptyStringField, nullable: true },
          stateType: { kind: "enum", values: ["triage", "backlog", "unstarted", "started", "completed", "canceled"] },
          labels: {
            kind: "array",
            maxItems: MAY_START_MAX_LABELS,
            items: { kind: "object", fields: { name: nonEmptyStringField, group: { ...nonEmptyStringField, nullable: true } } },
          },
          labelsIncomplete: { kind: "boolean" },
          blockers: {
            kind: "array",
            maxItems: MAY_START_MAX_BLOCKERS,
            items: {
              kind: "object",
              fields: {
                key: nonEmptyStringField,
                stateType: { kind: "enum", values: ["triage", "backlog", "unstarted", "started", "completed", "canceled"] },
              },
            },
          },
          blockersIncomplete: { kind: "boolean" },
        },
      },
      answer: {
        kind: "union",
        discriminator: "kind",
        variants: {
          /** `first` is the ticket the page's next step names, when that is not the asked one. */
          ready: {
            first: { kind: "object", optional: true, fields: { ticket: nonEmptyStringField, title: nonEmptyStringField } },
            /** Present when the operator lifted everything that held the ticket. */
            lifted: { kind: "object", optional: true, fields: { id: nonEmptyStringField, by: nonEmptyStringField } },
          },
          "already-started": {},
          "design-decision": { message: nonEmptyStringField },
          finished: {},
          /** The first open earlier task in plan order; `ticket` is null when the task has none. */
          "waits-for-task": { task: nonEmptyStringField, ticket: { ...nonEmptyStringField, nullable: true }, title: nonEmptyStringField },
          /** `heldBy` says where the words are written; absent from an older host, which only read the plan. */
          "waits-for-event": { event: nonEmptyStringField, heldBy: { kind: "enum", values: ["plan", "ticket"], optional: true } },
          /** The open Linear blockers, by their keys now. */
          "waits-for-blocker": { blockers: { kind: "array", maxItems: MAY_START_MAX_BLOCKERS, items: nonEmptyStringField } },
          /** The file to change; a null `ref` is the default branch. */
          "not-in-plan": { repository: nonEmptyStringField, ref: { ...nonEmptyStringField, nullable: true }, file: nonEmptyStringField },
          "no-project": {},
          "project-not-on-board": {},
          "project-has-no-plan": {},
          /** Says nothing about the ticket, so it never stops a start. */
          "not-read": { reason: nonEmptyStringField },
        },
      },
    },
  },
  "tracked-work.pull-request.merge-check": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.pull-request.merge-check" },
      requestId: usageRequestIdField,
      repository: nonEmptyStringField,
      number: { kind: "integer", min: 1, max: 2_147_483_647 },
      headSha: { kind: "string", pattern: "^[a-f0-9]{40}$" },
    },
  },
  "tracked-work.pull-request.merge-check.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.pull-request.merge-check.result" },
      requestId: usageRequestIdField,
      answer: { kind: "schema", module: "../github-pull-request.ts", schema: "mergeCheckAnswerSchema", type: "MergeCheckAnswer" },
    },
  },
  "tracked-work.pull-request.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.pull-request.get" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      repository: nonEmptyStringField,
      number: { kind: "integer", min: 1, max: 2_147_483_647, optional: true },
      includeOpenPullRequests: { kind: "boolean", optional: true },
    },
  },
  /** One pull request's fresh reading from GitHub, the review store and Linear. */
  "tracked-work.pull-request.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.pull-request.result" },
      requestId: usageRequestIdField,
      openPullRequests: openPullRequestsField,
      answer: {
        kind: "union",
        discriminator: "kind",
        variants: {
          reading: {
            commit: nonEmptyStringField,
            branch: nonEmptyStringField,
            headReadAt: nonEmptyStringField,
            verifiedAt: nonEmptyStringField,
            required: pullFactField(pullRequiredField),
            checks: pullFactField(pullChecksField),
            review: pullFactField(pullReviewField),
            ticket: pullFactField(pullTicketField),
            mayMerge: pullMayMergeField,
            verification: { kind: "schema", module: "../github-pull-request.ts", schema: "pullVerificationSchema", type: "PullVerification", optional: true },
          },
          changed: {
            firstCommit: nonEmptyStringField,
            lastCommit: nonEmptyStringField,
            firstBranch: nonEmptyStringField,
            lastBranch: nonEmptyStringField,
          },
          "not-read": { reason: nonEmptyStringField },
          "open-pull-requests": {},
        },
      },
    },
  },
  "tracked-work.register": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.register" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      /** A `Registration` as JSON; the store's schema parses it and names the first invalid field. */
      registration: { kind: "string", pattern: `^[\\s\\S]{1,${TRACKED_WORK_REGISTRATION_MAX_LENGTH}}$` },
    },
  },
  "tracked-work.registered": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.registered" },
      requestId: usageRequestIdField,
      itemId: nonEmptyStringField,
      /** False when the project ref was already tracked; the stored item is returned unchanged. */
      created: { kind: "boolean" },
    },
  },
  "tracked-work.remove": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.remove" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      itemId: nonEmptyStringField,
    },
  },
  "tracked-work.removed": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.removed" },
      requestId: usageRequestIdField,
      /** False when the item was already gone. */
      removed: { kind: "boolean" },
      /** The items deleted; an initiative's projects that stay on the board are not among them. */
      itemIds: { kind: "array", items: nonEmptyStringField },
    },
  },
  "tracked-work.orchestrator.set": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "tracked-work.orchestrator.set" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      itemId: nonEmptyStringField,
      /** Null clears the stored name. */
      name: { kind: "string", pattern: AGENT_NAME_PATTERN, nullable: true },
    },
  },
  "tracked-work.orchestrator.saved": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "tracked-work.orchestrator.saved" },
      requestId: usageRequestIdField,
      itemId: nonEmptyStringField,
      roleMissing: { kind: "literal", value: true, optional: true },
    },
  },
  "tracked-work.workflow.set": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.workflow.set" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      itemId: nonEmptyStringField,
      /** A `WorkflowOverride` as JSON, or null to clear; the store's schema parses it and names the first invalid field. */
      value: { kind: "string", nullable: true },
    },
  },
  "tracked-work.workflow.saved": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.workflow.saved" },
      requestId: usageRequestIdField,
      itemId: nonEmptyStringField,
    },
  },
  "tracked-work.lifted-stops.get": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.lifted-stops.get" },
      requestId: usageRequestIdField,
      paneId: requiredIdentifier,
    },
  },
  "tracked-work.lifted-stops.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.lifted-stops.result" },
      requestId: usageRequestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          /** A `LiftedStops` as JSON. */
          list: { json: nonEmptyStringField },
          error: { code: { kind: "enum", values: ["not-allowed", "unavailable"] } },
        },
      },
    },
  },
  "director.startup-asks.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.startup-asks.request" },
      requestId: usageRequestIdField,
      paneId: requiredIdentifier,
    },
  },
  "director.startup-asks.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.startup-asks.result" },
      requestId: usageRequestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          open: { asks: { kind: "array", items: { kind: "object", fields: {
            id: nonEmptyStringField, title: nonEmptyStringField, machine: nonEmptyStringField,
            body: { kind: "string" }, createdAt: nonEmptyStringField,
          } } } },
          error: {
            code: { kind: "enum", values: ["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "unavailable"] },
          },
        },
      },
    },
  },
  "lane-model-settings.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "lane-model-settings.request" },
      requestId: usageRequestIdField,
      operation: { kind: "union", discriminator: "op", variants: {
        read: {},
        write: { paneId: requiredIdentifier, change: { kind: "string" } },
      } },
    },
  },
  "lane-model-settings.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "lane-model-settings.result" },
      requestId: usageRequestIdField,
      answer: { kind: "string" },
    },
  },
  "review-model-settings.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "review-model-settings.request" },
      requestId: usageRequestIdField,
      operation: { kind: "union", discriminator: "op", variants: {
        read: {},
        write: { paneId: requiredIdentifier, change: { kind: "string" } },
      } },
    },
  },
  "review-model-settings.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "review-model-settings.result" },
      requestId: usageRequestIdField,
      answer: { kind: "string" },
    },
  },
  "director.gateway.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.gateway.request" },
      requestId: usageRequestIdField,
      // Only a change names its pane, and there is no remove here. The host holds the values to the endpoint path's own schema.
      operation: {
        kind: "union",
        discriminator: "op",
        variants: {
          list: {},
          rename: { paneId: requiredIdentifier, name: { kind: "string" }, revision: { kind: "string" }, newName: { kind: "string" } },
          on: { paneId: requiredIdentifier, name: { kind: "string" }, revision: { kind: "string" } },
          off: { paneId: requiredIdentifier, name: { kind: "string" }, revision: { kind: "string" } },
        },
      },
    },
  },
  "director.gateway.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "director.gateway.result" },
      requestId: usageRequestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          // The endpoint path's answer as JSON, so its shape has one schema.
          answered: { reply: { kind: "string" } },
          error: {
            code: { kind: "enum", values: ["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-change"] },
          },
        },
      },
    },
  },
  "gateway.pause.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "gateway.pause.request" },
      requestId: usageRequestIdField,
    },
  },
  "gateway.pause.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "gateway.pause.result" },
      requestId: usageRequestIdField,
      // "none": no move is open. waitingOn names what has begun and not ended, and is empty when reached.
      state: { kind: "enum", values: ["none", "waiting", "reached"] },
      waitingOn: { kind: "array", items: { kind: "string" } },
    },
  },
  "gateway.move.agents.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "gateway.move.agents.request" },
      requestId: usageRequestIdField,
      // The busy and notKnown entries of an earlier busy answer, as it gave them; absent asks who is busy now.
      busy: { kind: "array", items: { kind: "object", fields: gatewayMoveAgentFields }, optional: true },
    },
  },
  "gateway.move.agents.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "gateway.move.agents.result" },
      requestId: usageRequestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          // notKnown holds the agents whose state isn't known; machines, those whose agents aren't listed.
          busy: {
            busy: { kind: "array", items: { kind: "object", fields: gatewayMoveAgentFields } },
            notKnown: { kind: "array", items: { kind: "object", fields: gatewayMoveAgentFields } },
            machines: { kind: "array", items: nonEmptyStringField },
          },
          stopped: {
            agents: { kind: "array", items: { kind: "object", fields: {
              ...gatewayMoveAgentFields,
              reason: { kind: "enum", values: ["gone", "restarted", "turn-cut", "not-tried", "machine-not-known"] },
            } } },
            machines: { kind: "array", items: nonEmptyStringField },
          },
          // The host can't read who belongs to the fleet, so no list would be whole.
          "fleet-not-read": {},
        },
      },
    },
  },
  "tracked-work.director.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.director.request" },
      requestId: usageRequestIdField,
      paneId: requiredIdentifier,
      operation: {
        kind: "union",
        discriminator: "action",
        variants: {
          // The address and the name carry no bound here, so a bad one gets its named refusal, after the sender check.
          add: { url: { kind: "string" } },
          "set-orchestrator": { itemId: nonEmptyStringField, name: { kind: "string", nullable: true } },
          "directed-crews": {},
          "paid-agents": {},
          machines: {},
          "move-status": {},
          "board-setting": {},
          "set-board-setting": boardSettingChangeFields,
          "workflow-setting": { itemId: nonEmptyStringField, value: { ...workflowOverrideField, optional: true } },
        },
      },
    },
  },
  "tracked-work.director.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.director.result" },
      requestId: usageRequestIdField,
      result: {
        kind: "union",
        discriminator: "kind",
        variants: {
          added: { itemId: nonEmptyStringField, linear: { kind: "literal", value: "not-read-yet" } },
          "already-tracked": { itemId: nonEmptyStringField },
          "initiative-added": { initiativeId: nonEmptyStringField },
          "initiative-already-tracked": { initiativeId: nonEmptyStringField },
          "orchestrator-set": {
            itemId: nonEmptyStringField,
            state: { kind: "enum", values: NAMED_ORCHESTRATOR_STATES },
            roleMissing: { kind: "literal", value: true, optional: true },
          },
          "orchestrator-cleared": { itemId: nonEmptyStringField },
          "directed-crews": { crews: { kind: "array", items: { kind: "string", pattern: AGENT_NAME_PATTERN } } },
          "paid-agents": { agents: { kind: "array", items: { kind: "object", fields: {
            machine: nonEmptyStringField, agent: nonEmptyStringField, paidKey: { ...nonEmptyStringField, optional: true },
            paidRecord: { kind: "enum", values: ["unreadable", "unmatched"], optional: true },
          } } } },
          "board-setting": { setting: boardSettingField },
          "workflow-setting": { current: workflowOverrideField, previous: workflowOverrideField },
          "move-status": { reading: { kind: "union", discriminator: "kind", variants: {
            journal: { id: nonEmptyStringField, direction: { kind: "enum", values: ["forward", "back"] },
              end: { kind: "enum", values: ["completed", "went-back"], nullable: true },
              step: { ...nonEmptyStringField, nullable: true }, since: nonEmptyStringField,
              next: { ...nonEmptyStringField, nullable: true }, reason: { ...nonEmptyStringField, nullable: true },
              recordProblem: { kind: "object", optional: true, fields: { path: nonEmptyStringField, reason: nonEmptyStringField } } },
            damaged: { path: nonEmptyStringField, reason: nonEmptyStringField },
            record: { role: { kind: "enum", values: ["host", "gateways"] }, number: { kind: "integer", min: 1 },
              machine: nonEmptyStringField, previousMachine: { ...nonEmptyStringField, nullable: true },
              outcome: { kind: "enum", values: ["open", "started"] }, since: nonEmptyStringField, detail: nonEmptyStringField },
            none: { detail: nonEmptyStringField },
          } } },
          machines: { machines: { kind: "array", items: { kind: "object", fields: {
            name: nonEmptyStringField, nodeId: { ...nonEmptyStringField, optional: true }, connected: { kind: "boolean" }, build: { ...nonEmptyStringField, optional: true },
            update: { ...nonEmptyStringField, optional: true }, disk: nonEmptyStringField, webAddress: { kind: "boolean", optional: true },
          } } } },
          error: {
            code: { kind: "enum", values: [
              "pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-project-address",
              "workspace-not-connected", "invalid-name", "project-not-found", "busy", "unavailable", "invalid-setting",
            ] },
          },
        },
      },
    },
  },
  /** The host's own command. A lane may not send it, and the host accepts only its own connection. */
  "tracked-work.board-setting.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.board-setting.request" },
      requestId: usageRequestIdField,
      /** Absent for a read. */
      change: { kind: "schema", module: "../tracked-work.ts", schema: "boardSettingChangeRequestSchema", type: "BoardSettingChangeRequest", optional: true },
    },
  },
  "tracked-work.board-setting.result": {
    direction: "server-to-client",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "tracked-work.board-setting.result" },
      requestId: usageRequestIdField,
      setting: boardSettingField,
    },
  },
  "tracked-work.workflow-setting.request": {
    direction: "client-to-server", unknownKeys: "strict", fields: {
      type: { kind: "literal", value: "tracked-work.workflow-setting.request" }, requestId: usageRequestIdField,
      itemId: nonEmptyStringField, value: { ...workflowOverrideField, optional: true },
    },
  },
  "tracked-work.workflow-setting.result": {
    direction: "server-to-client", unknownKeys: "strict", fields: {
      type: { kind: "literal", value: "tracked-work.workflow-setting.result" }, requestId: usageRequestIdField,
      current: workflowOverrideField, previous: workflowOverrideField,
    },
  },
  "glossary.define": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "glossary.define" },
      requestId: usageRequestIdField,
      version: { kind: "literal", value: "1" },
      term: { kind: "string", pattern: `^[\\s\\S]{1,${GLOSSARY_TERM_MAX_CHARS}}$` },
      context: { kind: "string", pattern: `^[\\s\\S]{0,${GLOSSARY_CONTEXT_MAX_CHARS}}$` },
    },
  },
  "glossary.definition": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "glossary.definition" },
      requestId: usageRequestIdField,
      /** Absent when the host has no definition; the browser then shows only its own web search link, not this one. */
      definition: { kind: "string", optional: true, pattern: `^[\\s\\S]{1,${GLOSSARY_DEFINITION_MAX_CHARS}}$` },
      learnMoreUrl: { kind: "string", pattern: `^[\\s\\S]{1,${GLOSSARY_LINK_MAX_CHARS}}$` },
      learnMoreLabel: { kind: "string", pattern: `^[\\s\\S]{1,${GLOSSARY_LINK_LABEL_MAX_CHARS}}$` },
    },
  },
  "fleet.join.answer": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "fleet.join.answer" },
      requestId: requestIdField,
      joinRequestId: { kind: "string", pattern: "^[0-9a-f]{32}$" },
      decision: { kind: "enum", values: ["approve", "deny"] },
      role: { kind: "enum", values: FLEET_NODE_ROLES, optional: true },
      crew: { kind: "string", minLength: 1, pattern: "\\S", optional: true },
    },
  },
  "fleet.join.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.join.result" },
      requestId: { ...requestIdField, optional: true },
      joinRequestId: { kind: "string", pattern: "^[0-9a-f]{32}$" },
      status: { kind: "enum", values: ["approved", "denied", "admitted", "incomplete", "failed"] },
      reason: {
        kind: "enum",
        values: [
          "Request already answered",
          "Request expired",
          "Host unavailable",
          "Waiting for host",
          "Admission failed",
          "Admission timed out",
          "Admission unconfirmed",
          "Host setup unconfirmed",
          "Only members can join",
          "Members cannot have a crew",
          "Invalid admission request",
        ],
        optional: true,
      },
      refusal: {
        kind: "enum",
        values: [
          "Unsafe protected path",
          "Protected ancestor unreadable",
          "Unsafe protected ancestor",
          "Protected directory unreadable",
          "Unsafe protected directory",
          "Protected file unreadable",
          "Unsafe protected file",
          "Protected file changed",
          "Protected read failed",
          "Invalid protected JSON",
          "Invalid host config",
          "Host config missing",
          "Install record changed",
          "Host service unavailable",
          "Host registry unavailable",
          "Host registry rejected admission",
          "Host install or admission busy",
          "Host repair required",
          "Member credential conflict",
          "Member credential missing",
          "Node already in use",
        ],
        optional: true,
      },
    },
  },
  "update.notice": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "update.notice" },
      state: { kind: "enum", values: ["begins", "ended"] },
      usualSeconds: { kind: "integer", min: 1, optional: true },
    },
  },
  "fleet.join.requests": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.join.requests" },
      requests: {
        kind: "array",
        maxItems: 8,
        items: {
          kind: "object",
          fields: {
            requestId: { kind: "string", pattern: "^[0-9a-f]{32}$" },
            nodeId: { kind: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
            machineName: { kind: "string", pattern: machineNamePattern },
            os: { kind: "enum", values: ["darwin", "linux", "win32"] },
            comparisonValue: { kind: "string", pattern: "^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$" },
            firstSeen: { kind: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" },
            lastSeen: { kind: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" },
          },
        },
      },
    },
  },
  hello: {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "hello" },
      requestId: requestIdField,
      protocolVersions: versionRangeField,
      capabilities: capabilitiesField,
      // The bearer secret a returning tab presents to keep the leases its previous connection
      // held. It is never the ownerId: that one is public, because every lease frame names it.
      // Optional because a first connection has none, and a token the sidecar cannot place is
      // answered with a freshly minted identity rather than a refusal.
      resumeToken: { ...requiredIdentifier, optional: true },
    },
  },
  "transport.drop": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "transport.drop" },
      requestId: { kind: "string", pattern: transportDropRequestIdPattern },
      source: { kind: "enum", values: ["fleet", "terminal"] },
      hop: { kind: "enum", values: ["browser-to-cloudflare", "tunnel-to-origin", "origin-to-sidecar", "unknown hop"] },
      cause: { kind: "enum", values: ["browser-offline", "cloudflare-tunnel", "sidecar-unreachable", "http-failure", "socket-closed", "socket-open-failed"] },
      startedAtMs: { kind: "integer", min: 0 },
      durationMs: { kind: "integer", min: 0 },
      closeCode: { kind: "integer", values: TRANSPORT_DROP_CLOSE_CODES, optional: true },
      closeReason: { kind: "enum", values: TRANSPORT_DROP_CLOSE_REASONS, optional: true },
      httpStatus: { kind: "integer", min: 400, max: 599, optional: true },
    },
  },
  "agent.feed.subscribe": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.feed.subscribe" },
      requestId: requestIdField,
    },
  },
  "agent.feed.unsubscribe": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.feed.unsubscribe" },
      requestId: requestIdField,
    },
  },
  // A plain terminal is named by its recorded ID alone, so no message can name its stream key.
  "pane.attach": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "pane.attach" },
      requestId: requestIdField,
      geometry: { ...paneGeometryField, optional: true },
    },
    variants: [
      { nodeId: nodeIdField, paneId: requiredIdentifier, sessionId: requiredIdentifier },
      { nodeId: nodeIdField, paneId: requiredIdentifier, occurrenceId: occurrenceIdField },
      { operatorTerminalId: terminalIdField },
    ],
  },
  "pane.resize": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "pane.resize" },
      requestId: requestIdField,
      geometry: paneResizeGeometryField,
    },
    variants: [
      { nodeId: nodeIdField, paneId: requiredIdentifier, epoch: epochField, sessionId: requiredIdentifier },
      { nodeId: nodeIdField, paneId: requiredIdentifier, epoch: epochField, occurrenceId: occurrenceIdField },
      { operatorTerminalId: terminalIdField },
    ],
  },
  "pane.detach": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "pane.detach" },
      requestId: requestIdField,
    },
    variants: [
      { nodeId: nodeIdField, paneId: requiredIdentifier, sessionId: requiredIdentifier },
      { nodeId: nodeIdField, paneId: requiredIdentifier, occurrenceId: occurrenceIdField },
      { operatorTerminalId: terminalIdField },
    ],
  },
  // A read of the pane's most recent rows on its own machine. Like attach, it holds no lease
  // and asks the daemon for its recent-source bound rather than a caller-chosen count.
  "pane.recent.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "pane.recent.read" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      paneId: requiredIdentifier,
    },
  },
  // One approved slash command for another agent. The host finds the session and writes the text itself.
  "agent.command.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "agent.command.request" },
      // A repeat of the same ID answers what the first one did and types nothing.
      requestId: requestIdField,
      nodeId: nodeIdField,
      occurrenceId: requiredIdentifier,
      command: { kind: "enum", values: ["reconnect-tools"] },
      senderRef: { ...promptSenderRefField, optional: false },
    },
  },
  // One message to another agent, by name or to the sender's parent. The host finds the target and decides.
  "agent.message.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "agent.message.request" },
      // The message's ID: a repeat answers from what the host saved and types nothing again.
      requestId: requestIdField,
      agent: { ...nonEmptyStringField, optional: true },
      machine: { ...nodeIdField, optional: true },
      parent: { kind: "boolean", optional: true },
      question: { kind: "boolean" },
      text: nonEmptyStringField,
      senderRef: { ...promptSenderRefField, optional: false },
      urgent: { kind: "schema", module: "../director-inbox.ts", schema: "liveFaultSchema", type: "LiveFault", optional: true },
    },
  },
  // Compact behind a confirmed handoff. The host runs both steps; the agent's row says which one runs.
  "agent.compact.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "agent.compact.request" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      // "anyway" sends /compact without asking the agent for its handoff.
      step: { kind: "enum", values: ["start", "cancel", "anyway"] },
    },
  },
  "lane.copies.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "lane.copies.request" },
      requestId: requestIdField,
      nodeId: { ...nodeIdField, optional: true },
    },
  },
  "agent.restarts.request": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "agent.restarts.request" },
      requestId: requestIdField,
      nodeId: { ...nodeIdField, optional: true },
      // Needs nodeId; the host refuses one without it.
      dismiss: { ...nonEmptyStringField, optional: true },
      // Both, with nodeId: act on that saved switch, then answer with the machine's list.
      switchId: { ...nonEmptyStringField, optional: true },
      switchStep: { kind: "enum", values: ["start", "cancel"], optional: true },
      next: { kind: "enum", values: SWITCH_MODEL_CHOICES, optional: true },
    },
  },
  // One page of the provider session the feed lists for a pane on that machine, keyed on the
  // session rather than the pane. Like the recent read it holds no lease. Without a cursor it
  // reads the newest items; the cursor is the connector's own opaque text.
  // The chat relies on four reader rules. 1: a read without a cursor returns the newest items, in
  // either direction. 2: a page's cursor continues in the direction the page was read, from the
  // item the page ended on. 3: a follow page that repeats anything puts its repeats first and ends
  // them with its anchor, the item its cursor continues from; every item after the anchor is new,
  // in session order. A page that carries any repeat always carries the anchor, and a page without
  // it holds only items after the cursor. When the frame budget cannot hold the repeats and the
  // anchor, the reader drops repeats (they come again on the next follow), never the anchor.
  // 4: a follow page never skips an item: its first new item is the first item after the cursor.
  // A follow whose anchor is gone is refused as cursor-stale.
  // The past conversations one machine stores for one working directory (browser protocol 30). It
  // holds no lease and changes nothing; the machine answers only list fields, never a path.
  "agent.sessions.list": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.sessions.list" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      kind: { kind: "enum", values: ["claude", "codex", "gemini", "muse"] },
      workingDirectory: nonEmptyStringField,
    },
  },
  "transcript.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "transcript.read" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      vendor: transcriptVendorField,
      cursor: { kind: "string", minLength: 1, optional: true },
      direction: { kind: "enum", values: ["before", "after"] },
      limit: { kind: "integer", min: 1, max: 200 },
    },
  },
  // One chunk of a clipped tool call's full output, starting at a UTF-8 byte offset into it (browser
  // protocol 25). The chat asks again from each chunk's nextOffset until a chunk says it is the last.
  // It holds no lease and is routed under the same listed-session rule as transcript.read.
  "transcript.item.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "transcript.item.read" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      vendor: transcriptVendorField,
      itemId: nonEmptyStringField,
      offset: { kind: "integer", min: 0 },
    },
  },
  "lease.claim": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "lease.claim" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "lease.renew": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "lease.renew" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      epoch: epochField,
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "lease.release": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "lease.release" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      epoch: epochField,
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "session.input": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "session.input" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      occurrenceId: targetOccurrenceIdField,
      epoch: epochField,
      data: nonEmptyStringField,
      // A key typed in the terminal: acked once written, without reading the pane before or after,
      // because the terminal shows its own echo. Absent means confirm the write by its echo.
      terminalKeystroke: { kind: "boolean", optional: true },
      // The operator's own input (browser protocol 31): the sidecar moves the agent to this
      // connection if another holds it, then delivers. Absent marks a terminal's reply (CAI-2454).
      takeover: { kind: "boolean", optional: true },
    },
  },
  "session.keys": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "session.keys" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      occurrenceId: targetOccurrenceIdField,
      epoch: epochField,
      data: nonEmptyStringField,
      effort: { kind: "boolean", optional: true },
      guardedStop: { kind: "boolean", optional: true },
      // The operator's Clear line: the rows of the input line he was shown.
      clearLine: { kind: "object", optional: true, fields: { rows: inputLineRowsField } },
      // The operator's Cancel: the sends they were told are waiting, all of them.
      cancelWaiting: { kind: "object", optional: true, fields: { sendIds: waitingSendIdsField } },
      // The operator's own input (browser protocol 31): the sidecar moves the agent to this
      // connection if another holds it, then delivers. Absent marks a terminal's reply (CAI-2454).
      takeover: { kind: "boolean", optional: true },
    },
  },
  "occurrence.keys": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "occurrence.keys" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      epoch: epochField,
      data: nonEmptyStringField,
      // The operator's own input (browser protocol 31): the sidecar moves the agent to this
      // connection if another holds it, then delivers. Absent marks a terminal's reply (CAI-2454).
      takeover: { kind: "boolean", optional: true },
    },
  },
  "session.prompt": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "session.prompt" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      occurrenceId: targetOccurrenceIdField,
      epoch: epochField,
      // Empty only beside attachments: the sidecar refuses a prompt with neither text nor images.
      prompt: { kind: "string" },
      sessionCommand: { kind: "literal", value: true, optional: true },
      // Images the operator attached, as canonical base64; PNG or JPEG, limits in prompt-attachments.
      attachments: promptAttachmentsField,
      // The operator's own input (browser protocol 31): the sidecar moves the agent to this
      // connection if another holds it, then delivers. Absent marks a terminal's reply (CAI-2454).
      takeover: { kind: "boolean", optional: true },
      // Optional live agent identity on a /lane machine; the sidecar pins its machine to the authenticated lane socket.
      senderRef: promptSenderRefField,
      // True marks a question, false a message that needs no answer. Absent says neither.
      expectsReply: { kind: "boolean", optional: true },
      // Optional mid-turn delivery choice; absent keeps the historical plain-Enter send.
      delivery: { kind: "enum", values: ["now", "queue"], optional: true },
    },
  },
  "report.status.get": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "report.status.get" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      reportId: { kind: "string", pattern: "^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$" },
    },
  },
  "agent.spawn": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.spawn" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      ...spawnLaunchFields,
      setupCheck: { kind: "boolean", optional: true },
      paidKey: paidKeyField,
      ticket: startTicketField,
    },
  },
  "agent.spawn.managed": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.spawn.managed" },
      requestId: requestIdField,
      ...spawnLaunchFields,
      ticket: startTicketField,
      placement: managedPlacementField,
      paidKey: paidKeyField,
    },
  },
  "agent.spawn.release": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.spawn.release" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      startAttemptId: managedStartId,
      confirmed: { kind: "boolean" },
      checkPane: { kind: "boolean", optional: true },
      confirmationToken: startReleaseToken,
    },
    refinements: [
      { kind: "field-nullability", field: "confirmationToken", when: { field: "confirmed", operator: "equals", value: true }, requirement: "non-null" },
    ],
  },
  "agent.spawn.stuck.list": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.spawn.stuck.list" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
  },
  "agent.spawn.placement": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawn.placement" },
      requestId: requestIdField,
      status: { kind: "enum", values: ["confirm", "reusable", "consumed", "replay"] },
      result: { kind: "object", optional: true, fields: spawnedFields, refinements: spawnedRefinements },
      orchestratorRole: { kind: "literal", value: "not-set", optional: true },
      offer: { ...managedOfferField, optional: true },
      nodeId: { ...nodeIdField, optional: true },
      message: { ...nonEmptyStringField, optional: true },
      reason: { ...nonEmptyStringField, optional: true },
      ended: { kind: "boolean", optional: true },
    },
  },
  "directory.list": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "directory.list" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      relativePath: { kind: "string" },
    },
  },
  "directory.resolve": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "directory.resolve" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      path: { kind: "string" },
    },
  },
  "corpus.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.read" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      relativePath: { kind: "string" },
    },
  },
  "corpus.cancel": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.cancel" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
  },
  "corpus.list": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.list" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      prefix: { kind: "string", optional: true },
      cursor: { ...corpusCursorField, optional: true },
      limit: corpusPageLimitField,
    },
  },
  "corpus.prefixes": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.prefixes" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      prefix: { kind: "string", optional: true },
      cursor: { ...corpusCursorField, optional: true },
      limit: corpusPageLimitField,
    },
  },
  "corpus.status": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.status" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
  },
  // Names no node and pins no snapshot: the one sidecar the canonical connector reports to answers.
  "corpus.publication": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.publication" },
      requestId: requestIdField,
      // The canonical node the asker's config names; a sidecar serving another answers report-foreign.
      canonicalNodeId: nonEmptyStringField,
    },
  },
  // The inbox rows are operator-session actions: a socket that did not arrive through Access is
  // refused before anything is routed, whatever it holds.
  "corpus.inbox": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.inbox" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
  },
  "corpus.approval": {
    direction: "client-to-server",
    unknownKeys: "strict",
    fields: {
      type: { kind: "literal", value: "corpus.approval" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      controlEpoch: nonEmptyStringField,
      request: {
        kind: "union", discriminator: "op",
        variants: {
          read: {},
          save: {
            saveId: { kind: "string", pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$" },
            rootId: { kind: "string", pattern: "^[a-f0-9]{64}$" },
            approvalRequired: { kind: "boolean" },
            personProof: { kind: "string", pattern: `^[\\s\\S]{1,${PERSON_CHECK_PROOF_MAX}}$`, optional: true },
          },
        },
      },
    },
  },
  "profile.read": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "profile.read" },
      requestId: requestIdField,
      epoch: { kind: "string", optional: true },
      revision: { kind: "string", optional: true },
    },
  },
  "profile.propose": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "profile.propose" },
      requestId: requestIdField,
      document: { kind: "string" },
    },
  },
  "profile.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "profile.result" },
      requestId: requestIdField,
      data: { kind: "string" },
    },
  },
  "corpus.promote": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.promote" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      stagedRelativePath: corpusStagedRelativePathField,
      // The explicit confirmation a wipe refusal asks for. Never a default.
      allowWipe: { kind: "boolean", optional: true },
    },
  },
  "corpus.discard": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "corpus.discard" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      stagedRelativePath: corpusStagedRelativePathField,
    },
  },
  // Kill names the occurrence as well as the agent, because a pane's terminal id outlives a
  // launch: without it a request minted against one launch could close its successor.
  "agent.kill": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.kill" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      paneId: requiredIdentifier,
      epoch: epochField,
      // An explicit stop (browser protocol 35): the sidecar moves the agent's lease to this
      // connection if another holds it, then closes the pane. Absent keeps the lease check as it was.
      takeover: { kind: "boolean", optional: true },
      callerPaneId: { ...requiredIdentifier, optional: true },
      withLanesLeft: { kind: "boolean", optional: true },
      callerScope: { kind: "literal", value: "crew", optional: true },
    },
  },
  "agent.parent.set": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.parent.set" },
      requestId: requestIdField, nodeId: nodeIdField, agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField, epoch: epochField,
      parentAgentId: parentAgentIdField, parentNodeId: { ...nodeIdField, nullable: true },
    },
    refinements: [
      { kind: "field-nullability", field: "parentNodeId", when: { field: "parentAgentId", operator: "equals", value: null }, requirement: "null" },
      { kind: "field-nullability", field: "parentNodeId", when: { field: "parentAgentId", operator: "not-equals", value: null }, requirement: "non-null" },
    ],
  },
  // The lane's ticket record changes and its pane does not, so no lease and no epoch.
  "agent.ticket.set": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.ticket.set" },
      requestId: requestIdField, nodeId: nodeIdField, agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField, ticket: { kind: "string", pattern: LANE_TICKET_PATTERN },
    },
  },
  // The operator keeps an agent's terminal at one size. The pane ID lets a release give it back at once.
  "agent.pane-size.set": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.pane-size.set" },
      requestId: requestIdField, nodeId: nodeIdField, paneId: requiredIdentifier,
      cairnAgentId: requiredIdentifier, keep: { kind: "boolean" },
    },
  },
  "fleet.machine.name.saved": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.machine.name.saved" },
      requestId: requestIdField,
    },
  },
  "fleet.machine.name.set": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "fleet.machine.name.set" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      name: { kind: "string" },
    },
  },
  // Rename is a write under the input lease: the session's when the feed lists one, else the
  // occurrence's. The sidecar checks the name against herdr's rule, so a bad one comes back as an
  // invalid-name result rather than a validation error.
  "agent.rename": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.rename" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      epoch: epochField,
      name: { kind: "string" },
    },
  },
  // A permission-mode switch is a write under the session's input lease: the sidecar asks the agent
  // to wrap up, stops it and resumes its conversation in the same pane in the chosen mode (CAI-2354).
  "agent.restart": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.restart" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      epoch: epochField,
      permissionMode: permissionModeField,
      // A restart for the role set now: the agent's machine reads the mode itself and ignores permissionMode.
      forRole: { kind: "literal", value: true, optional: true },
    },
  },
  // A model switch is a write under the session's input lease too. It types nothing to the agent (CAI-7663).
  "agent.model.restart": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.model.restart" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      epoch: epochField,
      ...modelPairFields,
    },
  },
  "agent.speed.restart": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.speed.restart" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      epoch: epochField,
      codexSpeed: codexSpeedField,
    },
  },
  // Forget has no session lease, so terminal, pane, and occurrence identify the starting launch.
  // The optional field carries Herdr's raw name with the pane-scoped Forget request.
  "agent.forget": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.forget" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      paneId: requiredIdentifier,
      agentName: { ...requiredIdentifier, optional: true },
    },
  },
  "agent.question.answer": {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "agent.question.answer" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      agentId: requiredIdentifier,
      questionId: requiredIdentifier,
      epoch: epochField,
      answer: nonEmptyStringField,
      // The answer is typed into the question's own text field (Claude's "Type something.") rather
      // than matched to an option label. Never inferred: a label that fails to match is refused.
      freeText: { kind: "boolean", optional: true },
      open: { kind: "boolean", optional: true },
      // The operator's own input (browser protocol 31): the sidecar moves the agent to this
      // connection if another holds it, then delivers. Absent marks a terminal's reply (CAI-2454).
      takeover: { kind: "boolean", optional: true },
    },
  },
  error: {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "error" },
      requestId: { kind: "string", minLength: 1, optional: true },
      // The rows in the input line of a refused message.
      inputLine: {
        kind: "object", optional: true,
        fields: { rows: { ...inputLineRowsField, optional: true }, tooLong: { kind: "literal", value: true, optional: true },
          clearable: { kind: "literal", value: false, optional: true }, unread: { kind: "literal", value: true, optional: true } },
      },
      operationId: corpusOperationIdField,
      code: {
        kind: "enum",
        values: [
          "validation-failed",
          "unauthorized",
          "forbidden-origin",
          "not-found",
          "machine-not-connected",
          "already-owned",
          "stale-owner",
          "no-lease",
          "input-overloaded",
          "question-stale",
          "answer-conflict",
          "feed-unavailable",
          "spawn-failed",
          "ticket-waits",
          "agent-name-taken",
          "target-not-found",
          "target-has-no-session",
          "kill-refused-by-daemon",
          "kill-not-sent",
          "resync-required",
          "delivery-unconfirmed",
          "session-command-menu-open",
          "version-mismatch",
          "unknown-message-type",
          "access-assertion-invalid",
          "not-implemented",
          "path-outside-root",
          "machine-not-local",
          "corpus-unavailable",
          "no-corpus",
          "corpus-write-refused",
          "knowledge-record-upgrade-required",
          "operation-conflict",
          "operation-capacity-exhausted",
          "not-canonical-machine",
          "canonical-unreachable",
          "corpus-inbox-refused",
          "operator-session-required",
          "too-soon",
          "reply-over-cap",
          "transcript-refused",
          "file-refused",
          "not-configured",
          "not-sent",
          "internal",
        ],
      },
      message: nonEmptyStringField,
      fieldPath: { kind: "string", minLength: 1, optional: true },
      configKey: { kind: "string", minLength: 1, optional: true },
      nodeId: { kind: "string", minLength: 1, optional: true },
      cause: { kind: "string", minLength: 1, optional: true },
      dispatch: { kind: "string", minLength: 1, optional: true },
      // The other side's own refusal code: the daemon's (such as confirmation_required) on kill-refused-by-daemon,
      // and the connector's on a spawn-failed start it refused before launch and whose pane was closed.
      daemonCode: { kind: "string", minLength: 1, optional: true },
      // Only corpus-write-refused populates this. It carries the publisher's own refusal reason,
      // kebab-cased from CorpusWriteRefusalCode by lowercasing and turning underscores into dashes.
      corpusWriteRefusal: {
        kind: "enum",
        values: [
          "no-canonical-config",
          "not-canonical-host",
          "root-is-snapshot",
          "not-authoring-root",
          "snapshot-marker-present",
          "root-unresolvable",
          "authoring-root-unresolvable",
          "destination-is-snapshot",
          "destination-escapes-authoring-root",
          "destination-unresolvable",
          "destination-dangling-symlink",
        ],
        optional: true,
      },
      // Only corpus-inbox-refused populates this: which inbox rule turned the promote or discard away.
      corpusInboxRefusal: {
        kind: "enum",
        values: [
          "entry-not-found",
          "outside-inbox",
          "collision",
          "wipe",
          "stale",
          // Retired by CAI-3411; an older peer may still send these values.
          "research-gate",
          "research-override-stale",
          "secret-detected",
          "secret-scan-failed",
        ],
        optional: true,
      },
      // Only a secret-detected refusal populates this (browser protocol 23). A finding names its kind
      // and position, never the text it matched, and the destination arrives digested and redacted.
      secretScan: {
        kind: "object",
        optional: true,
        fields: {
          findings: {
            kind: "array",
            minItems: 1,
            items: {
              kind: "object",
              fields: {
                kind: nonEmptyStringField,
                where: { kind: "enum", values: ["text", "frontmatter", "path"] },
                line: { kind: "integer", min: 1, nullable: true },
                column: { kind: "integer", min: 1, nullable: true },
              },
            },
          },
          topicProposal: { kind: "boolean" },
          destinationSha256: nonEmptyStringField,
          destinationDisplay: nonEmptyStringField,
        },
      },
      // Only transcript-refused populates this: the agent machine's reader refusal, which names what
      // failed and never where (browser protocol 24). cursor-stale means the chat must page again.
      // output-unavailable (browser protocol 25) answers only an item read: the tool call is still
      // running, or its full output is missing or lies outside the reader's confinement.
      transcriptRefusal: {
        kind: "enum",
        values: ["vendor-unsupported", "cursor-stale", "reader-unavailable", "reader-version-unsupported", "output-unavailable"],
        optional: true,
      },
      offeredVersions: { ...versionRangeField, optional: true },
      supportedVersions: { ...versionRangeField, optional: true },
    },
    // Both directions: the reason names which corpus write check fired, so it is meaningless for
    // any other code. The converse uses absent-or-null, since existing frames omit the field.
    refinements: [
      { kind: "field-nullability", field: "configKey", when: { field: "code", operator: "not-equals", value: "not-configured" }, requirement: "absent-or-null" },
      { kind: "field-nullability", field: "nodeId", when: { field: "code", operator: "not-equals", value: "not-configured" }, requirement: "absent-or-null" },
      { kind: "field-nullability", field: "cause", when: { field: "code", operator: "not-equals", value: "not-sent" }, requirement: "absent-or-null" },
      {
        kind: "field-nullability",
        field: "transcriptRefusal",
        when: { field: "code", operator: "equals", value: "transcript-refused" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "transcriptRefusal",
        when: { field: "code", operator: "not-equals", value: "transcript-refused" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "corpusWriteRefusal",
        when: { field: "code", operator: "equals", value: "corpus-write-refused" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "corpusWriteRefusal",
        when: { field: "code", operator: "not-equals", value: "corpus-write-refused" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "corpusInboxRefusal",
        when: { field: "code", operator: "equals", value: "corpus-inbox-refused" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "corpusInboxRefusal",
        when: { field: "code", operator: "not-equals", value: "corpus-inbox-refused" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "secretScan",
        when: { field: "corpusInboxRefusal", operator: "equals", value: "secret-detected" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "secretScan",
        when: { field: "corpusInboxRefusal", operator: "not-equals", value: "secret-detected" },
        requirement: "absent-or-null",
      },
    ],
  },
  "transport.drop.ack": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "transport.drop.ack" },
      requestId: { kind: "string", pattern: transportDropRequestIdPattern },
    },
  },
  "hello.ack": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "hello.ack" },
      requestId: requestIdField,
      protocolVersion: { kind: "integer", min: 1 },
      protocolVersions: versionRangeField,
      capabilities: capabilitiesField,
      nodeId: { ...nodeIdField, optional: true },
      // The owner id every lease frame names this connection by. Stated here because the client
      // has to hold it before the first lease frame, and the handshake is the one frame a client
      // cannot miss. Public: it travels in every broadcast grant, so it proves nothing.
      ownerId: requiredIdentifier,
      // The bearer secret that resumes this identity, issued only to the connection reading this
      // acknowledgement and carried by no other frame. Optional so a sidecar that issues none
      // leaves a client unable to resume rather than unable to connect.
      resumeToken: { ...requiredIdentifier, optional: true },
    },
  },
  "agent.feed.status": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.feed.status" },
      slashCommands: machineSlashCommandsField,
      machineName: { kind: "string", pattern: machineNamePattern, optional: true },
      nodeId: { ...nodeIdField, optional: true },
      os: { kind: "enum", values: ["darwin", "linux", "win32"], optional: true },
      status: { kind: "enum", values: ["feed-available", "feed-unavailable"] },
      // False while the agent list of an open feed has not arrived. Absent means the sidecar does not say.
      rosterComplete: { kind: "boolean", optional: true },
      reason: { kind: "string", minLength: 1, optional: true },
      unavailable: {
        kind: "enum",
        values: ["never-connected", "offline", "revoked", "version-mismatch"],
        optional: true,
      },
      versionMismatch: versionMismatchField,
      actionCapabilities: actionCapabilitiesField,
      // True when the machine's connector opens and lists plain terminals. Absent means no.
      terminals: { kind: "boolean", optional: true },
      corpusApprovalEpoch: { ...nonEmptyStringField, optional: true },
      // True when the machine's connector writes images attached to a prompt. Absent means no.
      promptAttachments: { kind: "boolean", optional: true },
      guardedStop: { kind: "boolean", optional: true },
      museSwitch: { kind: "boolean", optional: true },
      // True when the machine's connector clears a Claude input line. Absent means no.
      clearLine: { kind: "boolean", optional: true },
      sessionCommands: { kind: "boolean", optional: true },
      // Whether the machine's config allows a bypass spawn; absent means its connector cannot start one.
      bypass: { kind: "enum", values: ["allowed", "not-allowed"], optional: true },
      launchModels: launchModelsField,
      geminiRouteModels: geminiRouteModelsField,
      codexModelEfforts: codexModelEffortsField,
      agentCliPresence: {
        kind: "object",
        fields: {
          claude: { kind: "enum", values: ["present", "missing"], optional: true },
          codex: { kind: "enum", values: ["present", "missing"], optional: true },
          // Optional until a connector probes muse: absent means unreported, never missing.
          muse: { kind: "enum", values: ["present", "missing"], optional: true },
          gemini: { kind: "enum", values: ["present", "missing"], optional: true },
        } satisfies Readonly<Record<SupportedAgentKind, FieldTable[string]>>,
        optional: true,
      },
      launchRoutes: launchRoutesField,
      launchEnvironment: launchEnvironmentField,
      fleetSettings: fleetSettingsField,
      harness: harnessField,
      // What the machine's newest hello named since the host started; an offline machine keeps it, and after a restart has none.
      build: { ...nonEmptyStringField, optional: true },
      // Read when that machine's connector started; an absent kind is not reported.
      corpusTools: {
        kind: "object", optional: true,
        fields: {
          claude: { kind: "enum", values: ["registered", "missing"], optional: true },
          codex: { kind: "enum", values: ["registered", "missing"], optional: true },
          gemini: { kind: "enum", values: ["registered", "missing", "disabled"], optional: true },
        },
      },
      // Brings this machine to the host's Cairn build, in the shell of its own system. Absent means there is nothing to run.
      updateCommand: { ...nonEmptyStringField, optional: true },
      // The build that command installs.
      updateBuild: { ...nonEmptyStringField, optional: true },
      // Why the page has no Update for it now. Sent only beside updateCommand.
      updateBlocked: { kind: "enum", values: ["mac-password", "move-stuck", "move-unknown", "moving", "no-terminal", "updating"], optional: true },
      // On the host's own status: the newest proven build newer than the one it runs.
      hostUpdate: {
        kind: "object", optional: true,
        fields: {
          build: nonEmptyStringField,
          // Machines to update before the host, and machines that never said which protocol they speak.
          updateFirst: { kind: "array", items: nonEmptyStringField, optional: true },
          unchecked: { kind: "array", items: nonEmptyStringField, optional: true },
        },
      },
      fleetDefaultsSource: {
        kind: "object", optional: true,
        fields: {
          state: { kind: "enum", values: ["ready", "missing", "unreadable", "malformed"] },
          version: { kind: "string", minLength: 1, nullable: true },
        },
      },
      corpusHelper: {
        kind: "object", optional: true, nullable: true,
        fields: {
          state: { kind: "enum", values: ["ready", "restarting", "failing"] },
          exitsInWindow: { kind: "integer", min: 0 },
        },
      },
      corpusHost: {
        kind: "object", optional: true, nullable: true,
        fields: {
          nodeId: nonEmptyStringField,
          state: { kind: "literal", value: "host-unreachable" },
        },
      },
    },
    refinements: [
      {
        kind: "field-nullability",
        field: "unavailable",
        when: { field: "status", operator: "not-equals", value: "feed-unavailable" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "versionMismatch",
        when: { field: "unavailable", operator: "equals", value: "version-mismatch" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "versionMismatch",
        when: { field: "unavailable", operator: "not-equals", value: "version-mismatch" },
        requirement: "absent-or-null",
      },
    ],
  },
  "agent.state": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.state" },
      agentSwitch: agentSwitchField,
      codexSpeed: { ...codexSpeedField, optional: true },
      // The agent is away for its open switch: nothing reaches it until it is back.
      away: { kind: "boolean", optional: true },
      slashCommands: { ...slashCommandListField, optional: true },
      nodeId: { ...nodeIdField, optional: true },
      agentId: requiredIdentifier,
      name: requiredIdentifier,
      agentName: { ...requiredIdentifier, optional: true },
      restoredName: { ...requiredIdentifier, optional: true },
      // Null only in the starting state: a started, never-prompted agent has no session yet.
      sessionId: nullableIdentifier,
      // The pane's working directory as herdr reports it, which the page resolves relative paths
      // against (browser protocol 33). Absent when herdr reports none.
      cwd: { ...nonEmptyStringField, optional: true },
      // The owner/repo verified when the agent was launched. Absent when none was.
      githubRepo: { ...nonEmptyStringField, optional: true },
      paneId: requiredIdentifier,
      parentAgentId: parentAgentIdField,
      parentRef: parentRefField,
      parentLinksUnavailable: { kind: "boolean", optional: true },
      parentLabel: parentLabelField,
      role: agentRoleField,
      // The role the running session was started with; its hooks and MCP tools keep it until a restart.
      startedRole: agentRoleField,
      agentKind: agentKindField,
      harness: reportedHarnessField,
      model: reportedModelField,
      effort: reportedEffortField,
      launchSource: launchSourceField,
      questionId: questionIdField,
      // True when the question has a text field a free-text answer can fill. The feed sets it only
      // on a question state; it is not refined here because the generated validator is at its
      // complexity limit.
      questionAcceptsText: { kind: "boolean", optional: true },
      questionNeedsOpen: { kind: "boolean", optional: true },
      occurrenceId: occurrenceIdField,
      // The open pull request of the lane's ticket, from the host's tracked-work reads. Absent when none is known.
      reviewPullRequest: { kind: "integer", min: 1, optional: true },
      reviewQueueWaiting: { kind: "literal", value: true, optional: true },
      // Whether Linear calls the lane's ticket done or canceled, from a recent stored read. Absent when not known.
      ticketFinished: { kind: "boolean", optional: true },
      // The lane's saved start is one-shot. Stamped by the host; absent for every other row.
      oneShot: { kind: "boolean", optional: true },
      changedAt: { ...nonEmptyStringField, optional: true },
      sidecarNow: { ...nonEmptyStringField, optional: true },
      nativeRows: { kind: "integer", min: 1, optional: true },
      nativeColumns: { kind: "integer", min: 1, optional: true },
      // Whether the pane keeps one size. Stamped by the host on an agent with a Cairn ID.
      paneSize: { kind: "enum", values: ["off", "kept", "setting", "cannot-keep", "unavailable"], optional: true },
      // The Compact press the host runs, or ran a short while ago, on this conversation.
      compactPress: {
        kind: "object",
        optional: true,
        fields: {
          step: { kind: "enum", values: ["handoff", "compacting", "ended"] },
          reason: {
            kind: "enum",
            optional: true,
            values: ["compacted", "already-compacted", "not-confirmed", "out-of-date", "send-refused", "agent-changed", "cancelled",
              "compaction-unconfirmed", "compact-sent", "host-restarted"],
          },
          // What prevented the host from confirming or sending Compact.
          detail: { ...nonEmptyStringField, optional: true },
        },
      },
      apiErrorRetry: {
        kind: "union",
        optional: true,
        discriminator: "kind",
        variants: {
          waiting: { nextTryAt: { ...utcMillisecondTimestampField, optional: true } },
          continued: { continuedAt: utcMillisecondTimestampField },
          "not-curable": { label: nonEmptyStringField },
          exhausted: { reason: { kind: "enum", values: ["too-old", "tries-used"] } },
        },
      },
      // herdr's own readiness for a pane with no session yet: a Codex launch reports its session
      // only on the first turn, so a ready agent can sit at its prompt in the starting state.
      inputReady: { kind: "boolean", optional: true },
      // A sessionless agent herdr has seen reach done in this occurrence: it has completed a turn
      // and moved past its first prompt, even though herdr never reported its session
      // (CAI-2129). Parsers strip unknown keys, so older browsers simply omit it.
      hasWorked: { kind: "boolean", optional: true },
      // The Cairn agent ID a complete list bound to this agent's provider session (CAI-2034).
      // Non-null exactly when bound; absent from a sidecar or connector that predates it.
      cairnAgentId: { ...nullableIdentifier, optional: true },
      cairnAgentIdStatus: {
        kind: "enum",
        values: ["bound", "unproven", "none", "store-unreadable"],
        optional: true,
      },
      // The mode the agent's launch record asked for; the feed sends it only for bypass (CAI-2458).
      permissionMode: { ...permissionModeField, optional: true },
      livePermissionMode: { kind: "enum", values: LIVE_PERMISSION_MODES, optional: true },
      // How the newest turn ended; absent means not known, as while a turn runs.
      lastTurn: {
        kind: "object",
        optional: true,
        fields: {
          id: nonEmptyStringField,
          at: nonEmptyStringField,
          // With an error only: the newest record that shows work, in this turn or an earlier one. Missing means unknown, never "no work".
          workedAt: { ...nonEmptyStringField, optional: true },
          error: {
            kind: "object",
            optional: true,
            fields: { curable: { kind: "boolean" }, code: nonEmptyStringField, message: { kind: "string" } },
          },
        },
      },
      // Confirmed route of a Gemini lane; absent means not known.
      geminiRoute: { kind: "enum", values: ["gateway", "own-login"], optional: true },
      // The name of the paid key that the agent's conversation is recorded on, whether or not its port works.
      paidKey: { ...nonEmptyStringField, optional: true },
      // A switch is refused: the record cannot be read, or names a key that this agent was not started on.
      paidRecord: { kind: "enum", values: ["unreadable", "unmatched"], optional: true },
      // A lane's ticket from its machine's newest launched attempt. The host sends unknown when
      // that cannot be shown, including from a connector that predates the field.
      ticket: {
        kind: "union",
        optional: true,
        discriminator: "status",
        variants: { known: { key: { kind: "string", pattern: LANE_TICKET_PATTERN } }, unknown: {} },
      },
      modelObservation: {
        kind: "object",
        optional: true,
        fields: { value: { kind: "string", pattern: AGENT_REPORT_MODEL_PATTERN }, source: changingObservationSource },
      },
      effortObservation: {
        kind: "object",
        optional: true,
        fields: { value: { kind: "enum", values: AGENT_EFFORT_LEVELS }, source: changingObservationSource },
      },
      // Why the input state is unknown (CAI-2040): waiting needs a recognized empty prompt and a
      // question needs a parsed screen, so every other reading of a sessionful agent names its cause.
      unknownReason: {
        kind: "enum",
        values: [
          "screen-pending",
          "screen-unreadable",
          "screen-unparsed",
          "prompt-unrecognized",
          "not-observed",
          // A Claude agent at rest whose session file could not be read (CAI-2472).
          "background-unread",
          ...RECORD_UNKNOWN_REASONS,
        ],
        optional: true,
      },
      // Sent only as true on running: the turn ended and a background task is still running.
      background: { kind: "boolean", optional: true },
      // Sent only on waiting: the pane waits on a live run-and-notify run started at startedAt (CAI-6101).
      activeRun: {
        kind: "object",
        optional: true,
        fields: { label: nonEmptyStringField, startedAt: nonEmptyStringField },
      },
      replaces: replacesField,
      state: {
        kind: "enum",
        values: ["waiting", "blocked", "question", "running", "starting", "unknown"],
      },
    },
    refinements: [
      {
        kind: "field-nullability",
        field: "unknownReason",
        when: { field: "state", operator: "equals", value: "unknown" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "unknownReason",
        when: { field: "state", operator: "not-equals", value: "unknown" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "cairnAgentId",
        when: { field: "cairnAgentIdStatus", operator: "equals", value: "bound" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "cairnAgentId",
        when: { field: "cairnAgentIdStatus", operator: "not-equals", value: "bound" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "questionId",
        when: { field: "state", operator: "equals", value: "question" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "questionId",
        when: { field: "state", operator: "not-equals", value: "question" },
        requirement: "null",
      },
      {
        kind: "field-nullability",
        field: "sessionId",
        when: { field: "state", operator: "not-equals", value: "starting" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "sessionId",
        when: { field: "state", operator: "equals", value: "starting" },
        requirement: "null",
      },
      {
        kind: "field-nullability",
        field: "inputReady",
        when: { field: "state", operator: "not-equals", value: "starting" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "hasWorked",
        when: { field: "state", operator: "not-equals", value: "starting" },
        requirement: "absent-or-null",
      },
    ],
  },
  "agent.gone": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.gone" },
      nodeId: { ...nodeIdField, optional: true },
      agentId: requiredIdentifier,
      // Null when the departing occurrence never reached a session; consumers match on agentId.
      sessionId: nullableIdentifier,
      paneId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      reason: { kind: "enum", values: ["pane-closed", "snapshot-absent"] },
      replacedBy: replacedByField,
      // A permission switch took this launch's row: a return may carry the same session, and no other agent gets its place.
      switched: { kind: "boolean", optional: true },
    },
    refinements: [
      // A closed pane has no successor in it, and a launch that never reached a session has no
      // conversation for an open page to follow.
      {
        kind: "field-nullability",
        field: "replacedBy",
        when: { field: "reason", operator: "equals", value: "pane-closed" },
        requirement: "absent-or-null",
      },
      {
        kind: "field-nullability",
        field: "replacedBy",
        when: { field: "sessionId", operator: "equals", value: null },
        requirement: "absent-or-null",
      },
    ],
  },
  "pane.attached": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.attached" },
      requestId: requestIdField,
      sequence: sequenceField,
    },
    variants: [
      { paneId: requiredIdentifier, epoch: epochField, sessionId: requiredIdentifier },
      { paneId: requiredIdentifier, epoch: epochField, occurrenceId: occurrenceIdField },
      { operatorTerminalId: terminalIdField },
    ],
  },
  "pane.snapshot": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.snapshot" },
      requestId: requestIdField,
      epoch: epochField,
      sequence: sequenceField,
      truncated: { kind: "boolean" },
      truncationMarker: { kind: "string", optional: true },
      // The producer builds every snapshot as a baseline, so the schema refuses a diff here.
      full: { kind: "literal", value: true },
      geometry: paneGeometryField,
      epochReason: paneEpochReasonField,
      data: base64BytesField,
    },
    variants: [{ paneId: requiredIdentifier }, { operatorTerminalId: terminalIdField }],
  },
  "pane.output": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.output" },
      epoch: epochField,
      sequence: sequenceField,
      full: paneFrameFullField,
      // A repaint of the whole screen sent with full false: the page draws it at its own geometry.
      redraw: { kind: "literal", value: true, optional: true },
      geometry: paneGeometryField,
      epochReason: paneEpochReasonField,
      data: base64BytesField,
    },
    variants: [{ paneId: requiredIdentifier }, { operatorTerminalId: terminalIdField }],
  },
  "pane.resync-required": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.resync-required" },
      epoch: epochField,
      sequence: sequenceField,
      epochReason: paneEpochReasonField,
      reason: {
        kind: "enum",
        values: ["slow-consumer", "history-overflow", "stream-closed", "frame-too-large"],
      },
    },
    variants: [{ paneId: requiredIdentifier }, { operatorTerminalId: terminalIdField }],
  },
  // `geometry` is what the pane holds after the control disconnected, which may differ from the
  // request: a sole herdr shell client restores its own size on disconnect (`outcome: "reverted"`).
  // `confirmed: "rows"` means the width comes from the request, since the daemon reports rows only.
  // An absent `outcome` is a sidecar that predates it, and reads as applied.
  "pane.resized": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.resized" },
      requestId: requestIdField,
      geometry: paneResizeGeometryField,
      outcome: { kind: "enum", values: ["applied", "reverted"], optional: true },
      requested: { ...paneResizeGeometryField, optional: true },
      confirmed: { kind: "enum", values: ["rows"], optional: true },
    },
    variants: [{ nodeId: nodeIdField, paneId: requiredIdentifier }, { operatorTerminalId: terminalIdField }],
  },
  "pane.detached": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.detached" },
      requestId: requestIdField,
    },
    variants: [
      { paneId: requiredIdentifier, sessionId: requiredIdentifier },
      { paneId: requiredIdentifier, occurrenceId: occurrenceIdField },
      { operatorTerminalId: terminalIdField },
    ],
  },
  // The daemon's recent rows as it returned them. truncated is false only when the connector proved
  // these are every row herdr holds; coverage says what was proven, and is absent from an older
  // connector, so a view never presents an unproven reply as the complete history.
  "pane.recent": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "pane.recent" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      paneId: requiredIdentifier,
      text: { kind: "string" },
      truncated: { kind: "boolean" },
      coverage: { kind: "enum", values: PANE_READ_COVERAGES, optional: true },
    },
  },
  "agent.command.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.command.result" },
      requestId: requestIdField,
      // "refused" means nothing was typed.
      outcome: { kind: "enum", values: ["done", "refused", "not-confirmed"] },
      reason: { ...nonEmptyStringField, optional: true },
    },
  },
  "agent.message.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.message.result" },
      requestId: requestIdField,
      // "refused" means nothing was typed; "pending" means the host delivers it.
      outcome: { kind: "enum", values: ["delivered", "refused", "pending", "not-confirmed"] },
      reason: { ...nonEmptyStringField, optional: true },
      target: { kind: "object", optional: true, fields: { name: nonEmptyStringField, machine: nodeIdField } },
      unsearched: { kind: "array", optional: true, items: nodeIdField },
      urgentPrompt: { kind: "enum", values: ["typed", "pending", "unconfirmed"], optional: true },
    },
  },
  "agent.compact.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.compact.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["accepted", "refused"] },
      reason: { ...nonEmptyStringField, optional: true },
    },
  },
  "lane.copies.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "lane.copies.result" },
      requestId: requestIdField,
      // The host could not read which machines the fleet has, so no machine is listed.
      fleetNotRead: { kind: "boolean", optional: true },
      machines: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            nodeId: nodeIdField,
            state: { kind: "enum", values: ["listed", "no-answer"] },
            reason: { ...nonEmptyStringField, optional: true },
            copies: {
              kind: "array",
              optional: true,
              items: {
                kind: "object",
                fields: {
                  folder: nonEmptyStringField,
                  agent: nonEmptyStringField,
                  ticket: nonEmptyStringField,
                  branch: nonEmptyStringField,
                  why: nonEmptyStringField,
                  push: { ...nonEmptyStringField, optional: true },
                },
              },
            },
          },
        },
      },
    },
  },
  "agent.restarts.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.restarts.result" },
      requestId: requestIdField,
      machines: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            nodeId: nodeIdField,
            state: { kind: "enum", values: ["off", "waiting", "listed", "no-answer"] },
            since: { ...utcMillisecondTimestampField, optional: true },
            reason: { ...nonEmptyStringField, optional: true },
            /** Why a dismissal took nothing away. */
            refused: { ...nonEmptyStringField, optional: true },
            /** Nobody knows whether the switch step was done. */
            unconfirmed: { kind: "boolean", optional: true },
            entries: {
              kind: "array",
              optional: true,
              items: {
                kind: "object",
                fields: {
                  cairnAgentId: nonEmptyStringField,
                  name: { ...nonEmptyStringField, optional: true },
                  kind: nonEmptyStringField,
                  paneId: { ...requiredIdentifier, optional: true },
                  reason: nonEmptyStringField,
                  working: { kind: "boolean" },
                  command: { ...nonEmptyStringField, optional: true },
                  switch: agentSwitchField,
                },
              },
            },
          },
        },
      },
    },
  },
  // Newest first, at most 20. olderCount counts conversations found beyond entries; complete is
  // false when a bound stopped the scan, so olderCount is then a lower bound.
  "agent.sessions.listed": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.sessions.listed" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      kind: { kind: "enum", values: ["claude", "codex", "gemini", "muse"] },
      workingDirectory: nonEmptyStringField,
      entries: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            sessionId: nonEmptyStringField,
            title: nonEmptyStringField,
            lastActiveAt: nonEmptyStringField,
            profileStatus: { kind: "enum", values: CLAUDE_RESUME_PROFILE_STATUSES, optional: true },
            paidKey: { ...nonEmptyStringField, optional: true },
            // The paid record is there and cannot be read, so a resume is refused.
            paidRecord: { kind: "enum", values: ["unreadable"], optional: true },
          },
        },
      },
      olderCount: { kind: "integer", min: 0 },
      complete: { kind: "boolean" },
      unreadable: { kind: "integer", min: 0 },
    },
  },
  // reachedEnd is true when the page ends at the session's first item (reading before) or its
  // newest item at read time (reading after); cursor continues in the same direction.
  "transcript.page": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "transcript.page" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      items: { kind: "array", items: transcriptItemField },
      cursor: nonEmptyStringField,
      reachedEnd: { kind: "boolean" },
      // Only for a live operator, and only when everything waiting at the agent is their own sends.
      waiting: { ...waitingSendIdsField, optional: true },
    },
  },
  // A chunk never splits a character, so its text decodes on its own; nextOffset is where the next
  // chunk starts, in bytes, and last is true exactly when nextOffset equals totalBytes.
  "transcript.item.chunk": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "transcript.item.chunk" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      sessionId: requiredIdentifier,
      itemId: nonEmptyStringField,
      text: { kind: "string" },
      nextOffset: { kind: "integer", min: 0 },
      totalBytes: { kind: "integer", min: 0 },
      last: { kind: "boolean" },
    },
    refinements: [
      { kind: "field-order", lowerField: "nextOffset", upperField: "totalBytes" },
    ],
  },
  "lease.granted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "lease.granted" },
      nodeId: { ...nodeIdField, optional: true },
      requestId: requestIdField,
      ownerId: requiredIdentifier,
      epoch: epochField,
      expiresAt: nonEmptyStringField,
      expiresInMilliseconds: { kind: "integer", min: 1, optional: true },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "lease.rejected": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "lease.rejected" },
      nodeId: { ...nodeIdField, optional: true },
      requestId: requestIdField,
      reason: {
        kind: "enum",
        values: ["already-owned", "stale-owner", "no-lease"],
      },
      ownerId: { kind: "string", minLength: 1, optional: true },
      epoch: { kind: "integer", min: 1, optional: true },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "lease.released": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "lease.released" },
      nodeId: { ...nodeIdField, optional: true },
      requestId: { kind: "string", minLength: 1, optional: true },
      epoch: epochField,
      reason: { kind: "enum", values: ["released", "expired", "disconnected"] },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  // One frame for the whole move: the lease leaves the replaced key and sits on sessionId at this
  // epoch. Splitting it into a release plus a grant let a client act on half of it (CAI-1807).
  "lease.transferred": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "lease.transferred" },
      nodeId: { ...nodeIdField, optional: true },
      sessionId: requiredIdentifier,
      ownerId: requiredIdentifier,
      epoch: epochField,
      expiresAt: nonEmptyStringField,
      expiresInMilliseconds: { kind: "integer", min: 1, optional: true },
    },
    variants: [
      { replacedOccurrenceId: occurrenceIdField },
      { replacedSessionId: requiredIdentifier },
    ],
  },
  "input.accepted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "input.accepted" },
      requestId: requestIdField,
      sessionId: requiredIdentifier,
      epoch: epochField,
    },
  },
  "keys.accepted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "keys.accepted" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      deliveryNote: { kind: "string", minLength: 1, optional: true },
      // Answers a cancelWaiting request.
      cancel: { kind: "enum", values: CANCEL_OUTCOMES, optional: true },
      // Answers a clearLine request: the rows that stand in the input line now.
      inputLine: {
        kind: "object", optional: true,
        fields: { rows: { ...inputLineRowsField, optional: true }, tooLong: { kind: "literal", value: true, optional: true },
          clearable: { kind: "literal", value: false, optional: true }, unread: { kind: "literal", value: true, optional: true } },
      },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  // The prompt's started stage: the agent was seen acting on it, and startedBy names what was seen.
  // A starting agent's first prompt has no session yet, so it is addressed by node and occurrence.
  "prompt.accepted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "prompt.accepted" },
      requestId: requestIdField,
      nodeId: { ...nodeIdField, optional: true },
      epoch: epochField,
      deliveryNote: { kind: "string", minLength: 1, optional: true },
      startedBy: { kind: "enum", values: ["working", "text"] },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  // The prompt's bytes were written to the pane; the agent has not been seen acting on it. It is
  // progress only: prompt.accepted, prompt.pending or error still settles the request.
  "prompt.delivered": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "prompt.delivered" },
      requestId: requestIdField,
      sessionId: requiredIdentifier,
      epoch: epochField,
    },
  },
  "report.status": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "report.status" },
      requestId: requestIdField,
      attemptId: { ...askIdField, optional: true },
      status: { kind: "enum", values: ["queued", "not-sent", "possibly-written", "written", "unknown"] },
      holdMs: { kind: "integer", min: 0, optional: true },
      held: { kind: "boolean", optional: true },
    },
  },
  // The bounded wait ended with the prompt written and never seen acting: it settles the request
  // without a start, and the note says why the pane could not be read when that was the cause.
  "prompt.pending": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "prompt.pending" },
      requestId: requestIdField,
      nodeId: { ...nodeIdField, optional: true },
      epoch: epochField,
      waitedMs: { kind: "integer", min: 0 },
      deliveryNote: { kind: "string", minLength: 1, optional: true },
      // From a readable input box only: true when it still held the prompt after the Enter nudge,
      // false when it was empty. Absent when the box was unreadable or held other text.
      promptInComposer: { kind: "boolean", optional: true },
    },
    variants: [
      { sessionId: requiredIdentifier },
      { occurrenceId: occurrenceIdField },
    ],
  },
  "question.answer.accepted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "question.answer.accepted" },
      requestId: requestIdField,
      agentId: requiredIdentifier,
      questionId: requiredIdentifier,
      outcome: { kind: "enum", values: ["written", "partial-delivery"] },
    },
  },
  "agent.spawned": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawned" },
      requestId: requestIdField,
      ...spawnedFields,
      orchestratorRole: { kind: "literal", value: "not-set", optional: true },
    },
    refinements: spawnedRefinements,
  },
  // The daemon accepted agent.start and the pane exists; the agent has not been seen yet. It is
  // progress only: agent.spawned, agent.spawn.pending or error still settles the request.
  "agent.spawn.delivered": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawn.delivered" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      name: requiredIdentifier,
      paneId: requiredIdentifier,
    },
  },
  // The bounded wait ended with the spawn delivered and no agent on the feed. It settles the
  // request without a started agent, and the pane is left open because it may still start.
  "agent.spawn.pending": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawn.pending" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      name: requiredIdentifier,
      paneId: requiredIdentifier,
      waitedMs: { kind: "integer", min: 0 },
      // Said only when the asked-for Orchestrator role could not be saved.
      orchestratorRole: { kind: "literal", value: "not-set", optional: true },
    },
  },
  "agent.spawn.release.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawn.release.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      startAttemptId: managedStartId,
      outcome: { kind: "enum", values: ["confirm", "operator-release"] },
      confirmationToken: startReleaseToken,
      paneVerified: { kind: "boolean", optional: true },
      reservation: {
        kind: "object",
        optional: true,
        fields: {
          name: { kind: "string" },
          kind: requiredIdentifier,
          phase: { kind: "enum", values: ["create", "start", "live"] },
          paneId: { ...requiredIdentifier, optional: true },
        },
      },
      message: { kind: "string", minLength: 1, optional: true },
    },
    refinements: [
      { kind: "field-nullability", field: "confirmationToken", when: { field: "outcome", operator: "equals", value: "confirm" }, requirement: "non-null" },
      { kind: "field-nullability", field: "reservation", when: { field: "outcome", operator: "equals", value: "confirm" }, requirement: "non-null" },
    ],
  },
  "agent.spawn.stuck.listed": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.spawn.stuck.listed" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      starts: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            startAttemptId: managedStartId,
            name: { kind: "string" },
            paneId: { ...requiredIdentifier, optional: true },
            createdAt: { ...utcMillisecondTimestampField, optional: true },
            liveAt: { ...utcMillisecondTimestampField, optional: true },
            held: { kind: "boolean", optional: true },
            reason: { ...nonEmptyStringField, optional: true },
            settled: { kind: "boolean", optional: true },
          },
        },
      },
    },
  },
  "directory.listing": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "directory.listing" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      relativePath: { kind: "string" },
      directories: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            name: nonEmptyStringField,
            relativePath: { kind: "string" },
          },
        },
      },
      truncated: { kind: "boolean" },
    },
    variants: [
      { absolutePath: nonEmptyStringField },
      { displayName: nonEmptyStringField },
    ],
  },
  "directory.resolved": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "directory.resolved" },
      requestId: requestIdField,
      nodeId: nodeIdField,
    },
    variants: [
      {
        relativePath: { kind: "string" },
        absolutePath: nonEmptyStringField,
      },
      {
        relativePath: { kind: "string" },
      },
      {
        reason: {
          kind: "enum",
          values: ["outside_root", "not_found", "not_directory", "invalid"],
        },
      },
    ],
  },
  "corpus.document": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.document" },
      requestId: requestIdField,
      relativePath: { kind: "string" },
      content: { kind: "string" },
      source: corpusFolderSourceField,
      readAt: utcMillisecondTimestampField,
    },
  },
  "corpus.listing": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.listing" },
      requestId: requestIdField,
      prefix: { kind: "string" },
      cursor: { ...corpusCursorField, optional: true },
      nextCursor: { ...corpusCursorField, nullable: true },
      documents: {
        kind: "array",
        items: corpusDocumentEntryField,
      },
      truncated: { kind: "boolean" },
      source: corpusFolderSourceField,
      readAt: utcMillisecondTimestampField,
    },
  },
  "corpus.prefixListing": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.prefixListing" },
      requestId: requestIdField,
      prefix: { kind: "string" },
      cursor: { ...corpusCursorField, optional: true },
      nextCursor: { ...corpusCursorField, nullable: true },
      directDocumentCount: { kind: "integer", min: 0 },
      prefixes: {
        kind: "array",
        items: corpusPrefixEntryField,
      },
      truncated: { kind: "boolean" },
      countsComplete: { kind: "boolean" },
      source: corpusFolderSourceField,
      readAt: utcMillisecondTimestampField,
    },
  },
  "corpus.state": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.state" },
      requestId: requestIdField,
      source: corpusFolderSourceField,
      readAt: utcMillisecondTimestampField,
    },
  },
  "corpus.publication.state": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.publication.state" },
      requestId: requestIdField,
      // The canonical node this sidecar's evidence is about, or null when its config names none.
      canonicalNodeId: { ...nonEmptyStringField, nullable: true },
      evidence: corpusPublicationEvidenceField,
    },
  },
  "corpus.approval.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.approval.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      controlEpoch: nonEmptyStringField,
      result: {
        kind: "union", discriminator: "outcome",
        variants: {
          state: { rootId: nonEmptyStringField, approvalRequired: { kind: "boolean" }, unproved: { kind: "string", optional: true } },
          "invalid-policy": {},
          "operator-session-required": {},
          unsupported: {},
          "wrong-root": {},
          refused: { reason: { kind: "string", optional: true } },
          "audit-failed": {},
          unknown: {},
        },
      },
    },
  },
  "corpus.inbox.listing": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.inbox.listing" },
      requestId: requestIdField,
      entries: { kind: "array", items: corpusInboxEntryField },
    },
  },
  "corpus.promoted": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.promoted" },
      requestId: requestIdField,
      stagedRelativePath: corpusStagedRelativePathField,
      promotesTo: nonEmptyStringField,
      // The live document landed either way; these report leftovers, not a failed promotion.
      stagedCleanupFailed: { kind: "boolean" },
      lockReleaseFailed: { kind: "boolean" },
      proposals: corpusPromotedProposalsField,
    },
  },
  "corpus.discarded": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "corpus.discarded" },
      requestId: requestIdField,
      stagedRelativePath: corpusStagedRelativePathField,
    },
  },
  // The correlated daemon result, and never a death: accepted means the daemon returned success
  // for the close, unknown means the write may have landed and no trustworthy reply came back.
  // Death is agent.gone for the same occurrence, which may arrive before this message.
  "agent.kill.ack": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.kill.ack" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      sessionId: requiredIdentifier,
      paneId: requiredIdentifier,
      daemonResult: { kind: "enum", values: ["accepted", "unknown"] },
      // Present only when an agent.kill.report will follow: milliseconds from this ack until
      // the first report is due. Past it with no report, the client reads the report as missing.
      reportDueMs: { kind: "integer", min: 0, optional: true },
    },
  },
  // The bounded wait ended without a departure. post-reset-occupant means an occupant was
  // observed after a feed reconnect and the kill was not confirmed, which is location-neutral
  // and is never a claim that the original launch is still running.
  "agent.kill.stalled": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.kill.stalled" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      sessionId: requiredIdentifier,
      paneId: requiredIdentifier,
      waitedMs: { kind: "integer", min: 0 },
      evidence: { kind: "enum", values: ["departure-timeout", "post-reset-occupant"] },
    },
  },
  // What an accepted kill removed, read from the machine's process table before the close and
  // again after it (CAI-2039). It always follows its ack, and at most one revision 2 replaces it,
  // when a departure is confirmed after a first report that could not confirm one. departure
  // names only evidence in hand; a pid is gone only when an ok re-read proves it.
  "agent.kill.report": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.kill.report" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      sessionId: requiredIdentifier,
      paneId: requiredIdentifier,
      revision: { kind: "integer", min: 1, max: 2 },
      departure: {
        kind: "enum",
        values: ["pane-closed-seen", "pane-exited-seen", "snapshot-absent", "not-confirmed"],
      },
      departureReason: {
        kind: "enum",
        values: ["stalled", "post-reset-occupant", "feed-unavailable", "deadline"],
        optional: true,
      },
      verdict: {
        kind: "enum",
        values: ["not-observed", "survivors", "not-fully-observed", "none-running"],
      },
      fullyRemoved: { kind: "boolean" },
      agentProcess: { kind: "enum", values: ["gone", "running", "unobserved"] },
      agentIdentified: { kind: "boolean" },
      agentProvider: { kind: "enum", values: ["antigravity"], optional: true },
      coverage: { kind: "enum", values: ["complete", "partial"] },
      captureReason: { kind: "string", minLength: 1, optional: true },
      rereadReason: { kind: "string", minLength: 1, optional: true },
      unobservedCount: { kind: "integer", min: 0 },
      survivors: { kind: "array", items: killReportProcessField },
      zombies: { kind: "array", items: killReportProcessField },
      sampledAt: { kind: "string", minLength: 1, optional: true },
      rereadAt: { kind: "string", minLength: 1, optional: true },
    },
    refinements: [
      {
        kind: "field-nullability",
        field: "departureReason",
        when: { field: "departure", operator: "equals", value: "not-confirmed" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "departureReason",
        when: { field: "departure", operator: "not-equals", value: "not-confirmed" },
        requirement: "absent-or-null",
      },
    ],
  },
  // What the forget did, or why it named no target. Transport and fence failures travel as error.
  "agent.forget.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.forget.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      kind: {
        kind: "enum",
        values: ["pane_closed", "record_dropped", "unknown_agent", "no_leg", "live_agent", "record_kept"],
      },
    },
  },
  "agent.parent.set.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.parent.set.result" },
      requestId: requestIdField, nodeId: nodeIdField, agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField, feedDueMs: { kind: "integer", min: 1 },
      outcome: { kind: "enum", values: ["updated", "parent-not-found", "not-orchestrator", "self-parent", "cycle", "agent-starting", "unsupported", "write-failed", "stale-fence", "stale-leg", "stale-daemon-generation", "budget-expired", "budget-too-large", "cancelled"] },
    },
  },
  "agent.pane-size.set.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.pane-size.set.result" },
      requestId: requestIdField,
      outcome: { kind: "enum", values: ["done", "unavailable"] },
    },
  },
  // A refusal by the machine and a write it did not confirm travel as error.
  "agent.ticket.set.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.ticket.set.result" },
      requestId: requestIdField, nodeId: nodeIdField, agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      outcome: { kind: "enum", values: ["updated", "not-lane", "unbound", "unsupported"] },
    },
  },
  // What herdr did with a rename. Lease, transport and fence failures travel as error. The rail
  // shows the new name only once the feed reports it.
  "agent.rename.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.rename.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      outcome: {
        kind: "enum",
        values: ["renamed", "invalid-name", "name-taken", "agent-starting", "unsupported"],
      },
      name: { kind: "string" },
      // How long the client waits for the feed to show a renamed agent's new name before
      // marking the rename unconfirmed; matches the sidecar's kill departure window.
      feedDueMs: { kind: "integer", min: 1 },
    },
  },
  "agent.restart.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.restart.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      permissionMode: permissionModeField,
      outcome: { kind: "enum", values: AGENT_RESTART_OUTCOMES },
      sessionId: { ...nonEmptyStringField, optional: true },
      switchId: { ...nonEmptyStringField, optional: true },
    },
  },
  "agent.model.restart.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.model.restart.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      ...modelPairFields,
      outcome: { kind: "enum", values: AGENT_MODEL_RESTART_OUTCOMES },
      sessionId: { ...nonEmptyStringField, optional: true },
      switchId: { ...nonEmptyStringField, optional: true },
    },
  },
  "agent.speed.restart.result": {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "agent.speed.restart.result" },
      requestId: requestIdField,
      nodeId: nodeIdField,
      agentId: requiredIdentifier,
      occurrenceId: occurrenceIdField,
      codexSpeed: codexSpeedField,
      outcome: { kind: "enum", values: AGENT_RESTART_OUTCOMES },
      sessionId: { ...nonEmptyStringField, optional: true },
      switchId: { ...nonEmptyStringField, optional: true },
    },
  },
} as const satisfies WireMessageTable;
