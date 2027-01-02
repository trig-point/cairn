import type {
  DirectorReport,
  DirectorStatus,
  DirectorEntryBody,
  HostInboxEntry,
  LiveFault,
} from "../director-inbox.ts";
import type {
  PullRequestAuthorship,
} from "../pull-request-authorship.ts";
import type {
  MergeCheckAnswer,
  VerdictScope,
  PacketSummaries,
  PullVerification,
} from "../github-pull-request.ts";
import type {
  WorkflowOverride,
  BoardSettingChangeRequest,
} from "../tracked-work.ts";
export type LocalSignInsChangedMessage = {
  type: "local-sign-ins-changed";
  requestId?: string | undefined;
};

export type FleetHealthGetMessage = {
  type: "fleet.health.get";
  requestId: string;
  version: "1";
};

export type FleetHealthSnapshotMessage = {
  type: "fleet.health.snapshot";
  requestId: string;
  version: "1";
  readings: Array<{
    kind: string;
    nodeId: string;
    route?: string | undefined;
    source: string;
    state: "live" | "unavailable" | "unknown" | "stale" | "unsupported" | "disabled";
    reason?: "feed-unavailable" | "probe-failed" | "probe-timeout" | "no-reading" | "expired" | "upgrade-needed" | "not-configured" | "member-offline" | "no-accounts" | undefined;
    ageMs: number;
    expiresInMs: number;
  }>;
  laneCredentials?: Array<{
    nodeId: string;
    agent: "claude" | "codex";
    setup: "present" | "missing" | "unknown";
    qualification: "allowed" | "unavailable" | "unknown";
    authMode: "own-login" | "gateway" | "configured-route" | "pane-key" | "unknown";
    cliVersion?: string | undefined;
    providerAcceptance: "unverified";
    ageMs: number;
    expiresInMs: number;
    localSignIn?: {
      state: "signed-in" | "signed-out" | "unknown" | "stale";
      source: "launch-preflight" | "local-status";
      ageMs: number;
      expiresInMs: number;
    } | undefined;
  }> | undefined;
  reviewCredentials?: Array<{
    nodeId: string;
    seat: "codex-gpt-6.2-sol" | "sonnet" | "conventions" | "musewonder-1.0";
    requiredAuthMode: "codex-chatgpt-file" | "claude-first-party" | "unknown";
    platform: "supported" | "process-containment-unavailable" | "isolation-unqualified" | "unknown";
    policy: "allowed" | "unavailable" | "unknown";
    version: "qualified" | "unsupported" | "unknown";
    cliVersion?: string | undefined;
    login: "signed-in" | "unqualified" | "unknown" | "stale";
    providerAcceptance: "unverified";
    ageMs: number;
    expiresInMs: number;
  }> | undefined;
  disks?: Array<{
    nodeId: string;
    name: string;
    use: "state" | "lanes";
    space?: {
      freeBytes: number;
      totalBytes: number;
      limitBytes: number;
      low: boolean;
      recovered: boolean;
    } | undefined;
    ageMs: number;
    expiresInMs: number;
  }> | undefined;
  gatewayKeyFailures?: Array<{
    nodeId: string;
    balancer: "claude" | "codex" | "gemini";
    reason: "no-answer" | "refused" | "unavailable" | "install-unreadable" | "container-unreachable" | "container-mismatch" | "store-unreadable" | "delete-unconfirmed" | "key-left" | "key-not-given";
    removedNodeIds: Array<string>;
    withoutKeyNodeIds: Array<string>;
  }> | undefined;
  agentReportDiagnostics?: Array<{
    nodeId: string;
    agentKind: "claude" | "codex" | "muse" | "gemini";
    receiptFailureCount: number;
    unknownShapeCount: number;
    unverifiedVersion: boolean;
  }> | undefined;
};

export type TerminalOpenMessage = {
  type: "terminal.open";
  requestId: string;
  id: string;
  nodeId: string;
  workingDirectory: string;
  label?: string | undefined;
};

export type TerminalKeysMessage = {
  type: "terminal.keys";
  requestId: string;
  id: string;
  data: string;
};

export type TerminalKeysAcceptedMessage = {
  type: "terminal.keys.accepted";
  requestId: string;
  id: string;
};

export type TerminalCloseMessage = {
  type: "terminal.close";
  requestId: string;
  id: string;
  stopUpdate?: true | undefined;
};

export type TerminalListSubscribeMessage = {
  type: "terminal.list.subscribe";
  requestId: string;
};

export type TerminalOpenedMessage = {
  type: "terminal.opened";
  requestId: string;
  terminal: {
    id: string;
    nodeId: string;
    folder: string;
    label: string;
    openedAt: number;
    state: "pending" | "open";
    paneId?: string | undefined;
    terminalId?: string | undefined;
  };
};

export type TerminalClosedMessage = {
  type: "terminal.closed";
  requestId: string;
  id: string;
  alreadyGone: boolean;
};

export type TerminalListMessage = {
  type: "terminal.list";
  requestId: string;
  terminals: Array<{
    id: string;
    nodeId: string;
    folder: string;
    label: string;
    openedAt: number;
    state: "pending" | "open";
    paneId?: string | undefined;
    terminalId?: string | undefined;
  }>;
};

export type TerminalRecentReadMessage = {
  type: "terminal.recent.read";
  requestId: string;
  id: string;
};

export type TerminalRecentMessage = {
  type: "terminal.recent";
  requestId: string;
  id: string;
  text: string;
  truncated: boolean;
  coverage?: "complete" | "limit-reached" | "screen-only" | "unconfirmed" | undefined;
};

export type FleetRailGroupsRequestMessage = {
  type: "fleet.rail-groups.request";
  requestId: string;
  operation: ({
    action: "read";
  } | {
    action: "replace";
    groups: Array<{
      id: string;
      name: string;
      memberIds: Array<string>;
      expanded: boolean;
    }>;
  } | {
    action: "import";
    groups: Array<{
      id: string;
      name: string;
      memberIds: Array<string>;
      expanded: boolean;
    }>;
  });
};

export type FleetRailGroupsSnapshotMessage = {
  type: "fleet.rail-groups.snapshot";
  requestId?: string | undefined;
  groups: Array<{
    id: string;
    name: string;
    memberIds: Array<string>;
    expanded: boolean;
  }>;
};

export type AgentRolesRequestMessage = {
  type: "agent.roles.request";
  requestId: string;
  operation: ({
    action: "list";
  } | {
    action: "set";
    ref: {
      kind: "cairn" | "session";
      node: string;
      value: string;
    };
    role: "orchestrator" | "lane" | "director";
  } | {
    action: "clear";
    ref: {
      kind: "cairn" | "session";
      node: string;
      value: string;
    };
  });
};

export type AgentRolesSnapshotMessage = {
  type: "agent.roles.snapshot";
  requestId?: string | undefined;
  entries: Array<{
    ref: {
      kind: "cairn" | "session";
      node: string;
      value: string;
    };
    role: "orchestrator" | "lane" | "director";
    updatedAt: string;
    setByDirector?: {
      ref: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      name: string | null;
    } | undefined;
  }>;
};

export type DirectorRoleRequestMessage = {
  type: "director.role.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "set";
    nodeId: string;
    occurrenceId: string;
  } | {
    action: "clear";
    nodeId: string;
    occurrenceId: string;
  });
};

export type DirectorRoleResultMessage = {
  type: "director.role.result";
  requestId: string;
  outcome: "done" | "refused";
  reason?: string | undefined;
};

export type DirectorPaneSizeRequestMessage = {
  type: "director.pane-size.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "read";
    nodeId: string;
    occurrenceId: string;
  } | {
    action: "keep";
    nodeId: string;
    occurrenceId: string;
  } | {
    action: "release";
    nodeId: string;
    occurrenceId: string;
  });
};

export type DirectorPaneSizeResultMessage = {
  type: "director.pane-size.result";
  requestId: string;
  outcome: "done" | "refused";
  state?: "off" | "kept" | "setting" | "cannot-keep" | undefined;
  reason?: string | undefined;
};

export type DirectorCrewRequestMessage = {
  type: "director.crew.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "add";
    crew: string;
  } | {
    action: "remove";
    crew: string;
  });
};

export type DirectorCrewResultMessage = {
  type: "director.crew.result";
  requestId: string;
  outcome: "done" | "refused";
  reason?: string | undefined;
};

export type RepositoryRenameRequestMessage = {
  type: "repository.rename.request";
  requestId: string;
  operation: ({
    action: "renamed";
    from: string;
    to: string;
  } | {
    action: "forget";
    name: string;
  });
};

export type RepositoryRenameResultMessage = {
  type: "repository.rename.result";
  requestId: string;
  outcome: "done" | "refused";
  reason: string;
};

export type DirectorInboxRequestMessage = {
  type: "director.inbox.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "post";
    id: string;
    body: DirectorReport;
  } | {
    action: "read";
  } | {
    action: "ack";
    id: string;
  } | {
    action: "escalate";
    id: string;
  } | {
    action: "status-put";
    body: DirectorStatus;
  } | {
    action: "status-read";
  });
};

export type DirectorInboxResultMessage = {
  type: "director.inbox.result";
  requestId: string;
  result: ({
    kind: "entry";
    entry: {
      id: string;
      sender: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      director: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      postedAt: string;
      body: DirectorEntryBody;
      acknowledgedAt: string | null;
      askId: string | null;
      readAt?: string | undefined;
      wakeProblem?: string | undefined;
    };
  } | {
    kind: "unread";
    entries: Array<{
      id: string;
      sender: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      director: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      postedAt: string;
      body: DirectorEntryBody;
      acknowledgedAt: string | null;
      askId: string | null;
      readAt?: string | undefined;
      wakeProblem?: string | undefined;
    }>;
    hasMore: boolean;
  } | {
    kind: "status-saved";
  } | {
    kind: "status";
    snapshots: Array<{
      sender: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      body: DirectorStatus;
    }>;
  } | {
    kind: "error";
    code: "unauthenticated" | "unauthorized" | "invalid" | "not-found" | "conflict" | "inbox-full" | "unavailable";
    detail?: string | undefined;
  });
};

export type FleetAgentsRequestMessage = {
  type: "fleet-agents-request";
  requestId: string;
  paneId: string;
};

export type FleetAgentsResultMessage = {
  type: "fleet-agents-result";
  requestId: string;
  result: ({
    kind: "fleet";
    agents: Array<({
      detail: "full";
      machine: string;
      name: string;
      role: "director" | "orchestrator" | "lane" | "unknown";
      parent: ({
        kind: "named";
        name: string;
      } | {
        kind: "none";
      } | {
        kind: "unknown";
      });
      state: "working" | "background" | "idle" | "in PR" | "waiting for batch" | "waiting on run" | "question" | "blocked" | "starting" | "running" | "checking the screen" | "input unknown, screen not read" | "input unknown" | "activity unknown" | null;
      stateSeconds: number | null;
      ticket: string | null;
      unread: number | null;
      model: string | null;
      provider: string | null;
    } | {
      detail: "summary";
      machine: string;
      name: string;
      state: "working" | "background" | "idle" | "in PR" | "waiting for batch" | "waiting on run" | "question" | "blocked" | "starting" | "running" | "checking the screen" | "input unknown, screen not read" | "input unknown" | "activity unknown" | null;
      laneCount: number | null;
      laneMachines: Array<string> | null;
    })>;
    disconnected: Array<string> | null;
    unknownMachines: Array<string> | null;
    unplaced: number | null;
  } | {
    kind: "error";
    detail: string;
  });
};

export type AgentInboxRequestMessage = {
  type: "agent.inbox.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "read";
    box?: "lanes" | "orchestrators" | undefined;
    cursor?: string | undefined;
  } | {
    action: "ack";
    ids: Array<string>;
  });
};

export type AgentInboxResultMessage = {
  type: "agent.inbox.result";
  requestId: string;
  result: ({
    kind: "entries";
    entries: Array<HostInboxEntry>;
    nextCursor?: string | undefined;
    hasMore: boolean;
  } | {
    kind: "acked";
    results: Array<{
      id: string;
      status: "acked" | "already-acked" | "not-found";
    }>;
  } | {
    kind: "error";
    code: "unauthenticated" | "unauthorized" | "invalid" | "not-found" | "conflict" | "unavailable";
    detail?: string | undefined;
  });
};

export type AgentPreviousConversationRequestMessage = {
  type: "agent.previous-conversation.request";
  requestId: string;
  paneId: string;
  cursor?: string | undefined;
};

export type AgentPreviousConversationResultMessage = {
  type: "agent.previous-conversation.result";
  requestId: string;
  result: ({
    kind: "page";
    items: Array<({
      kind: "you";
      itemId: string;
      revision: number;
      recordedAt: string | null;
      text: string;
      clip: {
        clipped: boolean;
        shownBytes?: number | undefined;
        totalBytes?: number | undefined;
      };
      abandoned: boolean;
      sender?: {
        kind: "operator" | "director" | "orchestrator" | "lane" | "automation";
        relation?: "your" | "other" | undefined;
        name?: string | undefined;
        machine?: string | undefined;
        via?: "web" | "ask" | undefined;
      } | undefined;
      images?: Array<{
        id: string;
        type: "png" | "jpeg";
        sizeBytes: number;
        state: "kept" | "gone" | "not-kept";
      }> | undefined;
      sends?: Array<string> | undefined;
      canceled?: boolean | undefined;
    } | {
      kind: "agent";
      itemId: string;
      revision: number;
      recordedAt: string | null;
      text: string;
      clip: {
        clipped: boolean;
        shownBytes?: number | undefined;
        totalBytes?: number | undefined;
      };
      abandoned: boolean;
    } | {
      kind: "tool";
      itemId: string;
      revision: number;
      recordedAt: string | null;
      toolName: string;
      inputSummary: string;
      text: string | null;
      clip: {
        clipped: boolean;
        shownBytes?: number | undefined;
        totalBytes?: number | undefined;
      };
      abandoned: boolean;
      noFullOutput?: boolean | undefined;
      failed?: boolean | undefined;
    } | {
      kind: "divider";
      itemId: string;
      revision: number;
      recordedAt: string | null;
      reason: "compaction" | "rewind" | "tools-reconnected";
      sender?: {
        kind: "operator" | "director" | "orchestrator" | "lane" | "automation";
        relation?: "your" | "other" | undefined;
        name?: string | undefined;
        machine?: string | undefined;
        via?: "web" | "ask" | undefined;
      } | undefined;
    })>;
    cursor: string;
    reachedEnd: boolean;
  } | {
    kind: "error";
    code: "unauthenticated" | "caller-not-live" | "identity-unproven" | "no-predecessor" | "record-unreadable" | "operator-only" | "visibility-unreadable" | "machine-not-connected" | "not-found" | "reader-unavailable";
    detail: string;
  });
};

export type WorkflowChangeRequestMessage = {
  type: "workflow-change.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "send";
    repository: string;
    branch: string;
    head: string;
    title: string;
    ticket?: string | undefined;
    reason?: string | undefined;
    files: Array<{
      path: string;
      change: "added" | "changed" | "deleted";
      text?: string | undefined;
    }>;
  } | {
    action: "list";
  } | {
    action: "withdraw";
    id: string;
  });
};

export type WorkflowChangeResultMessage = {
  type: "workflow-change.result";
  requestId: string;
  result: ({
    kind: "saved";
    change: {
      id: string;
      version: number;
      repository: string;
      branch: string;
      title: string;
      files: Array<{
        path: string;
        change: "added" | "changed" | "deleted";
      }>;
      state: "open" | "withdrawn" | "sent";
      updatedAt: string;
    };
  } | {
    kind: "list";
    changes: Array<{
      id: string;
      version: number;
      repository: string;
      branch: string;
      title: string;
      files: Array<{
        path: string;
        change: "added" | "changed" | "deleted";
      }>;
      state: "open" | "withdrawn" | "sent";
      updatedAt: string;
    }>;
  } | {
    kind: "error";
    code: "unauthenticated" | "invalid" | "not-found" | "unavailable";
    detail: string;
  });
};

export type DesignDecisionRequestMessage = {
  type: "design-decision.request";
  requestId: string;
  action: "list" | "add" | "build" | "pivot";
  paneId?: string | undefined;
  offset?: number | undefined;
  id?: string | undefined;
  words?: string | undefined;
  saidAt?: string | undefined;
  covers?: string | undefined;
  proof?: string | undefined;
  message?: string | undefined;
  machine?: string | undefined;
  ask?: string | undefined;
  noMessageReason?: string | undefined;
  conversation?: string | undefined;
  tickets?: Array<string> | undefined;
  different?: boolean | undefined;
  tried?: string | undefined;
  showed?: string | undefined;
  evidence?: string | undefined;
  instead?: string | undefined;
  end?: boolean | undefined;
};

export type ReceiptCheckRequestMessage = {
  type: "receipt-check.request";
  requestId: string;
  words: string;
  message?: string | undefined;
  ask?: string | undefined;
};

export type ReceiptCheckResultMessage = {
  type: "receipt-check.result";
  requestId: string;
  result: ({
    kind: "checked";
    check: {
      result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
      how?: "said" | "chosen" | "not-known" | undefined;
      reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
      text?: string | undefined;
      textLength?: number | undefined;
      question?: string | undefined;
      questionLength?: number | undefined;
    };
  } | {
    kind: "error";
    code: "unauthenticated" | "invalid" | "refused" | "unavailable";
    detail: string;
  });
};

export type DesignDecisionResultMessage = {
  type: "design-decision.result";
  requestId: string;
  result: ({
    kind: "saved";
    decision: {
      id: string;
      words: string;
      chose?: string | undefined;
      proposal?: string | undefined;
      replaces?: string | undefined;
      question?: string | undefined;
      saidAt: string;
      receipt: ({
        kind: "message";
        id: string;
        machine: string;
      } | {
        kind: "ask";
        id: string;
      } | {
        kind: "none";
        reason: string;
        conversation: string;
      });
      covers: string;
      proof: string;
      tickets: Array<{
        key: string;
        state: "open" | "canceled" | "done" | "not-found" | "unread";
      }>;
      check: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        at?: string | undefined;
      };
      nobodyBuilds: boolean;
      writtenBy?: string | undefined;
      node: string;
      writtenAt: string;
    };
  } | {
    kind: "same";
    decision: {
      id: string;
      words: string;
      chose?: string | undefined;
      proposal?: string | undefined;
      replaces?: string | undefined;
      question?: string | undefined;
      saidAt: string;
      receipt: ({
        kind: "message";
        id: string;
        machine: string;
      } | {
        kind: "ask";
        id: string;
      } | {
        kind: "none";
        reason: string;
        conversation: string;
      });
      covers: string;
      proof: string;
      tickets: Array<{
        key: string;
        state: "open" | "canceled" | "done" | "not-found" | "unread";
      }>;
      check: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        at?: string | undefined;
      };
      nobodyBuilds: boolean;
      writtenBy?: string | undefined;
      node: string;
      writtenAt: string;
    };
  } | {
    kind: "asked";
    askId: string;
    outcome: string;
  } | {
    kind: "list";
    decisions: Array<{
      id: string;
      words: string;
      chose?: string | undefined;
      proposal?: string | undefined;
      replaces?: string | undefined;
      question?: string | undefined;
      saidAt: string;
      receipt: ({
        kind: "message";
        id: string;
        machine: string;
      } | {
        kind: "ask";
        id: string;
      } | {
        kind: "none";
        reason: string;
        conversation: string;
      });
      covers: string;
      proof: string;
      tickets: Array<{
        key: string;
        state: "open" | "canceled" | "done" | "not-found" | "unread";
      }>;
      check: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        at?: string | undefined;
      };
      nobodyBuilds: boolean;
      writtenBy?: string | undefined;
      node: string;
      writtenAt: string;
    }>;
    total: number;
    nextOffset?: number | undefined;
  } | {
    kind: "error";
    code: "unauthenticated" | "invalid" | "not-found" | "unavailable" | "unreadable";
    detail: string;
  });
};

export type PullRequestAgentRequestMessage = {
  type: "pull-request-agent.request";
  requestId: string;
  paneId?: string | undefined;
  repository: string;
  number: number;
  operation: ({
    action: "read";
  } | {
    action: "name";
    agent?: string | undefined;
    machine?: string | undefined;
  } | {
    action: "opened";
  });
};

export type PullRequestAgentFindMessage = {
  type: "pull-request-agent.find";
  requestId: string;
  repository: string;
  headOid: string;
  baseBranch: string;
};

export type PullRequestAgentResultMessage = {
  type: "pull-request-agent.result";
  requestId: string;
  result: ({
    kind: "answer";
    repository: string;
    number?: number | undefined;
    state: "worker" | "orchestrator" | "nobody" | "not-open" | "not-known";
    agents: Array<{
      name: string;
      node: string;
      ticket?: string | undefined;
    }>;
    authorship?: PullRequestAuthorship | undefined;
    reason?: string | undefined;
  } | {
    kind: "named";
    repository: string;
    name: string;
    node: string;
  } | {
    kind: "error";
    code: "unauthenticated" | "invalid" | "refused" | "already-named" | "unavailable";
    detail: string;
  });
};

export type OperatorRulingRequestMessage = {
  type: "operator.ruling.request";
  requestId: string;
  operation: ({
    action: "list";
    includeEnded: boolean;
    withTexts?: boolean | undefined;
    cursor?: {
      storeId: string;
      revision: number;
      offset: number;
    } | undefined;
  } | {
    action: "add";
    entry: {
      id: string;
      kind: "temporary" | "standing" | "work-bound";
      rule: string;
      raw: {
        words?: string | undefined;
        at: string;
        session: string | null;
        option?: string | undefined;
      };
      until?: string | undefined;
      work?: Array<string> | undefined;
      setAt: string;
      setBy: string;
      unavailable?: Array<string> | undefined;
      scope?: Array<string> | undefined;
      clearedAt?: string | undefined;
      clearedReason?: string | undefined;
      confirmed?: {
        words: string;
        at: string;
        session: string;
        card: string;
      } | undefined;
      earlierScopes?: Array<{
        scope?: Array<string> | undefined;
        confirmed: {
          words: string;
          at: string;
          session: string;
          card: string;
        };
      }> | undefined;
      retired?: {
        words: string;
        at: string;
        session: string;
      } | undefined;
      legacy?: true | undefined;
    };
    rawSource?: ({
      kind: "message";
      id: string;
      machine: string;
    } | {
      kind: "ask";
      id: string;
    } | {
      kind: "none";
      reason: string;
      conversation: string;
    }) | undefined;
    confirmedSource?: ({
      kind: "message";
      id: string;
      machine: string;
    } | {
      kind: "ask";
      id: string;
    } | {
      kind: "none";
      reason: string;
      conversation: string;
    }) | undefined;
  } | {
    action: "clear";
    id: string;
    setAt: string;
    clearedAt: string;
    clearedReason?: string | undefined;
    words?: string | undefined;
    source?: ({
      kind: "message";
      id: string;
      machine: string;
    } | {
      kind: "ask";
      id: string;
    } | {
      kind: "none";
      reason: string;
      conversation: string;
    }) | undefined;
  } | {
    action: "retire";
    id: string;
    retired: {
      words: string;
      at: string;
      session: string;
    };
    source?: ({
      kind: "message";
      id: string;
      machine: string;
    } | {
      kind: "ask";
      id: string;
    } | {
      kind: "none";
      reason: string;
      conversation: string;
    }) | undefined;
  } | {
    action: "scope";
    id: string;
    scope: Array<string>;
    confirmed?: {
      words: string;
      at: string;
      session: string;
      card: string;
    } | undefined;
    source?: ({
      kind: "message";
      id: string;
      machine: string;
    } | {
      kind: "ask";
      id: string;
    } | {
      kind: "none";
      reason: string;
      conversation: string;
    }) | undefined;
  } | {
    action: "import";
    entries: Array<{
      id: string;
      kind: "temporary" | "standing" | "work-bound";
      rule: string;
      raw: {
        words?: string | undefined;
        at: string;
        session: string | null;
        option?: string | undefined;
      };
      until?: string | undefined;
      work?: Array<string> | undefined;
      setAt: string;
      setBy: string;
      unavailable?: Array<string> | undefined;
      scope?: Array<string> | undefined;
      clearedAt?: string | undefined;
      clearedReason?: string | undefined;
      confirmed?: {
        words: string;
        at: string;
        session: string;
        card: string;
      } | undefined;
      earlierScopes?: Array<{
        scope?: Array<string> | undefined;
        confirmed: {
          words: string;
          at: string;
          session: string;
          card: string;
        };
      }> | undefined;
      retired?: {
        words: string;
        at: string;
        session: string;
      } | undefined;
      legacy?: true | undefined;
    }>;
  });
};

export type OperatorRulingResultMessage = {
  type: "operator.ruling.result";
  requestId: string;
  result: ({
    kind: "list";
    storeId: string;
    revision: number;
    entries: Array<{
      entry: {
        id: string;
        kind: "temporary" | "standing" | "work-bound";
        rule: string;
        raw: {
          words?: string | undefined;
          at: string;
          session: string | null;
          option?: string | undefined;
        };
        until?: string | undefined;
        work?: Array<string> | undefined;
        setAt: string;
        setBy: string;
        unavailable?: Array<string> | undefined;
        scope?: Array<string> | undefined;
        clearedAt?: string | undefined;
        clearedReason?: string | undefined;
        confirmed?: {
          words: string;
          at: string;
          session: string;
          card: string;
        } | undefined;
        earlierScopes?: Array<{
          scope?: Array<string> | undefined;
          confirmed: {
            words: string;
            at: string;
            session: string;
            card: string;
          };
        }> | undefined;
        retired?: {
          words: string;
          at: string;
          session: string;
        } | undefined;
        legacy?: true | undefined;
      };
      origin: {
        machine: string;
        receivedAt: string;
      };
      receipts?: {
        raw: {
          result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
          how?: "said" | "chosen" | "not-known" | undefined;
          reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
          text?: string | undefined;
          textLength?: number | undefined;
          question?: string | undefined;
          questionLength?: number | undefined;
          words?: string | undefined;
        };
        confirmed?: {
          result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
          how?: "said" | "chosen" | "not-known" | undefined;
          reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
          text?: string | undefined;
          textLength?: number | undefined;
          question?: string | undefined;
          questionLength?: number | undefined;
          words?: string | undefined;
        } | undefined;
        ended?: {
          result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
          how?: "said" | "chosen" | "not-known" | undefined;
          reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
          text?: string | undefined;
          textLength?: number | undefined;
          question?: string | undefined;
          questionLength?: number | undefined;
          words?: string | undefined;
        } | undefined;
        earlier: Array<{
          result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
          how?: "said" | "chosen" | "not-known" | undefined;
          reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
          text?: string | undefined;
          textLength?: number | undefined;
          question?: string | undefined;
          questionLength?: number | undefined;
          words?: string | undefined;
        }>;
      } | undefined;
      textsLeftOut?: boolean | undefined;
    }>;
    nextOffset: number | null;
  } | {
    kind: "entry";
    entry: {
      id: string;
      kind: "temporary" | "standing" | "work-bound";
      rule: string;
      raw: {
        words?: string | undefined;
        at: string;
        session: string | null;
        option?: string | undefined;
      };
      until?: string | undefined;
      work?: Array<string> | undefined;
      setAt: string;
      setBy: string;
      unavailable?: Array<string> | undefined;
      scope?: Array<string> | undefined;
      clearedAt?: string | undefined;
      clearedReason?: string | undefined;
      confirmed?: {
        words: string;
        at: string;
        session: string;
        card: string;
      } | undefined;
      earlierScopes?: Array<{
        scope?: Array<string> | undefined;
        confirmed: {
          words: string;
          at: string;
          session: string;
          card: string;
        };
      }> | undefined;
      retired?: {
        words: string;
        at: string;
        session: string;
      } | undefined;
      legacy?: true | undefined;
    };
    origin: {
      machine: string;
      receivedAt: string;
    };
    revision: number;
    changed: boolean;
    receipts?: {
      raw: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        words?: string | undefined;
      };
      confirmed?: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        words?: string | undefined;
      } | undefined;
      ended?: {
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        words?: string | undefined;
      } | undefined;
      earlier: Array<{
        result: "found" | "not-in-words" | "not-from-operator" | "unreadable" | "not-checked";
        how?: "said" | "chosen" | "not-known" | undefined;
        reason?: "before-version" | "key" | "sender-not-confirmed" | "no-message-id" | undefined;
        text?: string | undefined;
        textLength?: number | undefined;
        question?: string | undefined;
        questionLength?: number | undefined;
        words?: string | undefined;
      }>;
    } | undefined;
    notes?: Array<string> | undefined;
  } | {
    kind: "import";
    storeId: string;
    revision: number;
    imported: number;
    unchanged: number;
  } | {
    kind: "error";
    code: "not-host" | "unauthenticated" | "digest-mismatch" | "conflict" | "invalid" | "too-large" | "clock-skew" | "not-found" | "busy";
    detail?: string | undefined;
  });
};

export type OperatorAskRequestMessage = {
  type: "operator.ask.request";
  requestId: string;
  operation: ({
    action: "post";
    id: string;
    crew: string;
    title: string;
    body: string;
    options: Array<string>;
    pane?: string | undefined;
    ticket?: string | undefined;
    reviewRound?: {
      repository: string;
      pr: number;
      round: number;
      checkpoint?: number | undefined;
    } | undefined;
    reviewAnswers?: Array<string> | undefined;
    command?: {
      nodeId: string;
      folder: string;
      text: string;
    } | undefined;
  } | {
    action: "update";
    id: string;
    body: string;
  } | {
    action: "withdraw";
    id: string;
  } | {
    action: "get";
    id: string;
  } | {
    action: "list";
    offset: number;
  } | {
    action: "answer";
    id: string;
    answer: string;
    updatedAt: string;
    option?: string | undefined;
    attachments?: Array<{
      data: string;
    }> | undefined;
    personProof?: string | undefined;
  } | {
    action: "retry";
    id: string;
  } | {
    action: "get-director";
  } | {
    action: "set-directed";
    crew: string;
    directed: boolean;
  } | {
    action: "set-crew-repositories";
    repositories: Array<string>;
  } | {
    action: "set-director";
    ref: {
      kind: "cairn" | "session";
      node: string;
      value: string;
    };
    occurrenceId: string;
    expected: string | null;
  } | {
    action: "post-answer";
    id: string;
    crew: string;
    title: string;
    question: string;
    body: string;
    pane?: string | undefined;
  } | {
    action: "get-answer";
    id: string;
  } | {
    action: "open-answer";
    id: string;
  } | {
    action: "list-answers";
    offset: number;
  } | {
    action: "list-decisions";
    ended: boolean;
  });
};

export type OperatorAskRunMessage = {
  type: "operator.ask.run";
  requestId: string;
  askId: string;
  runId: string;
  updatedAt: string;
  endedRunId?: string | undefined;
};

export type OperatorAskOutputMessage = {
  type: "operator.ask.output";
  requestId: string;
  askId: string;
};

export type MachineUpdateRunMessage = {
  type: "machine.update.run";
  requestId: string;
  nodeId: string;
  runId: string;
  build: string;
  endedRunId?: string | undefined;
};

export type MachineUpdateCheckMessage = {
  type: "machine.update.check";
  requestId: string;
  nodeId: string;
  runId: string;
};

export type MachineUpdateOutputMessage = {
  type: "machine.update.output";
  requestId: string;
  nodeId: string;
};

export type MachineUpdateSubscribeMessage = {
  type: "machine.update.subscribe";
  requestId: string;
};

export type MachineUpdateResultMessage = {
  type: "machine.update.result";
  requestId: string;
  result: ({
    kind: "run";
    run: {
      id: string;
      state: "opening" | "sending" | "running" | "exited" | "ended" | "not-started";
      exitCode?: number | undefined;
      note?: string | undefined;
      terminalId?: string | undefined;
      nodeId: string;
      wantedBuild: string;
      reportedBuild?: string | undefined;
      check?: {
        state: "checking" | "passed" | "failed";
        fault?: "build" | "outside" | "uncertain" | undefined;
        code?: string | undefined;
        reason?: string | undefined;
      } | undefined;
    };
  } | {
    kind: "output";
    nodeId: string;
    runId: string;
    output: string;
  });
};

export type MachineUpdateListMessage = {
  type: "machine.update.list";
  requestId: string;
  runs: Array<{
    id: string;
    state: "opening" | "sending" | "running" | "exited" | "ended" | "not-started";
    exitCode?: number | undefined;
    note?: string | undefined;
    terminalId?: string | undefined;
    nodeId: string;
    wantedBuild: string;
    reportedBuild?: string | undefined;
    check?: {
      state: "checking" | "passed" | "failed";
      fault?: "build" | "outside" | "uncertain" | undefined;
      code?: string | undefined;
      reason?: string | undefined;
    } | undefined;
  }>;
};

export type OperatorAskResultMessage = {
  type: "operator.ask.result";
  requestId?: string | undefined;
  result: ({
    kind: "list";
    asks: Array<{
      id: string;
      crew: string;
      title: string;
      createdAt: string;
      machine: string;
      status: "open" | "answered" | "withdrawn";
    }>;
    openCount: number;
    nextOffset: number | null;
    unreadAnswers?: number | undefined;
  } | {
    kind: "detail";
    link: string | null;
    folderUnchecked?: boolean | undefined;
    ask: {
      id: string;
      crew: string;
      title: string;
      createdAt: string;
      machine: string;
      status: "open" | "answered" | "withdrawn";
      body: string;
      options: Array<string>;
      updatedAt: string;
      answer: string | null;
      answerImages?: Array<{
        id: string;
        type: "png" | "jpeg";
        sizeBytes: number;
        state: "kept" | "gone" | "not-kept";
      }> | undefined;
      ticket?: string | undefined;
      reviewRound?: {
        repository: string;
        pr: number;
        round: number;
        checkpoint: number;
      } | undefined;
      reviewAnswers?: Array<string> | undefined;
      command?: {
        nodeId: string;
        folder: string;
        text: string;
      } | undefined;
      githubRepo?: string | undefined;
      run?: {
        id: string;
        state: "opening" | "sending" | "running" | "exited" | "ended" | "not-started";
        exitCode?: number | undefined;
        note?: string | undefined;
        terminalId?: string | undefined;
      } | undefined;
      reviewReceipt?: "pending" | "saved" | "unavailable" | "already-approved" | undefined;
      decision?: string | undefined;
      decisionOutcome?: string | undefined;
      startup?: {
        nodeId: string;
        agentId: string;
        occurrenceId: string;
      } | undefined;
      delivery?: "sending" | "delivered" | "not-delivered" | "unconfirmed" | undefined;
      deliveryPane?: string | undefined;
      deliveryAgent?: string | undefined;
      deliveryReason?: string | undefined;
      deliveryCheckedAt?: string | undefined;
      retryableDelivery?: boolean | undefined;
      deliveryInputLine?: {
        rows?: Array<string> | undefined;
        tooLong?: true | undefined;
        unread?: true | undefined;
        clearable?: false | undefined;
        sessionId?: string | undefined;
        occurrenceId?: string | undefined;
      } | undefined;
      directorDelivery?: {
        delivery?: "sending" | "delivered" | "not-delivered" | "unconfirmed" | undefined;
        deliveryPane?: string | undefined;
        deliveryAgent?: string | undefined;
        deliveryReason?: string | undefined;
        deliveryCheckedAt?: string | undefined;
        retryableDelivery?: boolean | undefined;
        deliveryInputLine?: {
          rows?: Array<string> | undefined;
          tooLong?: true | undefined;
          unread?: true | undefined;
          clearable?: false | undefined;
          sessionId?: string | undefined;
          occurrenceId?: string | undefined;
        } | undefined;
        machine?: string | undefined;
      } | undefined;
    };
  } | {
    kind: "answers";
    answers: Array<{
      id: string;
      crew: string;
      title: string;
      createdAt: string;
      machine: string;
      question: string;
      readAt: string | null;
    }>;
    unreadCount: number;
    nextOffset: number | null;
  } | {
    kind: "answer";
    link: string | null;
    answer: {
      id: string;
      crew: string;
      title: string;
      createdAt: string;
      machine: string;
      question: string;
      readAt: string | null;
      body: string;
      githubRepo?: string | undefined;
    };
  } | {
    kind: "director";
    designation: {
      ref: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      label: string | null;
      updatedAt: string;
    } | null;
    directed: Array<string>;
    state: "Live" | "Gone" | "Machine unavailable" | "Not set" | "Pane unavailable";
    canSet: boolean;
    crewAdds?: Array<{
      crew: string;
      by: string | null;
      at: string;
    }> | undefined;
    crewRepositories?: Array<string> | undefined;
    knownRepositories?: Array<string> | undefined;
    candidates: Array<{
      ref: {
        kind: "cairn" | "session";
        node: string;
        value: string;
      };
      name: string | null;
      paneId: string;
      occurrenceId: string;
    }>;
  } | {
    kind: "decisions";
    decisions: Array<{
      id: string;
      words: string;
      chose?: string | undefined;
      proposal?: string | undefined;
      how?: "said" | "chosen" | "not-known" | undefined;
      saidAt: string;
      tickets: Array<string>;
      writtenBy?: string | undefined;
      node: string;
      openAsk?: string | undefined;
      replaces?: string | undefined;
      question?: string | undefined;
      ended?: {
        at: string;
        question: string;
        replacedBy?: string | undefined;
      } | undefined;
    }>;
  } | {
    kind: "run";
    askId: string;
    run: {
      id: string;
      state: "opening" | "sending" | "running" | "exited" | "ended" | "not-started";
      exitCode?: number | undefined;
      note?: string | undefined;
      terminalId?: string | undefined;
    };
  } | {
    kind: "output";
    askId: string;
    runId: string;
    exitCode?: number | undefined;
    output: string;
  });
};

export type UsageGetMessage = {
  type: "usage.get";
  requestId: string;
  version: number;
  limits?: true | undefined;
  resetNews?: true | undefined;
  museResetNews?: true | undefined;
  museUsage?: true | undefined;
};

export type UsageSnapshotMessage = {
  type: "usage.snapshot";
  requestId: string;
  snapshot: string;
  balancers?: {
    claude?: {
      machine?: string | undefined;
    } | undefined;
    codex?: {
      machine?: string | undefined;
    } | undefined;
    gemini?: {
      machine?: string | undefined;
    } | undefined;
  } | undefined;
};

export type TrackedWorkPageGetMessage = {
  type: "tracked-work.page.get";
  requestId: string;
  version: "1";
  request: string;
};

export type TrackedWorkPageSnapshotMessage = {
  type: "tracked-work.page.snapshot";
  requestId: string;
  page: string;
};

export type TrackedWorkSummaryGetMessage = {
  type: "tracked-work.summary.get";
  requestId: string;
  version: "1";
  request: string;
};

export type TrackedWorkSummarySnapshotMessage = {
  type: "tracked-work.summary.snapshot";
  requestId: string;
  summary: string;
};

export type TrackedWorkSliceGetMessage = {
  type: "tracked-work.slice.get";
  requestId: string;
  version: "1";
  request: string;
};

export type TrackedWorkSliceSnapshotMessage = {
  type: "tracked-work.slice.snapshot";
  requestId: string;
  slice: string;
};

export type TrackedWorkMayStartGetMessage = {
  type: "tracked-work.may-start.get";
  requestId: string;
  version: "1";
  key: string;
};

export type TrackedWorkMayStartResultMessage = {
  type: "tracked-work.may-start.result";
  requestId: string;
  answer: ({
    kind: "ready";
    first?: {
      ticket: string;
      title: string;
    } | undefined;
    lifted?: {
      id: string;
      by: string;
    } | undefined;
  } | {
    kind: "already-started";
  } | {
    kind: "design-decision";
    message: string;
  } | {
    kind: "finished";
  } | {
    kind: "waits-for-task";
    task: string;
    ticket: string | null;
    title: string;
  } | {
    kind: "waits-for-event";
    event: string;
    heldBy?: "plan" | "ticket" | undefined;
  } | {
    kind: "waits-for-blocker";
    blockers: Array<string>;
  } | {
    kind: "not-in-plan";
    repository: string;
    ref: string | null;
    file: string;
  } | {
    kind: "no-project";
  } | {
    kind: "project-not-on-board";
  } | {
    kind: "project-has-no-plan";
  } | {
    kind: "not-read";
    reason: string;
  });
};

export type TrackedWorkPullRequestMergeCheckMessage = {
  type: "tracked-work.pull-request.merge-check";
  requestId: string;
  repository: string;
  number: number;
  headSha: string;
};

export type TrackedWorkPullRequestMergeCheckResultMessage = {
  type: "tracked-work.pull-request.merge-check.result";
  requestId: string;
  answer: MergeCheckAnswer;
};

export type TrackedWorkPullRequestGetMessage = {
  type: "tracked-work.pull-request.get";
  requestId: string;
  version: "1";
  repository: string;
  number?: number | undefined;
  includeOpenPullRequests?: boolean | undefined;
};

export type TrackedWorkPullRequestResultMessage = {
  type: "tracked-work.pull-request.result";
  requestId: string;
  openPullRequests?: {
    lastGoodAt: string | null;
    failure: string | null;
    pulls: Array<{
      number: number;
      head: string;
      base: string;
      changedAt: string;
      bundle: boolean;
      mayMerge?: {
        answer: "may-merge" | "waits" | "inconclusive";
        ruleVersion: number;
        decisionsHash?: string | undefined;
        factsAt: string;
        watchingOnly: true;
        note: string;
        scope: VerdictScope;
        packets: PacketSummaries;
        reviewNeed?: {
          status: "answered" | "calculating" | "could-not-decide";
          required: "none" | "quick" | "full";
          reasons: Array<string>;
          achieved?: "neither" | "quick" | "full" | undefined;
          creditedBasis?: string | undefined;
        } | undefined;
        reasons: Array<{
          kind: "conflict" | "mergeable-unknown" | "required-checks-not-read" | "checks-not-read" | "in-merge-queue" | "required-check" | "review" | "serious-findings" | "repair-check" | "review-size" | "pr-size" | "pr-size-not-read" | "readiness" | "design-decision" | "design-decision-not-read" | "verification-packet";
          missing: string;
          owner: "pull-request-agent" | "orchestrator" | "github-ci";
          decisionId?: string | undefined;
          line?: string | undefined;
          evidenceHash?: string | undefined;
          decisionWords?: string | undefined;
          decisionDate?: string | undefined;
          chose?: string | undefined;
          proposal?: string | undefined;
          cause?: string | undefined;
          check?: {
            name: string;
            app: number | null;
            answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
            reason?: string | undefined;
            checkRun?: number | undefined;
            workflowRun?: number | undefined;
          } | undefined;
          reviewState?: "held" | "findings-not-recorded" | "not-recorded" | "no-result" | "not-read" | undefined;
          reviewed?: string | undefined;
          shortfall?: {
            repository: string;
            pr: number;
            head: string;
            targetBranch: string;
            mergeBase: string;
            required: "none" | "quick" | "full";
            achieved: "neither" | "quick" | "full" | null;
            deficits: Array<string>;
          } | undefined;
          prSize?: {
            lines: number;
            limit: number;
          } | undefined;
          findings?: Array<{
            commit: string;
            round: string;
            id: string;
            summary: string;
            critical?: boolean | undefined;
            touches?: Array<"security" | "keys" | "money" | "concurrency" | "data-migration"> | undefined;
            ticket?: string | undefined;
            ground?: string | undefined;
          }> | undefined;
          openHolds?: Array<{
            machine: string;
            runId: string;
            commit: string;
            reviewer: string;
          }> | undefined;
          unrecordedRuns?: Array<{
            machine: string;
            runId: string;
            commit: string;
          }> | undefined;
          repair?: {
            result: "pass" | "fail" | "not-checked" | "not-read" | "not-needed";
            cause?: string | undefined;
            pr: number;
            head: string;
            targetBranch: string;
            reviewDigest?: string | undefined;
          } | undefined;
        }>;
        declaredWrong: Array<{
          commit: string;
          round: string;
          id: string;
          summary: string;
          critical?: boolean | undefined;
          touches?: Array<"security" | "keys" | "money" | "concurrency" | "data-migration"> | undefined;
          ticket?: string | undefined;
          ground?: string | undefined;
          by: string | null;
          reason: string;
        }>;
        declinedHolds: Array<{
          machine: string;
          runId: string;
          commit: string;
          reviewer: string;
          reason: string;
          recordedBy?: string | undefined;
        }>;
      } | undefined;
    }>;
  } | undefined;
  answer: ({
    kind: "reading";
    commit: string;
    branch: string;
    headReadAt: string;
    verifiedAt: string;
    required: ({
      kind: "read";
      value: Array<{
        name: string;
        app: number | null;
        sources: Array<"rule" | "protection">;
      }>;
      readAt: string;
    } | {
      kind: "not-read";
      reason: string;
    });
    checks: ({
      kind: "read";
      value: ({
        answer: "conflict";
        checks?: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }> | undefined;
        inQueue?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
        listNotRead?: string | undefined;
      } | {
        answer: "nothing-required";
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
      } | {
        answer: "failed";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "not-read";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "timed_out";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "cancelled";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "stale";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "action_required";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "running";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "missing";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "from-queue";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "skipped";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "neutral";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      } | {
        answer: "passed";
        checks: Array<{
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        }>;
        inQueue?: true | undefined;
        conflictUnknown?: true | undefined;
        mergeCommitIncomplete?: true | undefined;
      });
      readAt: string;
    } | {
      kind: "not-read";
      reason: string;
    });
    review: ({
      kind: "read";
      value: ({
        kind: "round";
        round: {
          number: number;
          result: "SHIP" | "HOLD" | "no-result" | "findings-not-recorded" | "not-recorded";
          commit: string;
          at: string;
          worst: "critical" | "high" | "medium" | "low" | "none" | "not-recorded";
          touches: Array<"security" | "keys" | "money" | "concurrency" | "data-migration" | "not-recorded">;
          missing?: Array<string> | undefined;
          targetBranch: string | null;
          note?: string | undefined;
        };
      } | {
        kind: "none-for-this-commit";
        olderCommit: string | null;
      });
      readAt: string;
    } | {
      kind: "not-read";
      reason: string;
    });
    ticket: ({
      kind: "read";
      value: ({
        kind: "no-stored-link";
      } | {
        kind: "linked";
        link: {
          key: string;
          readAt: string;
        };
        state: ({
          kind: "read";
          value: {
            key: string;
            title: string;
            status: {
              name: string;
              category: "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled";
            };
            project: string | null;
            updatedAt: string;
          };
          readAt: string;
        } | {
          kind: "not-read";
          reason: string;
        });
        otherLinksNotRead?: string | undefined;
      });
      readAt: string;
    } | {
      kind: "not-read";
      reason: string;
    });
    mayMerge: {
      answer: "may-merge" | "waits" | "inconclusive";
      ruleVersion: number;
      decisionsHash?: string | undefined;
      factsAt: string;
      watchingOnly: true;
      note: string;
      scope: VerdictScope;
      packets: PacketSummaries;
      reviewNeed?: {
        status: "answered" | "calculating" | "could-not-decide";
        required: "none" | "quick" | "full";
        reasons: Array<string>;
        achieved?: "neither" | "quick" | "full" | undefined;
        creditedBasis?: string | undefined;
      } | undefined;
      reasons: Array<{
        kind: "conflict" | "mergeable-unknown" | "required-checks-not-read" | "checks-not-read" | "in-merge-queue" | "required-check" | "review" | "serious-findings" | "repair-check" | "review-size" | "pr-size" | "pr-size-not-read" | "readiness" | "design-decision" | "design-decision-not-read" | "verification-packet";
        missing: string;
        owner: "pull-request-agent" | "orchestrator" | "github-ci";
        decisionId?: string | undefined;
        line?: string | undefined;
        evidenceHash?: string | undefined;
        decisionWords?: string | undefined;
        decisionDate?: string | undefined;
        chose?: string | undefined;
        proposal?: string | undefined;
        cause?: string | undefined;
        check?: {
          name: string;
          app: number | null;
          answer: "failed" | "not-read" | "timed_out" | "cancelled" | "stale" | "action_required" | "running" | "missing" | "from-queue" | "skipped" | "neutral" | "passed";
          reason?: string | undefined;
          checkRun?: number | undefined;
          workflowRun?: number | undefined;
        } | undefined;
        reviewState?: "held" | "findings-not-recorded" | "not-recorded" | "no-result" | "not-read" | undefined;
        reviewed?: string | undefined;
        shortfall?: {
          repository: string;
          pr: number;
          head: string;
          targetBranch: string;
          mergeBase: string;
          required: "none" | "quick" | "full";
          achieved: "neither" | "quick" | "full" | null;
          deficits: Array<string>;
        } | undefined;
        prSize?: {
          lines: number;
          limit: number;
        } | undefined;
        findings?: Array<{
          commit: string;
          round: string;
          id: string;
          summary: string;
          critical?: boolean | undefined;
          touches?: Array<"security" | "keys" | "money" | "concurrency" | "data-migration"> | undefined;
          ticket?: string | undefined;
          ground?: string | undefined;
        }> | undefined;
        openHolds?: Array<{
          machine: string;
          runId: string;
          commit: string;
          reviewer: string;
        }> | undefined;
        unrecordedRuns?: Array<{
          machine: string;
          runId: string;
          commit: string;
        }> | undefined;
        repair?: {
          result: "pass" | "fail" | "not-checked" | "not-read" | "not-needed";
          cause?: string | undefined;
          pr: number;
          head: string;
          targetBranch: string;
          reviewDigest?: string | undefined;
        } | undefined;
      }>;
      declaredWrong: Array<{
        commit: string;
        round: string;
        id: string;
        summary: string;
        critical?: boolean | undefined;
        touches?: Array<"security" | "keys" | "money" | "concurrency" | "data-migration"> | undefined;
        ticket?: string | undefined;
        ground?: string | undefined;
        by: string | null;
        reason: string;
      }>;
      declinedHolds: Array<{
        machine: string;
        runId: string;
        commit: string;
        reviewer: string;
        reason: string;
        recordedBy?: string | undefined;
      }>;
    };
    verification?: PullVerification | undefined;
  } | {
    kind: "changed";
    firstCommit: string;
    lastCommit: string;
    firstBranch: string;
    lastBranch: string;
  } | {
    kind: "not-read";
    reason: string;
  } | {
    kind: "open-pull-requests";
  });
};

export type TrackedWorkRegisterMessage = {
  type: "tracked-work.register";
  requestId: string;
  version: "1";
  registration: string;
};

export type TrackedWorkRegisteredMessage = {
  type: "tracked-work.registered";
  requestId: string;
  itemId: string;
  created: boolean;
};

export type TrackedWorkRemoveMessage = {
  type: "tracked-work.remove";
  requestId: string;
  version: "1";
  itemId: string;
};

export type TrackedWorkRemovedMessage = {
  type: "tracked-work.removed";
  requestId: string;
  removed: boolean;
  itemIds: Array<string>;
};

export type TrackedWorkOrchestratorSetMessage = {
  type: "tracked-work.orchestrator.set";
  requestId: string;
  version: "1";
  itemId: string;
  name: string | null;
};

export type TrackedWorkOrchestratorSavedMessage = {
  type: "tracked-work.orchestrator.saved";
  requestId: string;
  itemId: string;
  roleMissing?: true | undefined;
};

export type TrackedWorkWorkflowSetMessage = {
  type: "tracked-work.workflow.set";
  requestId: string;
  version: "1";
  itemId: string;
  value: string | null;
};

export type TrackedWorkWorkflowSavedMessage = {
  type: "tracked-work.workflow.saved";
  requestId: string;
  itemId: string;
};

export type TrackedWorkLiftedStopsGetMessage = {
  type: "tracked-work.lifted-stops.get";
  requestId: string;
  paneId: string;
};

export type TrackedWorkLiftedStopsResultMessage = {
  type: "tracked-work.lifted-stops.result";
  requestId: string;
  result: ({
    kind: "list";
    json: string;
  } | {
    kind: "error";
    code: "not-allowed" | "unavailable";
  });
};

export type DirectorStartupAsksRequestMessage = {
  type: "director.startup-asks.request";
  requestId: string;
  paneId: string;
};

export type DirectorStartupAsksResultMessage = {
  type: "director.startup-asks.result";
  requestId: string;
  result: ({
    kind: "open";
    asks: Array<{
      id: string;
      title: string;
      machine: string;
      body: string;
      createdAt: string;
    }>;
  } | {
    kind: "error";
    code: "pane-not-found" | "not-the-director" | "no-director-named" | "not-signed-in-as-lane" | "unavailable";
  });
};

export type LaneModelSettingsRequestMessage = {
  type: "lane-model-settings.request";
  requestId: string;
  operation: ({
    op: "read";
  } | {
    op: "write";
    paneId: string;
    change: string;
  });
};

export type LaneModelSettingsResultMessage = {
  type: "lane-model-settings.result";
  requestId: string;
  answer: string;
};

export type ReviewModelSettingsRequestMessage = {
  type: "review-model-settings.request";
  requestId: string;
  operation: ({
    op: "read";
  } | {
    op: "write";
    paneId: string;
    change: string;
  });
};

export type ReviewModelSettingsResultMessage = {
  type: "review-model-settings.result";
  requestId: string;
  answer: string;
};

export type DirectorGatewayRequestMessage = {
  type: "director.gateway.request";
  requestId: string;
  operation: ({
    op: "list";
  } | {
    op: "rename";
    paneId: string;
    name: string;
    revision: string;
    newName: string;
  } | {
    op: "on";
    paneId: string;
    name: string;
    revision: string;
  } | {
    op: "off";
    paneId: string;
    name: string;
    revision: string;
  });
};

export type DirectorGatewayResultMessage = {
  type: "director.gateway.result";
  requestId: string;
  result: ({
    kind: "answered";
    reply: string;
  } | {
    kind: "error";
    code: "pane-not-found" | "not-the-director" | "no-director-named" | "not-signed-in-as-lane" | "invalid-change";
  });
};

export type GatewayPauseRequestMessage = {
  type: "gateway.pause.request";
  requestId: string;
};

export type GatewayPauseResultMessage = {
  type: "gateway.pause.result";
  requestId: string;
  state: "none" | "waiting" | "reached";
  waitingOn: Array<string>;
};

export type GatewayMoveAgentsRequestMessage = {
  type: "gateway.move.agents.request";
  requestId: string;
  busy?: Array<{
    machine: string;
    agentId: string;
    name: string;
    kind: string;
    sessionId?: string | undefined;
    state?: "working" | "blocked" | "unknown" | undefined;
    route?: "gateway" | "not-known" | undefined;
  }> | undefined;
};

export type GatewayMoveAgentsResultMessage = {
  type: "gateway.move.agents.result";
  requestId: string;
  result: ({
    kind: "busy";
    busy: Array<{
      machine: string;
      agentId: string;
      name: string;
      kind: string;
      sessionId?: string | undefined;
      state?: "working" | "blocked" | "unknown" | undefined;
      route?: "gateway" | "not-known" | undefined;
    }>;
    notKnown: Array<{
      machine: string;
      agentId: string;
      name: string;
      kind: string;
      sessionId?: string | undefined;
      state?: "working" | "blocked" | "unknown" | undefined;
      route?: "gateway" | "not-known" | undefined;
    }>;
    machines: Array<string>;
  } | {
    kind: "stopped";
    agents: Array<{
      machine: string;
      agentId: string;
      name: string;
      kind: string;
      sessionId?: string | undefined;
      state?: "working" | "blocked" | "unknown" | undefined;
      route?: "gateway" | "not-known" | undefined;
      reason: "gone" | "restarted" | "turn-cut" | "not-tried" | "machine-not-known";
    }>;
    machines: Array<string>;
  } | {
    kind: "fleet-not-read";
  });
};

export type TrackedWorkDirectorRequestMessage = {
  type: "tracked-work.director.request";
  requestId: string;
  paneId: string;
  operation: ({
    action: "add";
    url: string;
  } | {
    action: "set-orchestrator";
    itemId: string;
    name: string | null;
  } | {
    action: "directed-crews";
  } | {
    action: "paid-agents";
  } | {
    action: "machines";
  } | {
    action: "move-status";
  } | {
    action: "board-setting";
  } | {
    action: "set-board-setting";
    projects?: Array<string> | undefined;
    limit?: number | undefined;
    operatorFromRound?: number | undefined;
  } | {
    action: "workflow-setting";
    itemId: string;
    value?: WorkflowOverride | null | undefined;
  });
};

export type TrackedWorkDirectorResultMessage = {
  type: "tracked-work.director.result";
  requestId: string;
  result: ({
    kind: "added";
    itemId: string;
    linear: "not-read-yet";
  } | {
    kind: "already-tracked";
    itemId: string;
  } | {
    kind: "initiative-added";
    initiativeId: string;
  } | {
    kind: "initiative-already-tracked";
    initiativeId: string;
  } | {
    kind: "orchestrator-set";
    itemId: string;
    state: "running" | "ambiguous" | "unknown" | "not-running";
    roleMissing?: true | undefined;
  } | {
    kind: "orchestrator-cleared";
    itemId: string;
  } | {
    kind: "directed-crews";
    crews: Array<string>;
  } | {
    kind: "paid-agents";
    agents: Array<{
      machine: string;
      agent: string;
      paidKey?: string | undefined;
      paidRecord?: "unreadable" | "unmatched" | undefined;
    }>;
  } | {
    kind: "board-setting";
    setting: {
      sequence: number | null;
      listed: Array<string>;
      limit: number;
      operatorFromRound: number;
      unreadable: Array<"projects" | "limit" | "operatorFromRound" | "setAt" | "setBy">;
      setAt: string | null;
      setBy: ({
        kind: "director";
        name: string | null;
      } | {
        kind: "host-command";
      }) | null;
      projects: Array<string>;
      skipped: Array<string>;
      previous: {
        sequence: number | null;
        listed: Array<string>;
        limit: number;
        operatorFromRound: number;
        unreadable: Array<"projects" | "limit" | "operatorFromRound" | "setAt" | "setBy">;
        setAt: string | null;
        setBy: ({
          kind: "director";
          name: string | null;
        } | {
          kind: "host-command";
        }) | null;
      } | null;
    };
  } | {
    kind: "workflow-setting";
    current: WorkflowOverride | null;
    previous: WorkflowOverride | null;
  } | {
    kind: "move-status";
    reading: ({
      kind: "journal";
      id: string;
      direction: "forward" | "back";
      end: "completed" | "went-back" | null;
      step: string | null;
      since: string;
      next: string | null;
      reason: string | null;
      recordProblem?: {
        path: string;
        reason: string;
      } | undefined;
    } | {
      kind: "damaged";
      path: string;
      reason: string;
    } | {
      kind: "record";
      role: "host" | "gateways";
      number: number;
      machine: string;
      previousMachine: string | null;
      outcome: "open" | "started";
      since: string;
      detail: string;
    } | {
      kind: "none";
      detail: string;
    });
  } | {
    kind: "machines";
    machines: Array<{
      name: string;
      nodeId?: string | undefined;
      connected: boolean;
      build?: string | undefined;
      update?: string | undefined;
      disk: string;
      webAddress?: boolean | undefined;
    }>;
  } | {
    kind: "error";
    code: "pane-not-found" | "not-the-director" | "no-director-named" | "not-signed-in-as-lane" | "invalid-project-address" | "workspace-not-connected" | "invalid-name" | "project-not-found" | "busy" | "unavailable" | "invalid-setting";
  });
};

export type TrackedWorkBoardSettingRequestMessage = {
  type: "tracked-work.board-setting.request";
  requestId: string;
  change?: BoardSettingChangeRequest | undefined;
};

export type TrackedWorkBoardSettingResultMessage = {
  type: "tracked-work.board-setting.result";
  requestId: string;
  setting: {
    sequence: number | null;
    listed: Array<string>;
    limit: number;
    operatorFromRound: number;
    unreadable: Array<"projects" | "limit" | "operatorFromRound" | "setAt" | "setBy">;
    setAt: string | null;
    setBy: ({
      kind: "director";
      name: string | null;
    } | {
      kind: "host-command";
    }) | null;
    projects: Array<string>;
    skipped: Array<string>;
    previous: {
      sequence: number | null;
      listed: Array<string>;
      limit: number;
      operatorFromRound: number;
      unreadable: Array<"projects" | "limit" | "operatorFromRound" | "setAt" | "setBy">;
      setAt: string | null;
      setBy: ({
        kind: "director";
        name: string | null;
      } | {
        kind: "host-command";
      }) | null;
    } | null;
  };
};

export type TrackedWorkWorkflowSettingRequestMessage = {
  type: "tracked-work.workflow-setting.request";
  requestId: string;
  itemId: string;
  value?: WorkflowOverride | null | undefined;
};

export type TrackedWorkWorkflowSettingResultMessage = {
  type: "tracked-work.workflow-setting.result";
  requestId: string;
  current: WorkflowOverride | null;
  previous: WorkflowOverride | null;
};

export type GlossaryDefineMessage = {
  type: "glossary.define";
  requestId: string;
  version: "1";
  term: string;
  context: string;
};

export type GlossaryDefinitionMessage = {
  type: "glossary.definition";
  requestId: string;
  definition?: string | undefined;
  learnMoreUrl: string;
  learnMoreLabel: string;
};

export type FleetJoinAnswerMessage = {
  type: "fleet.join.answer";
  requestId: string;
  joinRequestId: string;
  decision: "approve" | "deny";
  role?: "member" | "director" | "orchestrator" | undefined;
  crew?: string | undefined;
};

export type FleetJoinResultMessage = {
  type: "fleet.join.result";
  requestId?: string | undefined;
  joinRequestId: string;
  status: "approved" | "denied" | "admitted" | "incomplete" | "failed";
  reason?: "Request already answered" | "Request expired" | "Host unavailable" | "Waiting for host" | "Admission failed" | "Admission timed out" | "Admission unconfirmed" | "Host setup unconfirmed" | "Only members can join" | "Members cannot have a crew" | "Invalid admission request" | undefined;
  refusal?: "Unsafe protected path" | "Protected ancestor unreadable" | "Unsafe protected ancestor" | "Protected directory unreadable" | "Unsafe protected directory" | "Protected file unreadable" | "Unsafe protected file" | "Protected file changed" | "Protected read failed" | "Invalid protected JSON" | "Invalid host config" | "Host config missing" | "Install record changed" | "Host service unavailable" | "Host registry unavailable" | "Host registry rejected admission" | "Host install or admission busy" | "Host repair required" | "Member credential conflict" | "Member credential missing" | "Node already in use" | undefined;
};

export type UpdateNoticeMessage = {
  type: "update.notice";
  state: "begins" | "ended";
  usualSeconds?: number | undefined;
};

export type FleetJoinRequestsMessage = {
  type: "fleet.join.requests";
  requests: Array<{
    requestId: string;
    nodeId: string;
    machineName: string;
    os: "darwin" | "linux" | "win32";
    comparisonValue: string;
    firstSeen: string;
    lastSeen: string;
  }>;
};

export type HelloMessage = {
  type: "hello";
  requestId: string;
  protocolVersions: {
    min: number;
    max: number;
  };
  capabilities: Array<string>;
  resumeToken?: string | undefined;
};

export type TransportDropMessage = {
  type: "transport.drop";
  requestId: string;
  source: "fleet" | "terminal";
  hop: "browser-to-cloudflare" | "tunnel-to-origin" | "origin-to-sidecar" | "unknown hop";
  cause: "browser-offline" | "cloudflare-tunnel" | "sidecar-unreachable" | "http-failure" | "socket-closed" | "socket-open-failed";
  startedAtMs: number;
  durationMs: number;
  closeCode?: 1000 | 1001 | 1002 | 1003 | 1005 | 1006 | 1007 | 1008 | 1009 | 1010 | 1011 | 1012 | 1013 | 1014 | 1015 | undefined;
  closeReason?: "" | "redacted" | "router-closed" | "access-assertion-invalid" | "connection-handler-failed" | "hello-failed" | "hello-ack-send-failed" | "hello-error-send-failed" | "validation-failed" | "version-mismatch" | "service-restart" | "signed-out" | undefined;
  httpStatus?: number | undefined;
};

export type AgentFeedSubscribeMessage = {
  type: "agent.feed.subscribe";
  requestId: string;
};

export type AgentFeedUnsubscribeMessage = {
  type: "agent.feed.unsubscribe";
  requestId: string;
};

export type PaneAttachMessage = {
  type: "pane.attach";
  requestId: string;
  geometry?: {
    width: number;
    height: number;
  } | undefined;
  nodeId: string;
  paneId: string;
  sessionId: string;
} | {
  type: "pane.attach";
  requestId: string;
  geometry?: {
    width: number;
    height: number;
  } | undefined;
  nodeId: string;
  paneId: string;
  occurrenceId: string;
} | {
  type: "pane.attach";
  requestId: string;
  geometry?: {
    width: number;
    height: number;
  } | undefined;
  operatorTerminalId: string;
};

export type PaneResizeMessage = {
  type: "pane.resize";
  requestId: string;
  geometry: {
    width: number;
    height: number;
  };
  nodeId: string;
  paneId: string;
  epoch: number;
  sessionId: string;
} | {
  type: "pane.resize";
  requestId: string;
  geometry: {
    width: number;
    height: number;
  };
  nodeId: string;
  paneId: string;
  epoch: number;
  occurrenceId: string;
} | {
  type: "pane.resize";
  requestId: string;
  geometry: {
    width: number;
    height: number;
  };
  operatorTerminalId: string;
};

export type PaneDetachMessage = {
  type: "pane.detach";
  requestId: string;
  nodeId: string;
  paneId: string;
  sessionId: string;
} | {
  type: "pane.detach";
  requestId: string;
  nodeId: string;
  paneId: string;
  occurrenceId: string;
} | {
  type: "pane.detach";
  requestId: string;
  operatorTerminalId: string;
};

export type PaneRecentReadMessage = {
  type: "pane.recent.read";
  requestId: string;
  nodeId: string;
  paneId: string;
};

export type AgentCommandRequestMessage = {
  type: "agent.command.request";
  requestId: string;
  nodeId: string;
  occurrenceId: string;
  command: "reconnect-tools";
  senderRef: {
    kind: "cairn" | "session" | "pane";
    value: string;
  };
};

export type AgentMessageRequestMessage = {
  type: "agent.message.request";
  requestId: string;
  agent?: string | undefined;
  machine?: string | undefined;
  parent?: boolean | undefined;
  question: boolean;
  text: string;
  senderRef: {
    kind: "cairn" | "session" | "pane";
    value: string;
  };
  urgent?: LiveFault | undefined;
};

export type AgentCompactRequestMessage = {
  type: "agent.compact.request";
  requestId: string;
  nodeId: string;
  sessionId: string;
  step: "start" | "cancel" | "anyway";
};

export type LaneCopiesRequestMessage = {
  type: "lane.copies.request";
  requestId: string;
  nodeId?: string | undefined;
};

export type AgentRestartsRequestMessage = {
  type: "agent.restarts.request";
  requestId: string;
  nodeId?: string | undefined;
  dismiss?: string | undefined;
  switchId?: string | undefined;
  switchStep?: "start" | "cancel" | undefined;
  next?: "to" | "from" | undefined;
};

export type AgentSessionsListMessage = {
  type: "agent.sessions.list";
  requestId: string;
  nodeId: string;
  kind: "claude" | "codex" | "gemini" | "muse";
  workingDirectory: string;
};

export type TranscriptReadMessage = {
  type: "transcript.read";
  requestId: string;
  nodeId: string;
  sessionId: string;
  vendor: "claude" | "codex" | "gemini" | "muse";
  cursor?: string | undefined;
  direction: "before" | "after";
  limit: number;
};

export type TranscriptItemReadMessage = {
  type: "transcript.item.read";
  requestId: string;
  nodeId: string;
  sessionId: string;
  vendor: "claude" | "codex" | "gemini" | "muse";
  itemId: string;
  offset: number;
};

export type LeaseClaimMessage = {
  type: "lease.claim";
  requestId: string;
  nodeId: string;
  sessionId: string;
} | {
  type: "lease.claim";
  requestId: string;
  nodeId: string;
  occurrenceId: string;
};

export type LeaseRenewMessage = {
  type: "lease.renew";
  requestId: string;
  nodeId: string;
  epoch: number;
  sessionId: string;
} | {
  type: "lease.renew";
  requestId: string;
  nodeId: string;
  epoch: number;
  occurrenceId: string;
};

export type LeaseReleaseMessage = {
  type: "lease.release";
  requestId: string;
  nodeId: string;
  epoch: number;
  sessionId: string;
} | {
  type: "lease.release";
  requestId: string;
  nodeId: string;
  epoch: number;
  occurrenceId: string;
};

export type SessionInputMessage = {
  type: "session.input";
  requestId: string;
  nodeId: string;
  sessionId: string;
  occurrenceId?: string | undefined;
  epoch: number;
  data: string;
  terminalKeystroke?: boolean | undefined;
  takeover?: boolean | undefined;
};

export type SessionKeysMessage = {
  type: "session.keys";
  requestId: string;
  nodeId: string;
  sessionId: string;
  occurrenceId?: string | undefined;
  epoch: number;
  data: string;
  effort?: boolean | undefined;
  guardedStop?: boolean | undefined;
  clearLine?: {
    rows: Array<string>;
  } | undefined;
  cancelWaiting?: {
    sendIds: Array<string>;
  } | undefined;
  takeover?: boolean | undefined;
};

export type OccurrenceKeysMessage = {
  type: "occurrence.keys";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  data: string;
  takeover?: boolean | undefined;
};

export type SessionPromptMessage = {
  type: "session.prompt";
  requestId: string;
  nodeId: string;
  sessionId: string;
  occurrenceId?: string | undefined;
  epoch: number;
  prompt: string;
  sessionCommand?: true | undefined;
  attachments?: Array<{
    data: string;
  }> | undefined;
  takeover?: boolean | undefined;
  senderRef?: {
    kind: "cairn" | "session" | "pane";
    value: string;
  } | undefined;
  expectsReply?: boolean | undefined;
  delivery?: "now" | "queue" | undefined;
};

export type ReportStatusGetMessage = {
  type: "report.status.get";
  requestId: string;
  nodeId: string;
  sessionId: string;
  reportId: string;
};

export type AgentSpawnMessage = {
  type: "agent.spawn";
  requestId: string;
  nodeId: string;
  name: string;
  kind: string;
  workingDirectory: string;
  parentAgentId: string | null;
  parentNodeId?: string | undefined;
  model?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | undefined;
  permissionMode?: "default" | "bypass" | undefined;
  resumeSessionId?: string | undefined;
  oneShot?: boolean | undefined;
  orchestrator?: true | undefined;
  numberTakenName?: boolean | undefined;
  setupCheck?: boolean | undefined;
  paidKey?: string | undefined;
  ticket?: string | undefined;
};

export type AgentSpawnManagedMessage = {
  type: "agent.spawn.managed";
  requestId: string;
  name: string;
  kind: string;
  workingDirectory: string;
  parentAgentId: string | null;
  parentNodeId?: string | undefined;
  model?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | undefined;
  permissionMode?: "default" | "bypass" | undefined;
  resumeSessionId?: string | undefined;
  oneShot?: boolean | undefined;
  orchestrator?: true | undefined;
  numberTakenName?: boolean | undefined;
  ticket?: string | undefined;
  placement: ({
    mode: "automatic";
    version: "1";
    startId: string;
    confirmation?: {
      nodeId: string;
      startId: string;
      kind: string;
      route: {
        label: string;
        revision: string;
        native?: "muse" | "gemini" | undefined;
      };
      paidKey?: string | undefined;
    } | undefined;
  } | {
    mode: "explicit";
    version: "1";
    startId: string;
    confirmation?: {
      nodeId: string;
      startId: string;
      kind: string;
      route: {
        label: string;
        revision: string;
        native?: "muse" | "gemini" | undefined;
      };
      paidKey?: string | undefined;
    } | undefined;
    nodeId: string;
  });
  paidKey?: string | undefined;
};

export type AgentSpawnReleaseMessage = {
  type: "agent.spawn.release";
  requestId: string;
  nodeId: string;
  startAttemptId: string;
  confirmed: boolean;
  checkPane?: boolean | undefined;
  confirmationToken?: string | undefined;
};

export type AgentSpawnStuckListMessage = {
  type: "agent.spawn.stuck.list";
  requestId: string;
  nodeId: string;
};

export type AgentSpawnPlacementMessage = {
  type: "agent.spawn.placement";
  requestId: string;
  status: "confirm" | "reusable" | "consumed" | "replay";
  result?: {
    nodeId: string;
    agentId: string;
    name: string;
    startedState?: "interactive_ready" | "working" | "blocked" | undefined;
    sessionId: string | null;
    paneId: string;
    parentAgentId: string | null;
    parentRef?: {
      kind: "name" | "id" | "cairn" | "session";
      node: string;
      value: string;
    } | undefined;
    role?: "orchestrator" | "lane" | "director" | undefined;
    agentKind?: "claude" | "codex" | "muse" | "gemini" | undefined;
    harness?: string | undefined;
    model?: string | undefined;
    effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | "unknown" | undefined;
    groupingStatus?: "grouped" | "ungrouped" | undefined;
    groupingReason?: string | undefined;
    trustSeeded?: "seeded" | "already-trusted" | "outside-spawn-root" | "not-applicable" | "failed" | undefined;
    route?: "gateway" | "own-login" | undefined;
    ownCopy?: {
      folder: string;
      branch: string;
      mainCheckout: string;
      others: Array<string>;
    } | undefined;
    ownCopyLine?: string | undefined;
    modelUnchecked?: boolean | undefined;
    occurrenceId: string;
    cairnAgentId?: string | undefined;
    cairnAgentIdStatus?: "recorded" | "unrecorded" | "store-unreadable" | undefined;
    cairnAgentIdReason?: "session-already-listed" | "no-store" | undefined;
    permissionMode?: "default" | "bypass" | undefined;
  } | undefined;
  orchestratorRole?: "not-set" | undefined;
  offer?: {
    nodeId: string;
    startId: string;
    kind: string;
    route: {
      label: string;
      revision: string;
      native?: "muse" | "gemini" | undefined;
    };
    paidKey?: string | undefined;
  } | undefined;
  nodeId?: string | undefined;
  message?: string | undefined;
  reason?: string | undefined;
  ended?: boolean | undefined;
};

export type DirectoryListMessage = {
  type: "directory.list";
  requestId: string;
  nodeId: string;
  relativePath: string;
};

export type DirectoryResolveMessage = {
  type: "directory.resolve";
  requestId: string;
  nodeId: string;
  path: string;
};

export type CorpusReadMessage = {
  type: "corpus.read";
  requestId: string;
  nodeId: string;
  relativePath: string;
};

export type CorpusCancelMessage = {
  type: "corpus.cancel";
  requestId: string;
  nodeId: string;
};

export type CorpusListMessage = {
  type: "corpus.list";
  requestId: string;
  nodeId: string;
  prefix?: string | undefined;
  cursor?: string | undefined;
  limit: number;
};

export type CorpusPrefixesMessage = {
  type: "corpus.prefixes";
  requestId: string;
  nodeId: string;
  prefix?: string | undefined;
  cursor?: string | undefined;
  limit: number;
};

export type CorpusStatusMessage = {
  type: "corpus.status";
  requestId: string;
  nodeId: string;
};

export type CorpusPublicationMessage = {
  type: "corpus.publication";
  requestId: string;
  canonicalNodeId: string;
};

export type CorpusInboxMessage = {
  type: "corpus.inbox";
  requestId: string;
  nodeId: string;
};

export type CorpusApprovalMessage = {
  type: "corpus.approval";
  requestId: string;
  nodeId: string;
  controlEpoch: string;
  request: ({
    op: "read";
  } | {
    op: "save";
    saveId: string;
    rootId: string;
    approvalRequired: boolean;
    personProof?: string | undefined;
  });
};

export type ProfileReadMessage = {
  type: "profile.read";
  requestId: string;
  epoch?: string | undefined;
  revision?: string | undefined;
};

export type ProfileProposeMessage = {
  type: "profile.propose";
  requestId: string;
  document: string;
};

export type ProfileResultMessage = {
  type: "profile.result";
  requestId: string;
  data: string;
};

export type CorpusPromoteMessage = {
  type: "corpus.promote";
  requestId: string;
  nodeId: string;
  stagedRelativePath: string;
  allowWipe?: boolean | undefined;
};

export type CorpusDiscardMessage = {
  type: "corpus.discard";
  requestId: string;
  nodeId: string;
  stagedRelativePath: string;
};

export type AgentKillMessage = {
  type: "agent.kill";
  requestId: string;
  nodeId: string;
  sessionId: string;
  agentId: string;
  occurrenceId: string;
  paneId: string;
  epoch: number;
  takeover?: boolean | undefined;
  callerPaneId?: string | undefined;
  withLanesLeft?: boolean | undefined;
  callerScope?: "crew" | undefined;
};

export type AgentParentSetMessage = {
  type: "agent.parent.set";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  parentAgentId: string | null;
  parentNodeId: string | null;
};

export type AgentTicketSetMessage = {
  type: "agent.ticket.set";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  ticket: string;
};

export type AgentPaneSizeSetMessage = {
  type: "agent.pane-size.set";
  requestId: string;
  nodeId: string;
  paneId: string;
  cairnAgentId: string;
  keep: boolean;
};

export type FleetMachineNameSavedMessage = {
  type: "fleet.machine.name.saved";
  requestId: string;
};

export type FleetMachineNameSetMessage = {
  type: "fleet.machine.name.set";
  requestId: string;
  nodeId: string;
  name: string;
};

export type AgentRenameMessage = {
  type: "agent.rename";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  name: string;
};

export type AgentRestartMessage = {
  type: "agent.restart";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  permissionMode: "default" | "bypass";
  forRole?: true | undefined;
};

export type AgentModelRestartMessage = {
  type: "agent.model.restart";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
};

export type AgentSpeedRestartMessage = {
  type: "agent.speed.restart";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  epoch: number;
  codexSpeed: "default" | "priority";
};

export type AgentForgetMessage = {
  type: "agent.forget";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  paneId: string;
  agentName?: string | undefined;
};

export type AgentQuestionAnswerMessage = {
  type: "agent.question.answer";
  requestId: string;
  nodeId: string;
  sessionId: string;
  agentId: string;
  questionId: string;
  epoch: number;
  answer: string;
  freeText?: boolean | undefined;
  open?: boolean | undefined;
  takeover?: boolean | undefined;
};

export type ErrorMessage = {
  type: "error";
  requestId?: string | undefined;
  inputLine?: {
    rows?: Array<string> | undefined;
    tooLong?: true | undefined;
    clearable?: false | undefined;
    unread?: true | undefined;
  } | undefined;
  operationId?: string | undefined;
  code: "validation-failed" | "unauthorized" | "forbidden-origin" | "not-found" | "machine-not-connected" | "already-owned" | "stale-owner" | "no-lease" | "input-overloaded" | "question-stale" | "answer-conflict" | "feed-unavailable" | "spawn-failed" | "ticket-waits" | "agent-name-taken" | "target-not-found" | "target-has-no-session" | "kill-refused-by-daemon" | "kill-not-sent" | "resync-required" | "delivery-unconfirmed" | "session-command-menu-open" | "version-mismatch" | "unknown-message-type" | "access-assertion-invalid" | "not-implemented" | "path-outside-root" | "machine-not-local" | "corpus-unavailable" | "no-corpus" | "corpus-write-refused" | "knowledge-record-upgrade-required" | "operation-conflict" | "operation-capacity-exhausted" | "not-canonical-machine" | "canonical-unreachable" | "corpus-inbox-refused" | "operator-session-required" | "too-soon" | "reply-over-cap" | "transcript-refused" | "file-refused" | "not-configured" | "not-sent" | "internal";
  message: string;
  fieldPath?: string | undefined;
  configKey?: string | undefined;
  nodeId?: string | undefined;
  cause?: string | undefined;
  dispatch?: string | undefined;
  daemonCode?: string | undefined;
  corpusWriteRefusal?: "no-canonical-config" | "not-canonical-host" | "root-is-snapshot" | "not-authoring-root" | "snapshot-marker-present" | "root-unresolvable" | "authoring-root-unresolvable" | "destination-is-snapshot" | "destination-escapes-authoring-root" | "destination-unresolvable" | "destination-dangling-symlink" | undefined;
  corpusInboxRefusal?: "entry-not-found" | "outside-inbox" | "collision" | "wipe" | "stale" | "research-gate" | "research-override-stale" | "secret-detected" | "secret-scan-failed" | undefined;
  secretScan?: {
    findings: Array<{
      kind: string;
      where: "text" | "frontmatter" | "path";
      line: number | null;
      column: number | null;
    }>;
    topicProposal: boolean;
    destinationSha256: string;
    destinationDisplay: string;
  } | undefined;
  transcriptRefusal?: "vendor-unsupported" | "cursor-stale" | "reader-unavailable" | "reader-version-unsupported" | "output-unavailable" | undefined;
  offeredVersions?: {
    min: number;
    max: number;
  } | undefined;
  supportedVersions?: {
    min: number;
    max: number;
  } | undefined;
};

export type TransportDropAckMessage = {
  type: "transport.drop.ack";
  requestId: string;
};

export type HelloAckMessage = {
  type: "hello.ack";
  requestId: string;
  protocolVersion: number;
  protocolVersions: {
    min: number;
    max: number;
  };
  capabilities: Array<string>;
  nodeId?: string | undefined;
  ownerId: string;
  resumeToken?: string | undefined;
};

export type AgentFeedStatusMessage = {
  type: "agent.feed.status";
  slashCommands?: {
    revision: string;
    claude: Array<{
      name: string;
      description: string;
    }>;
    codex: Array<{
      name: string;
      description: string;
    }>;
    muse: Array<{
      name: string;
      description: string;
    }>;
    gemini?: Array<{
      name: string;
      description: string;
    }> | undefined;
  } | null | undefined;
  machineName?: string | undefined;
  nodeId?: string | undefined;
  os?: "darwin" | "linux" | "win32" | undefined;
  status: "feed-available" | "feed-unavailable";
  rosterComplete?: boolean | undefined;
  reason?: string | undefined;
  unavailable?: "never-connected" | "offline" | "revoked" | "version-mismatch" | undefined;
  versionMismatch?: {
    connector: {
      protocolVersion: number;
      build: string;
    };
    plane: {
      protocolVersion: number;
      build: string;
    };
  } | undefined;
  actionCapabilities?: Array<"workspace.create" | "agent.start" | "pane.occupancy" | "pane.readiness" | "pane.input" | "agent.prompt" | "pane.keys" | "pane.close" | "directory.list" | "directory.resolve" | "cancel" | "pane.read" | "corpus.write" | "pane.resize" | "agent.forget" | "corpus.inbox" | "corpus.promote" | "corpus.discard" | "pane.processes" | "process.status" | "transcript.read" | "transcript.item.read" | "agent.rename" | "agent.parent.set" | "agent.ticket.set" | "agent.sessions.list" | "agent.sessions.tokens" | "agent.restarts" | "agent.switch" | "agent.settings.read" | "agent.paid-model.read" | "agent.command.proof" | "agent.compact.proof" | "gateway.key.issue" | "gateway.key.store" | "gateway.keys.reconcile" | "balancer.accounts" | "balancer.gatewayEndpoints" | "balancer.providerKeys" | "terminal.run" | "terminal.run.read"> | undefined;
  terminals?: boolean | undefined;
  corpusApprovalEpoch?: string | undefined;
  promptAttachments?: boolean | undefined;
  guardedStop?: boolean | undefined;
  museSwitch?: boolean | undefined;
  clearLine?: boolean | undefined;
  sessionCommands?: boolean | undefined;
  bypass?: "allowed" | "not-allowed" | undefined;
  launchModels?: {
    claude?: Array<string> | undefined;
    codex?: Array<string> | undefined;
    muse?: Array<string> | undefined;
    gemini?: Array<string> | undefined;
  } | undefined;
  geminiRouteModels?: {
    gateway?: Array<string> | undefined;
    "own-login"?: Array<string> | undefined;
  } | undefined;
  codexModelEfforts?: Array<{
    model: string;
    efforts: Array<"low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal">;
  }> | undefined;
  agentCliPresence?: {
    claude?: "present" | "missing" | undefined;
    codex?: "present" | "missing" | undefined;
    muse?: "present" | "missing" | undefined;
    gemini?: "present" | "missing" | undefined;
  } | undefined;
  launchRoutes?: {
    claude?: ({
      route: "none";
    } | {
      route: "configured";
      label: string;
    } | {
      route: "unusable";
      reason: string;
    }) | undefined;
    codex?: ({
      route: "none";
    } | {
      route: "configured";
      label: string;
    } | {
      route: "unusable";
      reason: string;
    }) | undefined;
    muse?: ({
      route: "none";
    } | {
      route: "configured";
      label: string;
    } | {
      route: "unusable";
      reason: string;
    }) | undefined;
    gemini?: ({
      route: "none";
    } | {
      route: "configured";
      label: string;
    } | {
      route: "unusable";
      reason: string;
    }) | undefined;
  } | undefined;
  launchEnvironment?: {
    anthropicApiKey: ({
      status: "present";
    } | {
      status: "absent";
    } | {
      status: "could-not-check";
      reason: string;
    });
    observedAgeMilliseconds?: number | undefined;
  } | undefined;
  fleetSettings?: {
    family: "models";
    appliedVersion: string | null;
    pinned: Array<string>;
    recordState: "present" | "absent" | "unreadable" | "malformed" | "failed";
    freshness: "current" | "stale";
    error?: "file-missing" | "file-incomplete" | "file-unreadable" | "file-malformed" | "record-unreadable" | "record-malformed" | "record-foreign" | "apply-failed" | "observation-failed" | undefined;
  } | undefined;
  harness?: {
    report: {
      cairn: ({
        status: "read";
        value: {
          version: string;
          build: string;
          generation: number | null;
        };
      } | {
        status: "unknown";
        reason: string;
      });
      agentConfig: ({
        status: "read";
        value: {
          result: "success" | "failed";
          commit: string | null;
          time: string;
          reason: string;
          skipped?: Array<string> | undefined;
        };
      } | {
        status: "unknown";
        reason: string;
      });
      claudeCode: ({
        status: "read";
        value: {
          version: string;
        };
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      } | {
        status: "unknown";
        reason: string;
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      });
      codex: ({
        status: "read";
        value: {
          version: string;
        };
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      } | {
        status: "unknown";
        reason: string;
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      });
      muse?: ({
        status: "read";
        value: {
          version: string;
        };
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      } | {
        status: "unknown";
        reason: string;
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      }) | undefined;
      agy?: ({
        status: "read";
        value: {
          version: string;
        };
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      } | {
        status: "unknown";
        reason: string;
        source?: "pane" | "service" | undefined;
        path?: string | undefined;
        alternates?: Array<{
          path: string;
          origin: "pane" | "service" | "both";
          version: ({
            status: "read";
            value: {
              version: string;
            };
          } | {
            status: "unknown";
            reason: string;
          });
        }> | undefined;
        alternatesTruncated?: {
          total: number;
        } | undefined;
      }) | undefined;
      routing: {
        claude: ({
          status: "read";
          value: ({
            kind: "endpoint";
            host: string;
            port: number;
          } | {
            kind: "not-set";
          });
        } | {
          status: "unknown";
          reason: string;
        });
        codex: ({
          status: "read";
          value: ({
            kind: "endpoint";
            host: string;
            port: number;
          } | {
            kind: "not-set";
          });
        } | {
          status: "unknown";
          reason: string;
        });
      };
    } | null;
    freshness: "current" | "stale";
    drift: {
      cairn: {
        state: "current" | "behind" | "ahead" | "differs" | "unknown" | "failed";
        reason?: string | undefined;
      };
      agentConfig: {
        state: "current" | "behind" | "ahead" | "differs" | "unknown" | "failed";
        reason?: string | undefined;
      };
      claudeCode: {
        state: "current" | "behind" | "ahead" | "differs" | "unknown" | "failed";
        reason?: string | undefined;
      };
      codex: {
        state: "current" | "behind" | "ahead" | "differs" | "unknown" | "failed";
        reason?: string | undefined;
      };
    };
  } | undefined;
  build?: string | undefined;
  corpusTools?: {
    claude?: "registered" | "missing" | undefined;
    codex?: "registered" | "missing" | undefined;
    gemini?: "registered" | "missing" | "disabled" | undefined;
  } | undefined;
  updateCommand?: string | undefined;
  updateBuild?: string | undefined;
  updateBlocked?: "mac-password" | "move-stuck" | "move-unknown" | "moving" | "no-terminal" | "updating" | undefined;
  hostUpdate?: {
    build: string;
    updateFirst?: Array<string> | undefined;
    unchecked?: Array<string> | undefined;
  } | undefined;
  fleetDefaultsSource?: {
    state: "ready" | "missing" | "unreadable" | "malformed";
    version: string | null;
  } | undefined;
  corpusHelper?: {
    state: "ready" | "restarting" | "failing";
    exitsInWindow: number;
  } | null | undefined;
  corpusHost?: {
    nodeId: string;
    state: "host-unreachable";
  } | null | undefined;
};

export type AgentStateMessage = {
  type: "agent.state";
  agentSwitch?: {
    id: string;
    permissionMode: "default" | "bypass";
    state: "waiting" | "starting" | "stopped" | "switched" | "closed";
    reason?: "not-stopped" | "conversation-changed" | "other-process" | "other-mode" | "mode-unread" | "other-model" | "no-home-pane" | "start-unconfirmed" | "start-refused" | "cancelled" | undefined;
    detail?: string | undefined;
    launch?: {
      to: {
        model: string;
        effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
      };
      from?: {
        model: string;
        effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
      } | undefined;
      next?: "to" | "from" | undefined;
    } | undefined;
    forRole?: true | undefined;
    codexSpeed?: "default" | "priority" | undefined;
  } | undefined;
  codexSpeed?: "default" | "priority" | undefined;
  away?: boolean | undefined;
  slashCommands?: Array<{
    name: string;
    description: string;
  }> | undefined;
  nodeId?: string | undefined;
  agentId: string;
  name: string;
  agentName?: string | undefined;
  restoredName?: string | undefined;
  sessionId: string | null;
  cwd?: string | undefined;
  githubRepo?: string | undefined;
  paneId: string;
  parentAgentId: string | null;
  parentRef?: {
    kind: "name" | "id" | "cairn" | "session";
    node: string;
    value: string;
  } | undefined;
  parentLinksUnavailable?: boolean | undefined;
  parentLabel?: string | undefined;
  role?: "orchestrator" | "lane" | "director" | undefined;
  startedRole?: "orchestrator" | "lane" | "director" | undefined;
  agentKind?: "claude" | "codex" | "muse" | "gemini" | undefined;
  harness?: string | undefined;
  model?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | "unknown" | undefined;
  launchSource?: "requested" | "observed" | "unknown" | undefined;
  questionId: string | null;
  questionAcceptsText?: boolean | undefined;
  questionNeedsOpen?: boolean | undefined;
  occurrenceId: string;
  reviewPullRequest?: number | undefined;
  reviewQueueWaiting?: true | undefined;
  ticketFinished?: boolean | undefined;
  oneShot?: boolean | undefined;
  changedAt?: string | undefined;
  sidecarNow?: string | undefined;
  nativeRows?: number | undefined;
  nativeColumns?: number | undefined;
  paneSize?: "off" | "kept" | "setting" | "cannot-keep" | "unavailable" | undefined;
  compactPress?: {
    step: "handoff" | "compacting" | "ended";
    reason?: "compacted" | "already-compacted" | "not-confirmed" | "out-of-date" | "send-refused" | "agent-changed" | "cancelled" | "compaction-unconfirmed" | "compact-sent" | "host-restarted" | undefined;
    detail?: string | undefined;
  } | undefined;
  apiErrorRetry?: ({
    kind: "waiting";
    nextTryAt?: string | undefined;
  } | {
    kind: "continued";
    continuedAt: string;
  } | {
    kind: "not-curable";
    label: string;
  } | {
    kind: "exhausted";
    reason: "too-old" | "tries-used";
  }) | undefined;
  inputReady?: boolean | undefined;
  hasWorked?: boolean | undefined;
  cairnAgentId?: string | null | undefined;
  cairnAgentIdStatus?: "bound" | "unproven" | "none" | "store-unreadable" | undefined;
  permissionMode?: "default" | "bypass" | undefined;
  livePermissionMode?: "bypass" | "default" | "plan" | "accept-edits" | "auto" | "dont-ask" | undefined;
  lastTurn?: {
    id: string;
    at: string;
    workedAt?: string | undefined;
    error?: {
      curable: boolean;
      code: string;
      message: string;
    } | undefined;
  } | undefined;
  geminiRoute?: "gateway" | "own-login" | undefined;
  paidKey?: string | undefined;
  paidRecord?: "unreadable" | "unmatched" | undefined;
  ticket?: ({
    status: "known";
    key: string;
  } | {
    status: "unknown";
  }) | undefined;
  modelObservation?: {
    value: string;
    source: "live" | "at-start" | "unconfirmed";
  } | undefined;
  effortObservation?: {
    value: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal";
    source: "live" | "at-start" | "unconfirmed";
  } | undefined;
  unknownReason?: "screen-pending" | "screen-unreadable" | "screen-unparsed" | "prompt-unrecognized" | "not-observed" | "background-unread" | "record-unreadable" | "record-unrecognized" | "record-gap" | undefined;
  background?: boolean | undefined;
  activeRun?: {
    label: string;
    startedAt: string;
  } | undefined;
  replaces?: {
    occurrenceId: string;
    sessionId: string;
  } | undefined;
  state: "waiting" | "blocked" | "question" | "running" | "starting" | "unknown";
};

export type AgentGoneMessage = {
  type: "agent.gone";
  nodeId?: string | undefined;
  agentId: string;
  sessionId: string | null;
  paneId: string;
  occurrenceId: string;
  reason: "pane-closed" | "snapshot-absent";
  replacedBy?: {
    occurrenceId: string;
    sessionId?: string | undefined;
  } | undefined;
  switched?: boolean | undefined;
};

export type PaneAttachedMessage = {
  type: "pane.attached";
  requestId: string;
  sequence: number;
  paneId: string;
  epoch: number;
  sessionId: string;
} | {
  type: "pane.attached";
  requestId: string;
  sequence: number;
  paneId: string;
  epoch: number;
  occurrenceId: string;
} | {
  type: "pane.attached";
  requestId: string;
  sequence: number;
  operatorTerminalId: string;
};

export type PaneSnapshotMessage = {
  type: "pane.snapshot";
  requestId: string;
  epoch: number;
  sequence: number;
  truncated: boolean;
  truncationMarker?: string | undefined;
  full: true;
  geometry: {
    width: number;
    height: number;
  };
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  data: string;
  paneId: string;
} | {
  type: "pane.snapshot";
  requestId: string;
  epoch: number;
  sequence: number;
  truncated: boolean;
  truncationMarker?: string | undefined;
  full: true;
  geometry: {
    width: number;
    height: number;
  };
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  data: string;
  operatorTerminalId: string;
};

export type PaneOutputMessage = {
  type: "pane.output";
  epoch: number;
  sequence: number;
  full: boolean;
  redraw?: true | undefined;
  geometry: {
    width: number;
    height: number;
  };
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  data: string;
  paneId: string;
} | {
  type: "pane.output";
  epoch: number;
  sequence: number;
  full: boolean;
  redraw?: true | undefined;
  geometry: {
    width: number;
    height: number;
  };
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  data: string;
  operatorTerminalId: string;
};

export type PaneResyncRequiredMessage = {
  type: "pane.resync-required";
  epoch: number;
  sequence: number;
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  reason: "slow-consumer" | "history-overflow" | "stream-closed" | "frame-too-large";
  paneId: string;
} | {
  type: "pane.resync-required";
  epoch: number;
  sequence: number;
  epochReason: "resubscribe" | "resize" | "overflow" | "frame-too-large";
  reason: "slow-consumer" | "history-overflow" | "stream-closed" | "frame-too-large";
  operatorTerminalId: string;
};

export type PaneResizedMessage = {
  type: "pane.resized";
  requestId: string;
  geometry: {
    width: number;
    height: number;
  };
  outcome?: "applied" | "reverted" | undefined;
  requested?: {
    width: number;
    height: number;
  } | undefined;
  confirmed?: "rows" | undefined;
  nodeId: string;
  paneId: string;
} | {
  type: "pane.resized";
  requestId: string;
  geometry: {
    width: number;
    height: number;
  };
  outcome?: "applied" | "reverted" | undefined;
  requested?: {
    width: number;
    height: number;
  } | undefined;
  confirmed?: "rows" | undefined;
  operatorTerminalId: string;
};

export type PaneDetachedMessage = {
  type: "pane.detached";
  requestId: string;
  paneId: string;
  sessionId: string;
} | {
  type: "pane.detached";
  requestId: string;
  paneId: string;
  occurrenceId: string;
} | {
  type: "pane.detached";
  requestId: string;
  operatorTerminalId: string;
};

export type PaneRecentMessage = {
  type: "pane.recent";
  requestId: string;
  nodeId: string;
  paneId: string;
  text: string;
  truncated: boolean;
  coverage?: "complete" | "limit-reached" | "screen-only" | "unconfirmed" | undefined;
};

export type AgentCommandResultMessage = {
  type: "agent.command.result";
  requestId: string;
  outcome: "done" | "refused" | "not-confirmed";
  reason?: string | undefined;
};

export type AgentMessageResultMessage = {
  type: "agent.message.result";
  requestId: string;
  outcome: "delivered" | "refused" | "pending" | "not-confirmed";
  reason?: string | undefined;
  target?: {
    name: string;
    machine: string;
  } | undefined;
  unsearched?: Array<string> | undefined;
  urgentPrompt?: "typed" | "pending" | "unconfirmed" | undefined;
};

export type AgentCompactResultMessage = {
  type: "agent.compact.result";
  requestId: string;
  outcome: "accepted" | "refused";
  reason?: string | undefined;
};

export type LaneCopiesResultMessage = {
  type: "lane.copies.result";
  requestId: string;
  fleetNotRead?: boolean | undefined;
  machines: Array<{
    nodeId: string;
    state: "listed" | "no-answer";
    reason?: string | undefined;
    copies?: Array<{
      folder: string;
      agent: string;
      ticket: string;
      branch: string;
      why: string;
      push?: string | undefined;
    }> | undefined;
  }>;
};

export type AgentRestartsResultMessage = {
  type: "agent.restarts.result";
  requestId: string;
  machines: Array<{
    nodeId: string;
    state: "off" | "waiting" | "listed" | "no-answer";
    since?: string | undefined;
    reason?: string | undefined;
    refused?: string | undefined;
    unconfirmed?: boolean | undefined;
    entries?: Array<{
      cairnAgentId: string;
      name?: string | undefined;
      kind: string;
      paneId?: string | undefined;
      reason: string;
      working: boolean;
      command?: string | undefined;
      switch?: {
        id: string;
        permissionMode: "default" | "bypass";
        state: "waiting" | "starting" | "stopped" | "switched" | "closed";
        reason?: "not-stopped" | "conversation-changed" | "other-process" | "other-mode" | "mode-unread" | "other-model" | "no-home-pane" | "start-unconfirmed" | "start-refused" | "cancelled" | undefined;
        detail?: string | undefined;
        launch?: {
          to: {
            model: string;
            effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
          };
          from?: {
            model: string;
            effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
          } | undefined;
          next?: "to" | "from" | undefined;
        } | undefined;
        forRole?: true | undefined;
        codexSpeed?: "default" | "priority" | undefined;
      } | undefined;
    }> | undefined;
  }>;
};

export type AgentSessionsListedMessage = {
  type: "agent.sessions.listed";
  requestId: string;
  nodeId: string;
  kind: "claude" | "codex" | "gemini" | "muse";
  workingDirectory: string;
  entries: Array<{
    sessionId: string;
    title: string;
    lastActiveAt: string;
    profileStatus?: "pinned" | "unpinned" | "unavailable" | undefined;
    paidKey?: string | undefined;
    paidRecord?: "unreadable" | undefined;
  }>;
  olderCount: number;
  complete: boolean;
  unreadable: number;
};

export type TranscriptPageMessage = {
  type: "transcript.page";
  requestId: string;
  nodeId: string;
  sessionId: string;
  items: Array<({
    kind: "you";
    itemId: string;
    revision: number;
    recordedAt: string | null;
    text: string;
    clip: {
      clipped: boolean;
      shownBytes?: number | undefined;
      totalBytes?: number | undefined;
    };
    abandoned: boolean;
    sender?: {
      kind: "operator" | "director" | "orchestrator" | "lane" | "automation";
      relation?: "your" | "other" | undefined;
      name?: string | undefined;
      machine?: string | undefined;
      via?: "web" | "ask" | undefined;
    } | undefined;
    images?: Array<{
      id: string;
      type: "png" | "jpeg";
      sizeBytes: number;
      state: "kept" | "gone" | "not-kept";
    }> | undefined;
    sends?: Array<string> | undefined;
    canceled?: boolean | undefined;
  } | {
    kind: "agent";
    itemId: string;
    revision: number;
    recordedAt: string | null;
    text: string;
    clip: {
      clipped: boolean;
      shownBytes?: number | undefined;
      totalBytes?: number | undefined;
    };
    abandoned: boolean;
  } | {
    kind: "tool";
    itemId: string;
    revision: number;
    recordedAt: string | null;
    toolName: string;
    inputSummary: string;
    text: string | null;
    clip: {
      clipped: boolean;
      shownBytes?: number | undefined;
      totalBytes?: number | undefined;
    };
    abandoned: boolean;
    noFullOutput?: boolean | undefined;
    failed?: boolean | undefined;
  } | {
    kind: "divider";
    itemId: string;
    revision: number;
    recordedAt: string | null;
    reason: "compaction" | "rewind" | "tools-reconnected";
    sender?: {
      kind: "operator" | "director" | "orchestrator" | "lane" | "automation";
      relation?: "your" | "other" | undefined;
      name?: string | undefined;
      machine?: string | undefined;
      via?: "web" | "ask" | undefined;
    } | undefined;
  })>;
  cursor: string;
  reachedEnd: boolean;
  waiting?: Array<string> | undefined;
};

export type TranscriptItemChunkMessage = {
  type: "transcript.item.chunk";
  requestId: string;
  nodeId: string;
  sessionId: string;
  itemId: string;
  text: string;
  nextOffset: number;
  totalBytes: number;
  last: boolean;
};

export type LeaseGrantedMessage = {
  type: "lease.granted";
  nodeId?: string | undefined;
  requestId: string;
  ownerId: string;
  epoch: number;
  expiresAt: string;
  expiresInMilliseconds?: number | undefined;
  sessionId: string;
} | {
  type: "lease.granted";
  nodeId?: string | undefined;
  requestId: string;
  ownerId: string;
  epoch: number;
  expiresAt: string;
  expiresInMilliseconds?: number | undefined;
  occurrenceId: string;
};

export type LeaseRejectedMessage = {
  type: "lease.rejected";
  nodeId?: string | undefined;
  requestId: string;
  reason: "already-owned" | "stale-owner" | "no-lease";
  ownerId?: string | undefined;
  epoch?: number | undefined;
  sessionId: string;
} | {
  type: "lease.rejected";
  nodeId?: string | undefined;
  requestId: string;
  reason: "already-owned" | "stale-owner" | "no-lease";
  ownerId?: string | undefined;
  epoch?: number | undefined;
  occurrenceId: string;
};

export type LeaseReleasedMessage = {
  type: "lease.released";
  nodeId?: string | undefined;
  requestId?: string | undefined;
  epoch: number;
  reason: "released" | "expired" | "disconnected";
  sessionId: string;
} | {
  type: "lease.released";
  nodeId?: string | undefined;
  requestId?: string | undefined;
  epoch: number;
  reason: "released" | "expired" | "disconnected";
  occurrenceId: string;
};

export type LeaseTransferredMessage = {
  type: "lease.transferred";
  nodeId?: string | undefined;
  sessionId: string;
  ownerId: string;
  epoch: number;
  expiresAt: string;
  expiresInMilliseconds?: number | undefined;
  replacedOccurrenceId: string;
} | {
  type: "lease.transferred";
  nodeId?: string | undefined;
  sessionId: string;
  ownerId: string;
  epoch: number;
  expiresAt: string;
  expiresInMilliseconds?: number | undefined;
  replacedSessionId: string;
};

export type InputAcceptedMessage = {
  type: "input.accepted";
  requestId: string;
  sessionId: string;
  epoch: number;
};

export type KeysAcceptedMessage = {
  type: "keys.accepted";
  requestId: string;
  nodeId: string;
  deliveryNote?: string | undefined;
  cancel?: "canceled" | "partly" | "already-received" | "refused" | "unknown" | undefined;
  inputLine?: {
    rows?: Array<string> | undefined;
    tooLong?: true | undefined;
    clearable?: false | undefined;
    unread?: true | undefined;
  } | undefined;
  sessionId: string;
} | {
  type: "keys.accepted";
  requestId: string;
  nodeId: string;
  deliveryNote?: string | undefined;
  cancel?: "canceled" | "partly" | "already-received" | "refused" | "unknown" | undefined;
  inputLine?: {
    rows?: Array<string> | undefined;
    tooLong?: true | undefined;
    clearable?: false | undefined;
    unread?: true | undefined;
  } | undefined;
  occurrenceId: string;
};

export type PromptAcceptedMessage = {
  type: "prompt.accepted";
  requestId: string;
  nodeId?: string | undefined;
  epoch: number;
  deliveryNote?: string | undefined;
  startedBy: "working" | "text";
  sessionId: string;
} | {
  type: "prompt.accepted";
  requestId: string;
  nodeId?: string | undefined;
  epoch: number;
  deliveryNote?: string | undefined;
  startedBy: "working" | "text";
  occurrenceId: string;
};

export type PromptDeliveredMessage = {
  type: "prompt.delivered";
  requestId: string;
  sessionId: string;
  epoch: number;
};

export type ReportStatusMessage = {
  type: "report.status";
  requestId: string;
  attemptId?: string | undefined;
  status: "queued" | "not-sent" | "possibly-written" | "written" | "unknown";
  holdMs?: number | undefined;
  held?: boolean | undefined;
};

export type PromptPendingMessage = {
  type: "prompt.pending";
  requestId: string;
  nodeId?: string | undefined;
  epoch: number;
  waitedMs: number;
  deliveryNote?: string | undefined;
  promptInComposer?: boolean | undefined;
  sessionId: string;
} | {
  type: "prompt.pending";
  requestId: string;
  nodeId?: string | undefined;
  epoch: number;
  waitedMs: number;
  deliveryNote?: string | undefined;
  promptInComposer?: boolean | undefined;
  occurrenceId: string;
};

export type QuestionAnswerAcceptedMessage = {
  type: "question.answer.accepted";
  requestId: string;
  agentId: string;
  questionId: string;
  outcome: "written" | "partial-delivery";
};

export type AgentSpawnedMessage = {
  type: "agent.spawned";
  requestId: string;
  nodeId: string;
  agentId: string;
  name: string;
  startedState?: "interactive_ready" | "working" | "blocked" | undefined;
  sessionId: string | null;
  paneId: string;
  parentAgentId: string | null;
  parentRef?: {
    kind: "name" | "id" | "cairn" | "session";
    node: string;
    value: string;
  } | undefined;
  role?: "orchestrator" | "lane" | "director" | undefined;
  agentKind?: "claude" | "codex" | "muse" | "gemini" | undefined;
  harness?: string | undefined;
  model?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | "unknown" | undefined;
  groupingStatus?: "grouped" | "ungrouped" | undefined;
  groupingReason?: string | undefined;
  trustSeeded?: "seeded" | "already-trusted" | "outside-spawn-root" | "not-applicable" | "failed" | undefined;
  route?: "gateway" | "own-login" | undefined;
  ownCopy?: {
    folder: string;
    branch: string;
    mainCheckout: string;
    others: Array<string>;
  } | undefined;
  ownCopyLine?: string | undefined;
  modelUnchecked?: boolean | undefined;
  occurrenceId: string;
  cairnAgentId?: string | undefined;
  cairnAgentIdStatus?: "recorded" | "unrecorded" | "store-unreadable" | undefined;
  cairnAgentIdReason?: "session-already-listed" | "no-store" | undefined;
  permissionMode?: "default" | "bypass" | undefined;
  orchestratorRole?: "not-set" | undefined;
};

export type AgentSpawnDeliveredMessage = {
  type: "agent.spawn.delivered";
  requestId: string;
  nodeId: string;
  name: string;
  paneId: string;
};

export type AgentSpawnPendingMessage = {
  type: "agent.spawn.pending";
  requestId: string;
  nodeId: string;
  name: string;
  paneId: string;
  waitedMs: number;
  orchestratorRole?: "not-set" | undefined;
};

export type AgentSpawnReleaseResultMessage = {
  type: "agent.spawn.release.result";
  requestId: string;
  nodeId: string;
  startAttemptId: string;
  outcome: "confirm" | "operator-release";
  confirmationToken?: string | undefined;
  paneVerified?: boolean | undefined;
  reservation?: {
    name: string;
    kind: string;
    phase: "create" | "start" | "live";
    paneId?: string | undefined;
  } | undefined;
  message?: string | undefined;
};

export type AgentSpawnStuckListedMessage = {
  type: "agent.spawn.stuck.listed";
  requestId: string;
  nodeId: string;
  starts: Array<{
    startAttemptId: string;
    name: string;
    paneId?: string | undefined;
    createdAt?: string | undefined;
    liveAt?: string | undefined;
    held?: boolean | undefined;
    reason?: string | undefined;
    settled?: boolean | undefined;
  }>;
};

export type DirectoryListingMessage = {
  type: "directory.listing";
  requestId: string;
  nodeId: string;
  relativePath: string;
  directories: Array<{
    name: string;
    relativePath: string;
  }>;
  truncated: boolean;
  absolutePath: string;
} | {
  type: "directory.listing";
  requestId: string;
  nodeId: string;
  relativePath: string;
  directories: Array<{
    name: string;
    relativePath: string;
  }>;
  truncated: boolean;
  displayName: string;
};

export type DirectoryResolvedMessage = {
  type: "directory.resolved";
  requestId: string;
  nodeId: string;
  relativePath: string;
  absolutePath: string;
} | {
  type: "directory.resolved";
  requestId: string;
  nodeId: string;
  relativePath: string;
} | {
  type: "directory.resolved";
  requestId: string;
  nodeId: string;
  reason: "outside_root" | "not_found" | "not_directory" | "invalid";
};

export type CorpusDocumentMessage = {
  type: "corpus.document";
  requestId: string;
  relativePath: string;
  content: string;
  source: "host-folder";
  readAt: string;
};

export type CorpusListingMessage = {
  type: "corpus.listing";
  requestId: string;
  prefix: string;
  cursor?: string | undefined;
  nextCursor: string | null;
  documents: Array<{
    relativePath: string;
    title: string;
    kind: string;
    modifiedAt: string;
  }>;
  truncated: boolean;
  source: "host-folder";
  readAt: string;
};

export type CorpusPrefixListingMessage = {
  type: "corpus.prefixListing";
  requestId: string;
  prefix: string;
  cursor?: string | undefined;
  nextCursor: string | null;
  directDocumentCount: number;
  prefixes: Array<{
    relativePath: string;
    documentCount: number;
    countComplete: boolean;
  }>;
  truncated: boolean;
  countsComplete: boolean;
  source: "host-folder";
  readAt: string;
};

export type CorpusStateMessage = {
  type: "corpus.state";
  requestId: string;
  source: "host-folder";
  readAt: string;
};

export type CorpusPublicationStateMessage = {
  type: "corpus.publication.state";
  requestId: string;
  canonicalNodeId: string | null;
  evidence: ({
    kind: "sample";
    sampleId: number;
    sampleAgeMilliseconds: number;
    result: ({
      kind: "none-yet";
    } | {
      kind: "clean";
      commitCheck: "equal" | "ahead" | "behind" | "diverged";
      unpublishedCommits: number;
      remoteOnlyCommits: number;
    } | {
      kind: "lag";
      lagMilliseconds: number;
      basis: "commit-time" | "file-time";
      clockSkew: boolean;
      pendingPaths: number;
      uncommittedPaths: number;
      committedPaths: number | null;
      unpublishedCommits: number | null;
      remoteOnlyCommits: number | null;
      commitCheck: "equal" | "ahead" | "behind" | "diverged" | "remote-unreachable" | "remote-timeout" | "remote-main-missing" | "remote-tip-not-local" | "history-failed";
    } | {
      kind: "failed";
      reason: "corpus-config-missing" | "corpus-config-invalid" | "not-canonical-host" | "authoring-root-missing" | "authoring-root-not-git" | "head-unborn" | "unexpected-branch" | "checkout-remote-mismatch" | "status-failed" | "status-timeout" | "stat-failed" | "collection-timeout" | "remote-unreachable" | "remote-timeout" | "remote-main-missing" | "remote-tip-not-local" | "history-failed";
    });
  } | {
    kind: "no-sample";
    reason: string;
  });
};

export type CorpusApprovalResultMessage = {
  type: "corpus.approval.result";
  requestId: string;
  nodeId: string;
  controlEpoch: string;
  result: ({
    outcome: "state";
    rootId: string;
    approvalRequired: boolean;
    unproved?: string | undefined;
  } | {
    outcome: "invalid-policy";
  } | {
    outcome: "operator-session-required";
  } | {
    outcome: "unsupported";
  } | {
    outcome: "wrong-root";
  } | {
    outcome: "refused";
    reason?: string | undefined;
  } | {
    outcome: "audit-failed";
  } | {
    outcome: "unknown";
  });
};

export type CorpusInboxListingMessage = {
  type: "corpus.inbox.listing";
  requestId: string;
  entries: Array<{
    stagedRelativePath: string;
    promotesTo: string;
    title: string;
    op: "create" | "update" | "create-topic";
    source: string | null;
    stagedAt: string | null;
    updatesPath: string | null;
    baseSha256: string | null;
    proposedTopics: Array<string>;
    proposedStatus: "Idea" | "Scoping" | "Investigating" | "Final Review" | "Reference" | "Review" | "Postmortem" | "Guide" | null;
    clearProposedStatus: boolean;
    modifiedAt: string;
    bytes: number;
    contentSha256: string;
    diff: Array<{
      type: "add" | "del" | "ctx";
      text: string;
    }> | null;
    stagedBody: string | null;
    stagedBodyTruncated: boolean;
  }>;
};

export type CorpusPromotedMessage = {
  type: "corpus.promoted";
  requestId: string;
  stagedRelativePath: string;
  promotesTo: string;
  stagedCleanupFailed: boolean;
  lockReleaseFailed: boolean;
  proposals?: {
    topicsApplied: Array<string>;
    topicsSkipped: Array<string>;
    topicsFailed: Array<string>;
    statusApplied: "Idea" | "Scoping" | "Investigating" | "Final Review" | "Reference" | "Review" | "Postmortem" | "Guide" | null;
    statusCleared: boolean;
  } | undefined;
};

export type CorpusDiscardedMessage = {
  type: "corpus.discarded";
  requestId: string;
  stagedRelativePath: string;
};

export type AgentKillAckMessage = {
  type: "agent.kill.ack";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  sessionId: string;
  paneId: string;
  daemonResult: "accepted" | "unknown";
  reportDueMs?: number | undefined;
};

export type AgentKillStalledMessage = {
  type: "agent.kill.stalled";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  sessionId: string;
  paneId: string;
  waitedMs: number;
  evidence: "departure-timeout" | "post-reset-occupant";
};

export type AgentKillReportMessage = {
  type: "agent.kill.report";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  sessionId: string;
  paneId: string;
  revision: number;
  departure: "pane-closed-seen" | "pane-exited-seen" | "snapshot-absent" | "not-confirmed";
  departureReason?: "stalled" | "post-reset-occupant" | "feed-unavailable" | "deadline" | undefined;
  verdict: "not-observed" | "survivors" | "not-fully-observed" | "none-running";
  fullyRemoved: boolean;
  agentProcess: "gone" | "running" | "unobserved";
  agentIdentified: boolean;
  agentProvider?: "antigravity" | undefined;
  coverage: "complete" | "partial";
  captureReason?: string | undefined;
  rereadReason?: string | undefined;
  unobservedCount: number;
  survivors: Array<{
    pid: number;
    basename: string;
    label: "agent" | "launcher" | "started-by-agent" | "other-process-in-pane" | "relationship-unknown";
  }>;
  zombies: Array<{
    pid: number;
    basename: string;
    label: "agent" | "launcher" | "started-by-agent" | "other-process-in-pane" | "relationship-unknown";
  }>;
  sampledAt?: string | undefined;
  rereadAt?: string | undefined;
};

export type AgentForgetResultMessage = {
  type: "agent.forget.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  kind: "pane_closed" | "record_dropped" | "unknown_agent" | "no_leg" | "live_agent" | "record_kept";
};

export type AgentParentSetResultMessage = {
  type: "agent.parent.set.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  feedDueMs: number;
  outcome: "updated" | "parent-not-found" | "not-orchestrator" | "self-parent" | "cycle" | "agent-starting" | "unsupported" | "write-failed" | "stale-fence" | "stale-leg" | "stale-daemon-generation" | "budget-expired" | "budget-too-large" | "cancelled";
};

export type AgentPaneSizeSetResultMessage = {
  type: "agent.pane-size.set.result";
  requestId: string;
  outcome: "done" | "unavailable";
};

export type AgentTicketSetResultMessage = {
  type: "agent.ticket.set.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  outcome: "updated" | "not-lane" | "unbound" | "unsupported";
};

export type AgentRenameResultMessage = {
  type: "agent.rename.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  outcome: "renamed" | "invalid-name" | "name-taken" | "agent-starting" | "unsupported";
  name: string;
  feedDueMs: number;
};

export type AgentRestartResultMessage = {
  type: "agent.restart.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  permissionMode: "default" | "bypass";
  outcome: "switching" | "unsent-text" | "same-mode" | "no-conversation" | "conversation-unreadable" | "conversation-saved-twice" | "bypass-not-allowed" | "unsupported" | "no-name" | "not-read-yet" | "profile-pinned" | "home-folder" | "in-progress" | "wrap-up-timeout";
  sessionId?: string | undefined;
  switchId?: string | undefined;
};

export type AgentModelRestartResultMessage = {
  type: "agent.model.restart.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "minimal" | null;
  outcome: "switching" | "working" | "draft" | "background-task" | "queued" | "question" | "in-progress" | "same-pair" | "model-not-served" | "models-unread" | "model-not-passed" | "mode-unread" | "screen-unread" | "bypass-not-allowed" | "no-conversation" | "conversation-unreadable" | "conversation-saved-twice" | "no-name" | "unsupported";
  sessionId?: string | undefined;
  switchId?: string | undefined;
};

export type AgentSpeedRestartResultMessage = {
  type: "agent.speed.restart.result";
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  codexSpeed: "default" | "priority";
  outcome: "switching" | "unsent-text" | "same-mode" | "no-conversation" | "conversation-unreadable" | "conversation-saved-twice" | "bypass-not-allowed" | "unsupported" | "no-name" | "not-read-yet" | "profile-pinned" | "home-folder" | "in-progress" | "wrap-up-timeout";
  sessionId?: string | undefined;
  switchId?: string | undefined;
};

export type ClientMessage =
  | FleetHealthGetMessage
  | TerminalOpenMessage
  | TerminalKeysMessage
  | TerminalCloseMessage
  | TerminalListSubscribeMessage
  | TerminalRecentReadMessage
  | FleetRailGroupsRequestMessage
  | AgentRolesRequestMessage
  | DirectorRoleRequestMessage
  | DirectorPaneSizeRequestMessage
  | DirectorCrewRequestMessage
  | RepositoryRenameRequestMessage
  | DirectorInboxRequestMessage
  | FleetAgentsRequestMessage
  | AgentInboxRequestMessage
  | AgentPreviousConversationRequestMessage
  | WorkflowChangeRequestMessage
  | DesignDecisionRequestMessage
  | ReceiptCheckRequestMessage
  | PullRequestAgentRequestMessage
  | PullRequestAgentFindMessage
  | OperatorRulingRequestMessage
  | OperatorAskRequestMessage
  | OperatorAskRunMessage
  | OperatorAskOutputMessage
  | MachineUpdateRunMessage
  | MachineUpdateCheckMessage
  | MachineUpdateOutputMessage
  | MachineUpdateSubscribeMessage
  | UsageGetMessage
  | TrackedWorkPageGetMessage
  | TrackedWorkSummaryGetMessage
  | TrackedWorkSliceGetMessage
  | TrackedWorkMayStartGetMessage
  | TrackedWorkPullRequestMergeCheckMessage
  | TrackedWorkPullRequestGetMessage
  | TrackedWorkRegisterMessage
  | TrackedWorkRemoveMessage
  | TrackedWorkOrchestratorSetMessage
  | TrackedWorkWorkflowSetMessage
  | TrackedWorkLiftedStopsGetMessage
  | DirectorStartupAsksRequestMessage
  | LaneModelSettingsRequestMessage
  | ReviewModelSettingsRequestMessage
  | DirectorGatewayRequestMessage
  | GatewayPauseRequestMessage
  | GatewayMoveAgentsRequestMessage
  | TrackedWorkDirectorRequestMessage
  | TrackedWorkBoardSettingRequestMessage
  | TrackedWorkWorkflowSettingRequestMessage
  | GlossaryDefineMessage
  | FleetJoinAnswerMessage
  | HelloMessage
  | TransportDropMessage
  | AgentFeedSubscribeMessage
  | AgentFeedUnsubscribeMessage
  | PaneAttachMessage
  | PaneResizeMessage
  | PaneDetachMessage
  | PaneRecentReadMessage
  | AgentCommandRequestMessage
  | AgentMessageRequestMessage
  | AgentCompactRequestMessage
  | LaneCopiesRequestMessage
  | AgentRestartsRequestMessage
  | AgentSessionsListMessage
  | TranscriptReadMessage
  | TranscriptItemReadMessage
  | LeaseClaimMessage
  | LeaseRenewMessage
  | LeaseReleaseMessage
  | SessionInputMessage
  | SessionKeysMessage
  | OccurrenceKeysMessage
  | SessionPromptMessage
  | ReportStatusGetMessage
  | AgentSpawnMessage
  | AgentSpawnManagedMessage
  | AgentSpawnReleaseMessage
  | AgentSpawnStuckListMessage
  | DirectoryListMessage
  | DirectoryResolveMessage
  | CorpusReadMessage
  | CorpusCancelMessage
  | CorpusListMessage
  | CorpusPrefixesMessage
  | CorpusStatusMessage
  | CorpusPublicationMessage
  | CorpusInboxMessage
  | CorpusApprovalMessage
  | ProfileReadMessage
  | ProfileProposeMessage
  | CorpusPromoteMessage
  | CorpusDiscardMessage
  | AgentKillMessage
  | AgentParentSetMessage
  | AgentTicketSetMessage
  | AgentPaneSizeSetMessage
  | FleetMachineNameSetMessage
  | AgentRenameMessage
  | AgentRestartMessage
  | AgentModelRestartMessage
  | AgentSpeedRestartMessage
  | AgentForgetMessage
  | AgentQuestionAnswerMessage;
export type ServerMessage =
  | LocalSignInsChangedMessage
  | FleetHealthSnapshotMessage
  | TerminalKeysAcceptedMessage
  | TerminalOpenedMessage
  | TerminalClosedMessage
  | TerminalListMessage
  | TerminalRecentMessage
  | FleetRailGroupsSnapshotMessage
  | AgentRolesSnapshotMessage
  | DirectorRoleResultMessage
  | DirectorPaneSizeResultMessage
  | DirectorCrewResultMessage
  | RepositoryRenameResultMessage
  | DirectorInboxResultMessage
  | FleetAgentsResultMessage
  | AgentInboxResultMessage
  | AgentPreviousConversationResultMessage
  | WorkflowChangeResultMessage
  | ReceiptCheckResultMessage
  | DesignDecisionResultMessage
  | PullRequestAgentResultMessage
  | OperatorRulingResultMessage
  | MachineUpdateResultMessage
  | MachineUpdateListMessage
  | OperatorAskResultMessage
  | UsageSnapshotMessage
  | TrackedWorkPageSnapshotMessage
  | TrackedWorkSummarySnapshotMessage
  | TrackedWorkSliceSnapshotMessage
  | TrackedWorkMayStartResultMessage
  | TrackedWorkPullRequestMergeCheckResultMessage
  | TrackedWorkPullRequestResultMessage
  | TrackedWorkRegisteredMessage
  | TrackedWorkRemovedMessage
  | TrackedWorkOrchestratorSavedMessage
  | TrackedWorkWorkflowSavedMessage
  | TrackedWorkLiftedStopsResultMessage
  | DirectorStartupAsksResultMessage
  | LaneModelSettingsResultMessage
  | ReviewModelSettingsResultMessage
  | DirectorGatewayResultMessage
  | GatewayPauseResultMessage
  | GatewayMoveAgentsResultMessage
  | TrackedWorkDirectorResultMessage
  | TrackedWorkBoardSettingResultMessage
  | TrackedWorkWorkflowSettingResultMessage
  | GlossaryDefinitionMessage
  | FleetJoinResultMessage
  | UpdateNoticeMessage
  | FleetJoinRequestsMessage
  | AgentSpawnPlacementMessage
  | ProfileResultMessage
  | FleetMachineNameSavedMessage
  | ErrorMessage
  | TransportDropAckMessage
  | HelloAckMessage
  | AgentFeedStatusMessage
  | AgentStateMessage
  | AgentGoneMessage
  | PaneAttachedMessage
  | PaneSnapshotMessage
  | PaneOutputMessage
  | PaneResyncRequiredMessage
  | PaneResizedMessage
  | PaneDetachedMessage
  | PaneRecentMessage
  | AgentCommandResultMessage
  | AgentMessageResultMessage
  | AgentCompactResultMessage
  | LaneCopiesResultMessage
  | AgentRestartsResultMessage
  | AgentSessionsListedMessage
  | TranscriptPageMessage
  | TranscriptItemChunkMessage
  | LeaseGrantedMessage
  | LeaseRejectedMessage
  | LeaseReleasedMessage
  | LeaseTransferredMessage
  | InputAcceptedMessage
  | KeysAcceptedMessage
  | PromptAcceptedMessage
  | PromptDeliveredMessage
  | ReportStatusMessage
  | PromptPendingMessage
  | QuestionAnswerAcceptedMessage
  | AgentSpawnedMessage
  | AgentSpawnDeliveredMessage
  | AgentSpawnPendingMessage
  | AgentSpawnReleaseResultMessage
  | AgentSpawnStuckListedMessage
  | DirectoryListingMessage
  | DirectoryResolvedMessage
  | CorpusDocumentMessage
  | CorpusListingMessage
  | CorpusPrefixListingMessage
  | CorpusStateMessage
  | CorpusPublicationStateMessage
  | CorpusApprovalResultMessage
  | CorpusInboxListingMessage
  | CorpusPromotedMessage
  | CorpusDiscardedMessage
  | AgentKillAckMessage
  | AgentKillStalledMessage
  | AgentKillReportMessage
  | AgentForgetResultMessage
  | AgentParentSetResultMessage
  | AgentPaneSizeSetResultMessage
  | AgentTicketSetResultMessage
  | AgentRenameResultMessage
  | AgentRestartResultMessage
  | AgentModelRestartResultMessage
  | AgentSpeedRestartResultMessage;
export type WireMessage = ClientMessage | ServerMessage;
export type ClientMessageType = ClientMessage["type"];
export type ServerMessageType = ServerMessage["type"];
export type WireMessageType = WireMessage["type"];
