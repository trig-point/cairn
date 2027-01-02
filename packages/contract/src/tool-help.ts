import { AGENT_ROLES, type AgentRole } from "./agent-role.ts";
import { CAIRN_COMMANDS, type CommandMachine, type CommandUser } from "./command-help.ts";

type ToolMachine = CommandMachine | "any except the Mac host's shared server" | "any (only reads on the Mac host's shared server)";

interface AgentToolListing {
  readonly roles: readonly [AgentRole, ...AgentRole[]];
  readonly hideFromOtherRoles?: boolean;
}

interface ToolAccess {
  readonly users: CommandUser | "any agent on your machines" | "director, orchestrator" | "Cairn's corpus reader";
  readonly machine: ToolMachine;
  readonly restriction?: string;
}

interface ToolReference {
  readonly description: string;
  readonly access: ToolAccess;
  readonly listing: AgentToolListing | "corpus" | "internal";
}

export function isAgentToolListed(roles: readonly AgentRole[], hideFromOtherRoles: boolean | undefined, role: string | undefined): boolean {
  return role === undefined || role === "" || (role !== "lane" && hideFromOtherRoles !== true)
    || roles.some(allowed => allowed === role);
}

function commandRestriction(name: string): string {
  const details = CAIRN_COMMANDS.get(name)?.[4];
  if (details?.kind !== "restriction") throw new Error(`Missing restriction for cairn ${name}`);
  return details.text;
}

const directorListing = { roles: ["director"] } as const;
const startersListing = { roles: ["director", "orchestrator"] } as const;
const allAgentListing = { roles: ["director", "orchestrator", "lane"] } as const;
const guideListing = { roles: AGENT_ROLES } as const;
const directorOnlyListing = { ...directorListing, hideFromOtherRoles: true } as const;
const noSharedServer = "any except the Mac host's shared server" as const;
const sharedReads = "any (only reads on the Mac host's shared server)" as const;

const namedDirector = { users: "director", machine: "any", restriction: "Only the named director can use this tool." } as const;
const namedDirectorShared = { ...namedDirector, machine: noSharedServer } as const;
const connected = { users: "anyone on this machine", machine: "any", restriction: "This machine needs a current Cairn connection." } as const;
const local = { users: "anyone on this machine", machine: "any" } as const;
const corpusRead = { ...local, restriction: "The configured corpus must be readable." } as const;
const reviewRead = { ...local, restriction: "This machine needs an admitted review store connection." } as const;
const inbox = { users: "any agent on your machines", machine: noSharedServer, restriction: commandRestriction("agent inbox read") } as const;
const previousConversation = { users: "any agent on your machines", machine: noSharedServer, restriction: commandRestriction("agent previous-conversation") } as const;
const roleChange = { users: "director", machine: noSharedServer, restriction: commandRestriction("director role set") } as const;
const crewChange = { users: "director", machine: noSharedServer, restriction: `${commandRestriction("director crew add")} It can remove only a crew it added.` } as const;
const stop = { users: "director", machine: noSharedServer, restriction: "Only the named director can use this tool. It stops agents under it, agents it started and agents in its crews. It cannot stop itself or a director." } as const;
const settingsRead = { users: "anyone on this machine", machine: "any", restriction: "The host requires a current machine sign-in." } as const;
const decision = { users: "anyone on this machine", machine: sharedReads, restriction: `${commandRestriction("decision add")} This applies to writes.` } as const;
const workflow = { users: "any agent on your machines", machine: noSharedServer, restriction: `${commandRestriction("workflow-change send")} ${commandRestriction("workflow-change list")} ${commandRestriction("workflow-change withdraw")}` } as const;
const pullRequest = { users: "anyone on this machine", machine: sharedReads, restriction: "A lane names only itself, needs a known ticket, and cannot replace a running worker lane. An orchestrator names itself or its lanes; a director names any agent." } as const;
const command = { users: "director, orchestrator", machine: noSharedServer, restriction: commandRestriction("agent command") } as const;
const send = { users: "any agent on your machines", machine: noSharedServer, restriction: commandRestriction("agent send") } as const;
const starters = { users: "director, orchestrator", machine: "any", restriction: "The director must be the named director." } as const;
const repair = { users: "anyone on this machine", machine: "machine with review admission" } as const;
const internal = { users: "Cairn's corpus reader", machine: "host", restriction: "Only the corpus reader lists this tool." } as const;
const corpusWrite = { users: "anyone on this machine", machine: "any", restriction: "Writes go to the configured corpus host." } as const;
const knowledgeName = { users: "anyone on this machine", machine: "any", restriction: "The operator must confirm the name and any new topic; writes go to the configured corpus host." } as const;
const pullRead = { users: "anyone on this machine", machine: "any", restriction: "The repository must be connected to Cairn." } as const;

export const CAIRN_TOOLS = {
  account_usage_read: { description: "Read every account's usage", access: connected, listing: startersListing },
  agent_command: { description: "Run an approved command in another agent's session", access: command, listing: startersListing },
  agent_inbox_ack: { description: "Acknowledge inbox entries", access: inbox, listing: allAgentListing },
  agent_inbox_read: { description: "Read your inbox", access: inbox, listing: allAgentListing },
  agent_send: { description: "Send a message to another agent", access: send, listing: allAgentListing },
  agents_not_back_dismiss: { description: "Dismiss an agent that did not come back", access: connected, listing: directorListing },
  agents_not_back_read: { description: "Read the agents that did not come back", access: connected, listing: directorListing },
  aidb_backlinks: { description: "AIDB document backlinks", access: corpusRead, listing: "corpus" },
  aidb_conventions: { description: "AIDB document conventions", access: local, listing: "corpus" },
  aidb_disposition_lookup: { description: "Look up a logbook disposition", access: corpusRead, listing: "corpus" },
  aidb_find_duplicates: { description: "Find near-duplicate / overlapping AIDB docs", access: corpusRead, listing: "corpus" },
  aidb_get: { description: "Get an AIDB document", access: corpusRead, listing: "corpus" },
  aidb_graph: { description: "AIDB doc↔ticket↔topic graph", access: corpusRead, listing: "corpus" },
  aidb_propose_topic: { description: "Propose a new AIDB topic", access: corpusWrite, listing: "corpus" },
  aidb_recurrence: { description: "Query the recurrence corpus", access: corpusRead, listing: "corpus" },
  aidb_search: { description: "Search the AIDB corpus", access: corpusRead, listing: "corpus" },
  aidb_suggest_bridges: { description: "Suggest cross-domain bridges between AIDB docs", access: corpusRead, listing: "corpus" },
  aidb_suggest_labels: { description: "Suggest tags / topics for an AIDB doc (gap-finder)", access: corpusRead, listing: "corpus" },
  aidb_suggest_topics_for_content: { description: "Suggest topics for staged content", access: internal, listing: "internal" },
  aidb_topics: { description: "List AIDB topics", access: corpusRead, listing: "corpus" },
  aidb_update: { description: "Update an existing AIDB document", access: corpusWrite, listing: "corpus" },
  aidb_write: { description: "Write a new AIDB document", access: corpusWrite, listing: "corpus" },
  cockpit_handoff: { description: "Hand the current session off to the Cairn cockpit", access: local, listing: "corpus" },
  create_handoff: { description: "Publish a handoff directly to the live AIDB tree", access: corpusWrite, listing: "corpus" },
  design_decision: { description: "Record the operator's design decision", access: decision, listing: allAgentListing },
  directed_crews_read: { description: "Read the directed crews", access: namedDirector, listing: directorListing },
  director_agent_stop: { description: "Stop an agent", access: stop, listing: directorOnlyListing },
  director_crew_set: { description: "Add a crew to the ones you direct, or take it off", access: crewChange, listing: directorListing },
  director_pane_size: { description: "Keep an agent's terminal at one size", access: namedDirectorShared, listing: directorListing },
  director_role_set: { description: "Give an agent the role Orchestrator, or take it back", access: roleChange, listing: directorListing },
  fleet_agents_read: { description: "List fleet agents", access: { users: "any agent on your machines", machine: noSharedServer, restriction: "A lane sees itself; an orchestrator sees its lanes, directors, and summaries of other orchestrators; the named director sees all visible agents." }, listing: allAgentListing },
  gateway_endpoint_change: { description: "Rename a gateway endpoint or turn it on or off", access: namedDirector, listing: directorListing },
  gateway_endpoints_read: { description: "Read the gateway's endpoints", access: connected, listing: directorListing },
  gateway_keys_read: { description: "Read which gateway balancers cannot manage keys", access: connected, listing: directorListing },
  guide_read: { description: "Read a Cairn guide", access: local, listing: guideListing },
  index_status: { description: "AIDB search index status", access: corpusRead, listing: "corpus" },
  knowledge_name_topic: { description: "Record a topic's confirmed name", access: knowledgeName, listing: "corpus" },
  knowledge_read: { description: "Read what the knowledge log says about a subject", access: corpusRead, listing: "corpus" },
  knowledge_record: { description: "Record a confirmed knowledge statement", access: corpusWrite, listing: "corpus" },
  lane_copies_read: { description: "Read the lanes' own copies of the code", access: connected, listing: directorListing },
  lane_model_settings_read: { description: "Read fleet lane model settings", access: settingsRead, listing: allAgentListing },
  lane_model_settings_write: { description: "Save fleet lane model settings", access: namedDirectorShared, listing: directorListing },
  lifted_stops: { description: "Read the lifted stops", access: starters, listing: startersListing },
  machines_read: { description: "Read the fleet's machines", access: namedDirector, listing: directorListing },
  paid_agents_read: { description: "Read the agents on a paid key", access: namedDirector, listing: directorListing },
  previous_conversation_read: { description: "Read your direct predecessor's saved conversation", access: previousConversation, listing: allAgentListing },
  pull_request_agent: { description: "Who works on a pull request", access: pullRequest, listing: allAgentListing },
  receipt_check: { description: "Check the operator's words", access: connected, listing: allAgentListing },
  repository_forget: { description: "Take a former name out of a repository's history", access: { ...local, restriction: "The host needs a review store." }, listing: directorListing },
  repository_renamed: { description: "Record that a repository was renamed on GitHub", access: { ...local, restriction: "The host needs a review store and must confirm the rename on GitHub." }, listing: directorListing },
  review_findings_record: { description: "Record what you decided about a review's findings", access: reviewRead, listing: allAgentListing },
  review_model_settings_read: { description: "Read fleet review model settings", access: settingsRead, listing: allAgentListing },
  review_model_settings_write: { description: "Save fleet review model settings", access: namedDirector, listing: directorOnlyListing },
  review_repair: { description: "Check a repair after a review", access: repair, listing: startersListing },
  review_report_read: { description: "Read the daily review report", access: reviewRead, listing: directorListing },
  review_risk_read: { description: "Read how much review a commit needs", access: reviewRead, listing: startersListing },
  review_risk_wrong: { description: "Store that a risk decision was wrong", access: reviewRead, listing: startersListing },
  review_run_read: { description: "Read stored pull request review runs", access: reviewRead, listing: startersListing },
  role_move_read: { description: "Read a move", access: namedDirector, listing: directorListing },
  startup_asks_read: { description: "Read the open start-up, stopped-host and gateway asks", access: namedDirector, listing: directorListing },
  tracked_work_add_project: { description: "Add a project or initiative to the Tracked work board", access: { ...namedDirector, restriction: `${namedDirector.restriction} The Linear workspace must be connected.` }, listing: directorListing },
  tracked_work_board_setting_change: { description: "Change which projects the board works out next steps for", access: namedDirector, listing: directorListing },
  tracked_work_board_setting_read: { description: "Read which projects the board works out next steps for", access: namedDirector, listing: directorListing },
  tracked_work_may_start: { description: "Read whether a lane may start on a ticket", access: connected, listing: startersListing },
  tracked_work_pull_request_read: { description: "Read pull request readiness", access: pullRead, listing: startersListing },
  tracked_work_ready_read: { description: "Read the ready tickets that nobody works on", access: connected, listing: directorListing },
  tracked_work_set_orchestrator: { description: "Set a tracked project's orchestrator", access: namedDirectorShared, listing: directorListing },
  tracked_work_starts_read: { description: "Read the recorded agent starts", access: connected, listing: startersListing },
  tracked_work_workflow_setting: { description: "Read or change a project's post-merge setting", access: { ...namedDirector, restriction: `${namedDirector.restriction} ${commandRestriction("tracked-work workflow-setting")}` }, listing: directorListing },
  workflow_change: { description: "Hand in a workflow change", access: workflow, listing: allAgentListing },
} satisfies Record<string, ToolReference>;

export type CairnToolName = keyof typeof CAIRN_TOOLS;
