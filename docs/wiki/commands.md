<!-- Generated from packages/contract/src/command-help.ts and tool-help.ts with pnpm --filter @cairn/contract generate. -->
# Commands

Find Cairn commands and MCP tools and who can use them.

## Commands

A command can refuse for other reasons and will say why.

| Command | What it does | Who can use it | Machine |
| --- | --- | --- | --- |
| `cairn lane start` | Starts an agent on one of your machines with a written brief. | anyone on this machine. Only the named director can use --orchestrator. | any |
| `cairn lane starts list` | Lists a machine's unfinished agent starts, marking held launch slots and ended starts. | anyone on this machine | any |
| `cairn lane starts clear` | Clears one stuck agent start on a machine after checking its pane, freeing the launch slot. | anyone on this machine. Managed starts require your confirmation in the browser. | any |
| `cairn lane resume` | Resumes a saved agent session in an existing terminal pane on this machine. | anyone on this machine. Muse sessions can resume only on macOS. | any |
| `cairn lane recent` | Lists recently ended lanes with their folder, session and the command to reopen each. | anyone on this machine | any |
| `cairn lane reopen` | Starts a closed lane again by name, resuming its saved session with a new brief. | anyone on this machine | any |
| `cairn lane templates` | Lists the saved lane templates that a lane start can use. | anyone on this machine | any |
| `cairn lane canary` | Tests that a Claude or Codex agent can start and close on this machine. | anyone on this machine | any |
| `cairn lane set-parent` | Puts a running agent under another parent agent, or clears its parent. | anyone on this machine | any |
| `cairn lane set-ticket` | Changes which ticket a running lane shows on in Tracked work. | you, director, orchestrator. A lane's orchestrator can change its ticket. | any |
| `cairn lane stop` | Closes a lane's pane and reports whether any of its processes are still running. | you, director, orchestrator. An orchestrator stops its lanes; the named director stops agents under it, agents it started, or agents in its crews. Nobody can stop themselves or a director. | any |
| `cairn lane not-back` | Lists the agents a Herdr restart did not bring back, and why. | anyone on this machine | any |
| `cairn lane not-back dismiss` | Drops an agent from the not-back list, so Cairn won't bring it back. | anyone on this machine | any |
| `cairn lane pull-request` | Shows or records which agent works on a pull request. | anyone on this machine. A lane names only itself, needs a ticket unless it opened the pull request, and cannot replace a running worker lane. An orchestrator names itself or its lanes; a director names any agent. | any |
| `cairn lane parent` | Prints, as one JSON line, which agent the agent in a pane is under now. | anyone on this machine | any |
| `cairn lane direct start` | Starts an agent on this machine without the host, for use during an outage. | anyone on this machine | any |
| `cairn lane direct register` | Registers an agent already running in a Herdr pane so Cairn can follow it. | anyone on this machine | any |
| `cairn agent command` | Sends a running agent the command that reconnects its tools, and reports the outcome. | director, orchestrator. An orchestrator commands its agents. The named director commands directed crews. | any |
| `cairn agent list` | Lists the agents visible to your role across your machines. | director, orchestrator, lane. The named director sees the fleet, an orchestrator sees its lanes and other orchestrators as summaries, and a lane sees itself. | any |
| `cairn agent inbox read` | Reads a page of your agent inbox. | director, orchestrator, lane. An agent can use only its own inbox from its machine. | any |
| `cairn agent inbox ack` | Acknowledges inbox entries by ID. | director, orchestrator, lane. An agent can use only its own inbox from its machine. | any |
| `cairn agent previous-conversation` | Reads a page of the saved conversation of the agent you took over from. | director, orchestrator, lane. Only the live recorded successor in its own pane can read its direct predecessor's conversation, and never an operator-only one. | any |
| `cairn agent send` | Sends a message to another agent and reports its delivery status. | director, orchestrator, lane. A lane writes up its chain; an orchestrator writes to its agents, other orchestrators or the director. The named director writes to any other agent; repeat an ID from the same pane and machine. | any |
| `cairn director post` | An orchestrator or director posts a decision, blocker, or result to the director's inbox. | director, orchestrator. The agent needs a saved role; its machine's crew, if set, must match the crew of the director's machine. | any |
| `cairn director read` | Shows the unread entries in the director's inbox. | director. Only the named director can use this command. | any |
| `cairn director ack` | Marks one director inbox entry as acknowledged. | director. Only the named director can use this command. | any |
| `cairn director escalate` | Turns a director inbox entry into an ask for the operator. | director. Only the named director can use this command. | any |
| `cairn director status` | An orchestrator or director saves a status, and the named director reads saved statuses. | director, orchestrator. Saving needs a saved role; the agent's machine crew, if set, must match the crew of the director's machine. Only the named director reads statuses. | any |
| `cairn director role set` | Gives an agent the Orchestrator role, when run by the named director. | director. Only the named director can give or take back this role. The director cannot change its own role or one set by you. | any |
| `cairn director role clear` | Takes back an Orchestrator role that the director gave an agent. | director. Only the named director can give or take back this role. The director cannot change its own role or one set by you. | any |
| `cairn director crew add` | Adds a crew the director started to the crews it directs. | director. Only the named director can add an orchestrator it started in a listed repository. If the orchestrator's machine has a crew, it must match the crew of the director's machine. | any |
| `cairn director crew remove` | Removes a crew that the director had added to the crews it directs. | director. Only the named director can use this command. | any |
| `cairn ruling list` | Lists operator rulings as JSON, optionally including ended ones. | anyone on this machine | any |
| `cairn ruling add` | Records a new operator ruling from a JSON payload on stdin. | anyone on this machine | any |
| `cairn ruling clear` | Ends a temporary or work-bound operator ruling, keeping the reason. | anyone on this machine | any |
| `cairn ruling retire` | Retires a standing operator ruling, recording the words that retired it. | anyone on this machine | any |
| `cairn ruling scope` | Changes which crews an active operator ruling applies to. | anyone on this machine | any |
| `cairn ruling import` | Imports existing operator ruling entries into the host's store, skipping identical ones. | anyone on this machine | any |
| `cairn ask post` | Posts a question for the operator to answer in the browser, and prints its link. | anyone on this machine. Reuse an ID only from the machine that posted it. | any |
| `cairn ask get` | Shows an ask's status and answer, or how the answer was delivered. | anyone on this machine. Any paired machine can read an ask; an answer that holds a key is returned only to the posting machine. | any |
| `cairn ask update` | Replaces the body text of an ask. | anyone on this machine. Use the machine that posted it. | any |
| `cairn ask withdraw` | Withdraws an ask. | anyone on this machine. Use the machine that posted it. | any |
| `cairn ask receipt` | Shows this machine's own record of asks sent for a pane, without asking the host. | anyone on this machine | any |
| `cairn answer post` | Posts a finished answer to a question on the Operator answers page, and prints its link. | anyone on this machine. Reuse an ID only from the machine that posted it. | any |
| `cairn answer get` | Shows a posted answer, its question and when it was read. | anyone on this machine. Use the machine that posted it. | any |
| `cairn guide` | Prints a guide written for agents, or lists the guides. | anyone on this machine | any |
| `cairn usage` | Shows how much of each AI account is used, with a summary for each provider. | anyone on this machine | any |
| `cairn repository renamed` | Records a GitHub repository rename so its reviews stay in one history. | anyone on this machine | any |
| `cairn repository forget` | Removes one former name from a repository's recorded renames. | anyone on this machine | any |
| `cairn workflow-change send` | Hands changed GitHub workflow files on a pushed branch to Cairn, sending nothing to GitHub. | director, orchestrator, lane. The caller must be in a registered agent pane. | any |
| `cairn workflow-change list` | Lists this agent's waiting workflow changes. | director, orchestrator, lane. A registered agent can see only its own changes on the machine that submitted them. | any |
| `cairn workflow-change withdraw` | Withdraws a waiting workflow change and drops the file contents you handed in. | director, orchestrator, lane. A registered agent can withdraw only its own changes from the machine that submitted them. | any |
| `cairn decision add` | Records a design decision in the operator's own words, which agents cannot change or remove. | director, orchestrator, lane. The caller must be in a registered agent pane. | any |
| `cairn decision build` | Links the tickets that build a recorded design decision. | director, orchestrator, lane. The caller must be in a registered agent pane. | any |
| `cairn decision list` | Lists the recorded design decisions. | anyone on this machine | any |
| `cairn decision pivot` | Asks the operator to change or end a design decision, which stays in force until the answer. | director, orchestrator, lane. The caller must be in a registered agent pane. | any |
| `cairn receipt check` | Says whether you wrote given words in a message or answer, and changes nothing. | anyone on this machine | any |
| `cairn knowledge reads` | Counts how often agents read the knowledge log, by status, on the corpus host. | anyone on this machine | host only |
| `cairn tracked-work list` | A director sees their crews' projects by default and others see all, with --all showing every project. | anyone on this machine | any |
| `cairn tracked-work show` | Shows one tracked item's status, orchestrator, next step, tickets and pull requests. | anyone on this machine | any |
| `cairn tracked-work review-tokens` | Shows the tokens that reviews and builds used for recently merged pull requests. | anyone on this machine | any |
| `cairn tracked-work may-start` | Says whether a lane may start on a ticket, or what it waits for. | anyone on this machine | any |
| `cairn tracked-work pr-read` | Reads one pull request fresh: head commit, required checks, review and ticket. | anyone on this machine | any |
| `cairn pull-request merge` | Checks the ledger and merges one pull request at the given head. | anyone on this machine | any |
| `cairn tracked-work starts` | Shows recorded agent starts and the may-start answer each one got. | anyone on this machine | any |
| `cairn tracked-work board-setting` | Shows or changes, on the host, which projects the board covers and its limits. | anyone on this machine | host only |
| `cairn tracked-work workflow-setting` | Reads or changes a project's post-merge statuses or workflow repository. | anyone on this machine. Requires a tracked project item ID. | host only |
| `cairn tracked-work clear-merge-observations` | Deletes the stored merge observations from tracked work, with the sidecar stopped. | anyone on this machine | host only |
| `cairn tracked-work backup` | Copies tracked work, asks and rulings into a new folder, without answer pictures. | anyone on this machine | host only |
| `cairn tracked-work restore` | Replaces tracked work, asks and rulings from a backup, deleting newer answer pictures. | anyone on this machine | host only |
| `cairn keel check` | Checks that a tasks file's keel block is valid, optionally against a base branch. | anyone on this machine | any |
| `cairn architecture check` | Checks a repository's committed architecture map against the files it points at. | anyone on this machine | any |
| `cairn install` | Installs or updates the host or member role on this machine and starts it. | anyone on this machine. A new member needs approval on the host. | any |
| `cairn admit` | Admits a member machine to this host's fleet using its node ID and credential. | anyone on this machine | host only |
| `cairn revoke` | Removes a machine from your fleet, restarting the host's service to cut its access. | anyone on this machine. Only the host can revoke another machine. | any |
| `cairn corpus init` | Creates the corpus folder on the installed host. | anyone on this machine | host only |
| `cairn corpus restore` | Copies a backed-up corpus folder into place as this host's corpus, leaving the backup unchanged. | anyone on this machine | host only |
| `cairn uninstall` | Removes Cairn from this machine, including saved keys, chat images and gateway sign-ins. | anyone on this machine | any |
| `cairn backup init` | Sets up a GitHub-backed backup job for this machine, or refreshes the saved GitHub host keys. | anyone on this machine. A canonical backup must be set up on the corpus host. | macOS or Windows |
| `cairn backup run` | Runs one backup job now, pushing to its repository under a time limit. | anyone on this machine. A canonical backup runs on the corpus host. | machine named in the backup job |
| `cairn backup status` | Shows when a backup job last ran and succeeded, and fails if too old. | anyone on this machine | any |
| `cairn backup verify` | Extracts a backup branch into an empty folder and checks that it is complete and intact. | anyone on this machine | any |
| `cairn sign-herdr` | Signs the herdr program on macOS with a local signing identity, or discards a pending one. | anyone on this machine | macOS |
| `cairn settings reset` | Resets one saved model, effort or pool setting, or all of them, on the running connector. | anyone on this machine | any |
| `cairn mcp prepare` | Installs Cairn's pinned copy of mcp-mux, the program that shares the corpus server. | anyone on this machine | Apple silicon Mac |
| `cairn mcp reset` | Removes Cairn's pinned copy of mcp-mux. | anyone on this machine | Apple silicon Mac |
| `cairn mcp install` | Registers the shared corpus server with Claude Code for your user. | anyone on this machine | Apple silicon Mac |
| `cairn mcp restart-corpus` | Restarts the shared corpus server on a new release and checks that the expected version answers. | anyone on this machine | Apple silicon Mac |
| `cairn setup` | Walks through setting up this machine as a host or member, skipping steps already done. | anyone on this machine. A new member needs approval on the host. | any |
| `cairn setup install` | Runs only setup's install part: tools, configuration and services, without the web address. | anyone on this machine. A new member needs approval on the host. | any |
| `cairn setup connect` | Sets up the host's Cloudflare web address and checks that it and the gateways are reachable. | anyone on this machine | host only |
| `cairn setup agents` | Registers Cairn's corpus server with the coding agents on this machine. | anyone on this machine | any |
| `cairn setup check` | Checks from the host that every machine's agents work. | anyone on this machine | host only |
| `cairn machine rename` | Changes the display name of this machine, or of another fleet machine by node ID. | anyone on this machine. --node works only on the host. | any |
| `cairn host-state save` | Saves a copy of everything on the host that an update can change into a new folder. | anyone on this machine | host only |
| `cairn host-state check-restore` | Checks the install lock and role move state to see whether a Windows host-state restore can begin. | anyone on this machine | Windows host |
| `cairn host-state restore` | Puts a saved host state back and leaves Cairn's tasks stopped for you to start. | anyone on this machine | host only |
| `cairn role-move status` | Shows an unfinished move of the host or gateway role, and what it needs. | anyone on this machine | machine with the move's record |
| `cairn role-move go-back` | Reverses a role move before the host records it as started. | anyone on this machine | machine that runs the move |
| `cairn role-move end-wait` | Uses the move reference from status to finish when the old machine is gone. | anyone on this machine | machine that runs the move |
| `cairn role-move end` | Clears stopped moves and keeps damaged journals. Copy the id@recordAt reference from status for --recover-open or --new-lost. Use --new-lost only if the destination is lost for good. Use --cleanup-gateways to settle an ended gateway move on this machine or --discard-gateway-role-plan to keep the current files and remove its saved plan. | anyone on this machine | machine with the move's record |
| `cairn role-move start` | Reports that moving the host or gateways is unavailable. | anyone on this machine | any |
| `cairn paths` | Prints this computer's Cairn folders, commands and services as JSON. | anyone on this machine | any |
| `cairn bot-round-sweep` | Records review bot findings from pull requests merged since a given date into review history. | anyone on this machine | any |
| `cairn bot-round-sweep install` | Installs a macOS job that runs the bot review sweep daily at 6 AM Eastern. | anyone on this machine | macOS |
| `cairn model-gateway login` | Signs in the model gateway's accounts, or with gemini saves a Gemini API key. | anyone on this machine | gateway machine |
| `cairn model-gateway usage` | Shows request counts and status for the Gemini gateway's accounts and keys. | anyone on this machine | gateway machine |
| `cairn model-gateway open` | Turns on the Gemini gateway's local management page and copies its key to the clipboard. | anyone on this machine | gateway machine |
| `cairn model-gateway close` | Turns off the Gemini gateway's local management page. | anyone on this machine | gateway machine |
| `cairn model-gateway update` | Updates TeamClaude to this release's version; new requests fail and replies may be cut. | anyone on this machine | gateway machine |
| `cairn model-gateway stop` | Stops this machine's model gateways; model requests through them fail until restarted. | anyone on this machine | machine with the gateway record, including gateways on other Docker hosts |
| `cairn model-gateway start` | Starts the stopped model gateway servers and waits for them to answer. | anyone on this machine | gateway machine |
| `cairn model-gateway remove` | Removes one Gemini key; removing the last one stops Gemini on every machine. | anyone on this machine | gateway machine |
| `cairn model-gateway replace` | Replaces one Gemini API key, asking for the new key at a hidden prompt. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint add` | Adds an OpenAI-compatible endpoint and its models to the Gemini gateway, asking for its API key. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint change` | Changes an endpoint's address, or replaces its whole list of models. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint key` | Replaces an endpoint's API key, asked at a hidden prompt. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint on` | Turns an endpoint on. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint off` | Turns an endpoint off without removing it. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint remove` | Removes an endpoint and its saved API key from the gateway. | anyone on this machine | gateway machine |
| `cairn model-gateway endpoint list` | Lists the gateway's endpoints with their state, address and models. | anyone on this machine | gateway machine |
| `cairn model-gateway grok claim` | Claims an existing Grok sign-in under paid-grok. | anyone on this machine | gateway machine |
| `cairn review-request` | Sends one review-history request, read from standard input as JSON, and prints the answer. | anyone on this machine | any |
| `cairn review-report` | Prints one day's review report as Markdown, yesterday's by default. | anyone on this machine | any |
| `cairn review-panel` | Has a panel of AI reviewers review a local checkout and prints their results. | anyone on this machine | machine with review admission |
| `cairn review-repair` | Checks whether changes to a pull request address its open review findings. | anyone on this machine | machine with review admission |
| `cairn review-panel calibrate` | Measures how many review panels a machine can run at once. | anyone on this machine | macOS or Linux machine named in the calibration plan |
| `cairn review-panel model-settings` | Shows review model settings and their source. | anyone on this machine | any |
| `cairn review-panel ship` | Runs a review of an exact commit and checks its evidence, or reads that round's stored records. | anyone on this machine. A review runs only on a machine with review admission. | any |
| `cairn review-panel record` | Records what you decided about findings from a stored review run. | anyone on this machine. For a run stored on another machine, use --machine. | any |
| `cairn review-panel store` | Sends a finished review run still waiting on this machine to the review store. | anyone on this machine | machine with the waiting review |
| `cairn review-panel activate` | Turns on review admission on this machine, a one-time step before panels can run. | anyone on this machine | macOS, Linux or Windows |
| `cairn tracked-work register` | Only says to register projects with the Track form on the Tracked work page. | anyone on this machine | any |
| `cairn profile --host history` | Shows the shared agent profile's current revision and earlier ones. | anyone on this machine | host only |
| `cairn profile --host import` | Proposes the first shared profile from this computer's agent-config files. | anyone on this machine | host only |
| `cairn profile --host export` | Prints one approved revision of the shared profile, with its files. | anyone on this machine | host only |
| `cairn profile --host restore` | Replaces the shared profile and its history with a backup, after browser confirmation. | anyone on this machine. You must confirm in the browser. | host only |
| `cairn profile --host propose` | Submits a profile change from a file, which applies only once published. | anyone on this machine | host only |
| `cairn profile --host review` | Gives a browser link showing what a proposed profile change would alter. | anyone on this machine | host only |
| `cairn profile --host publish` | Makes a proposed change the shared profile, after you confirm in the browser. | anyone on this machine. You must confirm in the browser. | host only |
| `cairn profile --host rollback` | Brings back an earlier profile revision, after you confirm in the browser. | anyone on this machine. You must confirm in the browser. | host only |
| `cairn profile --host verify-backup` | Checks that a profile backup file is usable and shows what it holds. | anyone on this machine | host only |
| `cairn profile --lane history` | Shows the host's current shared profile revision and earlier ones, from a member. | anyone on this machine | any |
| `cairn profile --lane export` | Prints one approved profile revision, fetched from the host. | anyone on this machine | any |
| `cairn profile --lane propose` | Sends the host a profile change, which applies only once the operator publishes it. | anyone on this machine | any |
| `cairn profile --member stage-claude` | Prepares the approved shared profile for Claude on this member, and checks it loads. | anyone on this machine | macOS |
| `cairn profile --member launch-claude` | Starts Claude on this member with a chosen approved profile revision. | anyone on this machine | macOS |
| `cairn profile --member resume-claude` | Resumes a Claude session on this member, keeping any profile it started with. | anyone on this machine. A session with a pinned profile requires macOS. | any |
| `cairn profile --codex install` | Adds the shared rules and skill to Codex, refusing to replace your own. | anyone on this machine | macOS |
| `cairn profile --codex check` | Checks that the installed shared profile is ready for Codex to use. | anyone on this machine | macOS |
| `cairn review-panel ship run` | Has the AI panel review one exact commit and checks the result covers it. | anyone on this machine | machine with review admission |
| `cairn review-panel ship records` | Shows the stored review records for one review round of a commit. | anyone on this machine | any |
| `cairn open` | Opens Cairn in your browser, or shows the address to open. | anyone on this machine | host only |
| `cairn lane copies` | Lists the lanes' own copies of the code on your machines. | anyone on this machine | any |

## MCP tools

The "Who can use it" column describes who can call each tool. Some sessions list fewer tools.

| Tool | What it does | Who can use it | Listed for | Machine |
| --- | --- | --- | --- | --- |
| `account_usage_read` | Read every account's usage | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `agent_command` | Run an approved command in another agent's session | director, orchestrator. An orchestrator commands its agents. The named director commands directed crews. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `agent_inbox_ack` | Acknowledge inbox entries | any agent on your machines. An agent can use only its own inbox from its machine. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |
| `agent_inbox_read` | Read your inbox | any agent on your machines. An agent can use only its own inbox from its machine. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |
| `agent_send` | Send a message to another agent | any agent on your machines. A lane writes up its chain; an orchestrator writes to its agents, other orchestrators or the director. The named director writes to any other agent; repeat an ID from the same pane and machine. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |
| `agents_not_back_dismiss` | Dismiss an agent that did not come back | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `agents_not_back_read` | Read the agents that did not come back | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `aidb_backlinks` | AIDB document backlinks | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_conventions` | AIDB document conventions | anyone on this machine. | orchestrator, lane, director, no role, other role | any |
| `aidb_disposition_lookup` | Look up a logbook disposition | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_find_duplicates` | Find near-duplicate / overlapping AIDB docs | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_get` | Get an AIDB document | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_graph` | AIDB doc↔ticket↔topic graph | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_propose_topic` | Propose a new AIDB topic | anyone on this machine. Writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `aidb_recurrence` | Query the recurrence corpus | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_search` | Search the AIDB corpus | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_suggest_bridges` | Suggest cross-domain bridges between AIDB docs | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_suggest_labels` | Suggest tags / topics for an AIDB doc (gap-finder) | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_topics` | List AIDB topics | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `aidb_update` | Update an existing AIDB document | anyone on this machine. Writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `aidb_write` | Write a new AIDB document | anyone on this machine. Writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `cockpit_handoff` | Hand the current session off to the Cairn cockpit | anyone on this machine. | orchestrator, lane, director, no role, other role | any |
| `create_handoff` | Publish a handoff directly to the live AIDB tree | anyone on this machine. Writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `design_decision` | Record the operator's design decision | anyone on this machine. The caller must be in a registered agent pane. This applies to writes. | orchestrator, lane, director, no role, other role | any (only reads on the Mac host's shared server) |
| `directed_crews_read` | Read the directed crews | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `director_agent_stop` | Stop an agent | director. Only the named director can use this tool. It stops agents under it, agents it started and agents in its crews. It cannot stop itself or a director. | director, no role | any except the Mac host's shared server |
| `director_crew_set` | Add a crew to the ones you direct, or take it off | director. Only the named director can add an orchestrator it started in a listed repository. If the orchestrator's machine has a crew, it must match the crew of the director's machine. It can remove only a crew it added. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `director_pane_size` | Keep an agent's terminal at one size | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `director_role_set` | Give an agent the role Orchestrator, or take it back | director. Only the named director can give or take back this role. The director cannot change its own role or one set by you. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `fleet_agents_read` | List fleet agents | any agent on your machines. A lane sees itself; an orchestrator sees its lanes, directors, and summaries of other orchestrators; the named director sees all visible agents. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |
| `gateway_endpoint_change` | Rename a gateway endpoint or turn it on or off | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `gateway_endpoints_read` | Read the gateway's endpoints | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `gateway_keys_read` | Read which gateway balancers cannot manage keys | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `guide_read` | Read a Cairn guide | anyone on this machine. | orchestrator, lane, director, no role, other role | any |
| `index_status` | AIDB search index status | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `knowledge_name_topic` | Record a topic's confirmed name | anyone on this machine. The operator must confirm the name and any new topic; writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `knowledge_read` | Read what the knowledge log says about a subject | anyone on this machine. The configured corpus must be readable. | orchestrator, lane, director, no role, other role | any |
| `knowledge_record` | Record a confirmed knowledge statement | anyone on this machine. Writes go to the configured corpus host. | orchestrator, lane, director, no role, other role | any |
| `lane_copies_read` | Read the lanes' own copies of the code | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `lane_model_settings_read` | Read fleet lane model settings | anyone on this machine. The host requires a current machine sign-in. | orchestrator, lane, director, no role, other role | any |
| `lane_model_settings_write` | Save fleet lane model settings | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `lifted_stops` | Read the lifted stops | director, orchestrator. The director must be the named director. | orchestrator, director, no role, other role | any |
| `machines_read` | Read the fleet's machines | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `paid_agents_read` | Read the agents on a paid key | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `previous_conversation_read` | Read your direct predecessor's saved conversation | any agent on your machines. Only the live recorded successor in its own pane can read its direct predecessor's conversation, and never an operator-only one. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |
| `pull_request_agent` | Who works on a pull request | anyone on this machine. A lane names only itself, needs a known ticket, and cannot replace a running worker lane. An orchestrator names itself or its lanes; a director names any agent. | orchestrator, lane, director, no role, other role | any (only reads on the Mac host's shared server) |
| `receipt_check` | Check the operator's words | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, lane, director, no role, other role | any |
| `repository_forget` | Take a former name out of a repository's history | anyone on this machine. The host needs a review store. | orchestrator, director, no role, other role | any |
| `repository_renamed` | Record that a repository was renamed on GitHub | anyone on this machine. The host needs a review store and must confirm the rename on GitHub. | orchestrator, director, no role, other role | any |
| `review_findings_record` | Record what you decided about a review's findings | anyone on this machine. This machine needs an admitted review store connection. | orchestrator, lane, director, no role, other role | any |
| `review_model_settings_read` | Read fleet review model settings | anyone on this machine. The host requires a current machine sign-in. | orchestrator, lane, director, no role, other role | any |
| `review_model_settings_write` | Save fleet review model settings | director. Only the named director can use this tool. | director, no role | any |
| `review_repair` | Check a repair after a review | anyone on this machine. | orchestrator, director, no role, other role | machine with review admission |
| `review_report_read` | Read the daily review report | anyone on this machine. This machine needs an admitted review store connection. | orchestrator, director, no role, other role | any |
| `review_risk_read` | Read how much review a commit needs | anyone on this machine. This machine needs an admitted review store connection. | orchestrator, director, no role, other role | any |
| `review_risk_wrong` | Store that a risk decision was wrong | anyone on this machine. This machine needs an admitted review store connection. | orchestrator, director, no role, other role | any |
| `review_run_read` | Read stored pull request review runs | anyone on this machine. This machine needs an admitted review store connection. | orchestrator, director, no role, other role | any |
| `role_move_read` | Read a move | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `startup_asks_read` | Read the open start-up, stopped-host and gateway asks | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `tracked_work_add_project` | Add a project or initiative to the Tracked work board | director. Only the named director can use this tool. The Linear workspace must be connected. | orchestrator, director, no role, other role | any |
| `tracked_work_board_setting_change` | Change which projects the board works out next steps for | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `tracked_work_board_setting_read` | Read which projects the board works out next steps for | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any |
| `tracked_work_may_start` | Read whether a lane may start on a ticket | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `tracked_work_pull_request_read` | Read pull request readiness | anyone on this machine. The repository must be connected to Cairn. | orchestrator, director, no role, other role | any |
| `tracked_work_ready_read` | Read the ready tickets that nobody works on | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `tracked_work_set_orchestrator` | Set a tracked project's orchestrator | director. Only the named director can use this tool. | orchestrator, director, no role, other role | any except the Mac host's shared server |
| `tracked_work_starts_read` | Read the recorded agent starts | anyone on this machine. This machine needs a current Cairn connection. | orchestrator, director, no role, other role | any |
| `tracked_work_workflow_setting` | Read or change a project's post-merge setting | director. Only the named director can use this tool. Requires a tracked project item ID. | orchestrator, director, no role, other role | any |
| `workflow_change` | Hand in a workflow change | any agent on your machines. The caller must be in a registered agent pane. A registered agent can see only its own changes on the machine that submitted them. A registered agent can withdraw only its own changes from the machine that submitted them. | orchestrator, lane, director, no role, other role | any except the Mac host's shared server |

## Used by Cairn itself

- `cairn agent report`: Agent hooks attempt to pass a status report to the local relay.
- `cairn backup controller`: Runs the internal deadline supervisor for one backup run; backup run starts it.
- `cairn backup worker`: Copies and pushes one backup; Cairn runs it, not you.
- `cairn role-move run`: Runs one scheduled step of an open host or gateway move; Cairn runs it, not you.
- `cairn codex-gateway-check`: Checks that the local Codex gateway answers, for Codex to use as its sign-in command.
- `aidb_suggest_topics_for_content`: Suggest topics for staged content. Cairn's corpus reader on the host.
