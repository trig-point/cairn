import type { CommandMachine, CommandUser } from "./command-help.ts";

interface ToolAccess {
  readonly users: CommandUser | "any agent on your machines" | "director, orchestrator" | "Cairn's corpus reader";
  readonly machine: CommandMachine;
  readonly restriction?: string;
}

interface ToolReference {
  readonly description: string;
  readonly access: ToolAccess;
}

const namedDirector = { users: "director", machine: "any", restriction: "Only the named director can use this tool." } as const;
const connected = { users: "anyone on this machine", machine: "any", restriction: "This machine needs a current Cairn connection." } as const;
const local = { users: "anyone on this machine", machine: "any" } as const;
const inbox = { users: "any agent on your machines", machine: "any", restriction: "An agent can use only its own inbox from its machine." } as const;
const roleChange = { users: "director", machine: "any", restriction: "The named director cannot change its own role or one set by you." } as const;
const crewChange = { users: "director", machine: "any", restriction: "The named director adds an orchestrator it started and removes a crew it added." } as const;
const stop = { users: "director", machine: "any", restriction: "The named director stops agents in its directed crews." } as const;
const settingsRead = { users: "anyone on this machine", machine: "any", restriction: "The host requires a current machine sign-in." } as const;
const decision = { users: "anyone on this machine", machine: "any", restriction: "Writes need a registered agent pane." } as const;
const workflow = { users: "any agent on your machines", machine: "any", restriction: "A registered agent can change or read only its own submissions." } as const;
const pullRequest = { users: "anyone on this machine", machine: "any", restriction: "A lane names itself, an orchestrator names itself or its lanes, and a director names any agent." } as const;
const command = { users: "director, orchestrator", machine: "any", restriction: "An orchestrator commands its agents and the named director commands directed crews." } as const;
const send = { users: "any agent on your machines", machine: "any", restriction: "A lane writes up its chain, an orchestrator to its agents and peers, and the named director to other agents." } as const;
const starters = { users: "director, orchestrator", machine: "any", restriction: "The director must be the named director." } as const;
const repair = { users: "anyone on this machine", machine: "machine with review admission" } as const;
const internal = { users: "Cairn's corpus reader", machine: "host", restriction: "Only the corpus reader lists this tool." } as const;
const corpusWrite = { users: "anyone on this machine", machine: "any", restriction: "Writes go to the configured corpus host." } as const;
const knowledgeName = { users: "anyone on this machine", machine: "any", restriction: "The confirmation field must be true." } as const;
const pullRead = { users: "anyone on this machine", machine: "any", restriction: "The repository must be connected to Cairn." } as const;

export const CAIRN_TOOLS = {
  account_usage_read: { description: "Read every account's usage", access: connected },
  agent_command: { description: "Run an approved command in another agent's session", access: command },
  agent_inbox_ack: { description: "Acknowledge inbox entries", access: inbox },
  agent_inbox_read: { description: "Read your inbox", access: inbox },
  agent_send: { description: "Send a message to another agent", access: send },
  agents_not_back_dismiss: { description: "Dismiss an agent that did not come back", access: connected },
  agents_not_back_read: { description: "Read the agents that did not come back", access: connected },
  aidb_backlinks: { description: "AIDB document backlinks", access: local },
  aidb_conventions: { description: "AIDB document conventions", access: local },
  aidb_disposition_lookup: { description: "Look up a logbook disposition", access: local },
  aidb_find_duplicates: { description: "Find near-duplicate / overlapping AIDB docs", access: local },
  aidb_get: { description: "Get an AIDB document", access: local },
  aidb_graph: { description: "AIDB doc↔ticket↔topic graph", access: local },
  aidb_propose_topic: { description: "Propose a new AIDB topic", access: corpusWrite },
  aidb_recurrence: { description: "Query the recurrence corpus", access: local },
  aidb_search: { description: "Search the AIDB corpus", access: local },
  aidb_suggest_bridges: { description: "Suggest cross-domain bridges between AIDB docs", access: local },
  aidb_suggest_labels: { description: "Suggest tags / topics for an AIDB doc (gap-finder)", access: local },
  aidb_suggest_topics_for_content: { description: "Suggest topics for staged content", access: internal },
  aidb_topics: { description: "List AIDB topics", access: local },
  aidb_update: { description: "Update an existing AIDB document", access: corpusWrite },
  aidb_write: { description: "Write a new AIDB document", access: corpusWrite },
  cockpit_handoff: { description: "Hand the current session off to the Cairn cockpit", access: local },
  create_handoff: { description: "Publish a handoff directly to the live AIDB tree", access: corpusWrite },
  design_decision: { description: "Record the operator's design decision", access: decision },
  directed_crews_read: { description: "Read the directed crews", access: namedDirector },
  director_agent_stop: { description: "Stop an agent in a directed crew", access: stop },
  director_crew_set: { description: "Add a crew to the ones you direct, or take it off", access: crewChange },
  director_pane_size: { description: "Keep an agent's terminal at one size", access: namedDirector },
  director_role_set: { description: "Give an agent the role Orchestrator, or take it back", access: roleChange },
  gateway_endpoint_change: { description: "Rename a gateway endpoint or turn it on or off", access: namedDirector },
  gateway_endpoints_read: { description: "Read the gateway's endpoints", access: connected },
  gateway_keys_read: { description: "Read which gateway balancers cannot manage keys", access: connected },
  guide_read: { description: "Read a Cairn guide", access: local },
  index_status: { description: "AIDB search index status", access: local },
  knowledge_name_topic: { description: "Record a topic's confirmed name", access: knowledgeName },
  knowledge_read: { description: "Read what the knowledge log says about a subject", access: local },
  knowledge_record: { description: "Record a confirmed knowledge statement", access: corpusWrite },
  lane_copies_read: { description: "Read the lanes' own copies of the code", access: connected },
  lane_model_settings_read: { description: "Read fleet lane model settings", access: settingsRead },
  lane_model_settings_write: { description: "Save fleet lane model settings", access: namedDirector },
  lifted_stops: { description: "Read the lifted stops", access: starters },
  machines_read: { description: "Read the fleet's machines", access: namedDirector },
  paid_agents_read: { description: "Read the agents on a paid key", access: namedDirector },
  pull_request_agent: { description: "Who works on a pull request", access: pullRequest },
  receipt_check: { description: "Check the operator's words", access: connected },
  repository_forget: { description: "Take a former name out of a repository's history", access: local },
  repository_renamed: { description: "Record that a repository was renamed on GitHub", access: local },
  review_findings_record: { description: "Record what you decided about a review's findings", access: local },
  review_model_settings_read: { description: "Read fleet review model settings", access: settingsRead },
  review_model_settings_write: { description: "Save fleet review model settings", access: namedDirector },
  review_repair: { description: "Check a repair after a review", access: repair },
  review_report_read: { description: "Read the daily review report", access: local },
  review_risk_read: { description: "Read how much review a commit needs", access: local },
  review_risk_wrong: { description: "Store that a risk decision was wrong", access: local },
  review_run_read: { description: "Read stored pull request review runs", access: local },
  role_move_read: { description: "Read a move", access: namedDirector },
  startup_asks_read: { description: "Read the open start-up, stopped-host and gateway asks", access: namedDirector },
  tracked_work_add_project: { description: "Add a project or initiative to the Tracked work board", access: namedDirector },
  tracked_work_board_setting_change: { description: "Change which projects the board works out next steps for", access: namedDirector },
  tracked_work_board_setting_read: { description: "Read which projects the board works out next steps for", access: namedDirector },
  tracked_work_may_start: { description: "Read whether a lane may start on a ticket", access: connected },
  tracked_work_pull_request_read: { description: "Read pull request readiness", access: pullRead },
  tracked_work_ready_read: { description: "Read the ready tickets that nobody works on", access: connected },
  tracked_work_set_orchestrator: { description: "Set a tracked project's orchestrator", access: namedDirector },
  tracked_work_starts_read: { description: "Read the recorded agent starts", access: connected },
  workflow_change: { description: "Hand in a workflow change", access: workflow },
} satisfies Record<string, ToolReference>;

export type CairnToolName = keyof typeof CAIRN_TOOLS;
