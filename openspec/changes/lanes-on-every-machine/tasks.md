Every open ticket of the Linear project P-CAI-121 has one row below. A section is named for what is there when its work is finished; inside it the done rows come first. A task waits on another only through a `depends on` edge, and every edge is a real dependency. A row that waits for something outside this plan says what it waits for. `keel-log.md` has the row numbers from before Dec 27, 2026.

## 1. One command starts every lane, under the right orchestrator

- [x] 1.1 CAI-6232 agent-config: lane-start.mts's check, merge-check and roster-unlock commands run from their own entry point
  - Done (agent-config #618 merged, 257c1bb).
- [x] 1.2 CAI-6233 cairn lane start --ticket approves through agent-config's ticket check entry point (depends on: 1.1)
  - Done (cairn #3211 merged, 0f9987f49).
- [x] 1.3 CAI-6234 cairn lane start --pane starts a briefed lane in an existing Herdr pane
  - Dropped: no code. Dropped by decision; lanes start in a workspace of their own.
- [x] 1.4 CAI-6528 agent-config: lane-ticket-check.mts refuses a lane whose kind, model or effort is not the ladder's for its ticket
  - Done (agent-config #645 merged, 960e075db).
- [x] 1.5 CAI-6530 agent-config: lane-ticket-check.mts answers a start without a ticket
  - Done (agent-config #646 merged, 32aa47aaf).
- [x] 1.6 CAI-5556 cairn lane start asks the installed checker about every new start and passes its name and pins (depends on: 1.4, 1.5)
  - Done (cairn #237 merged, 0c2a7ccb2).
- [x] 1.7 CAI-6235 agent-config: every skill, director dispatch and plane-agent-check start lanes with cairn lane start (depends on: 1.2, 1.3, 1.6)
  - Done (agent-config #644 merged, 8b4599d48).
- [x] 1.8 CAI-6318 Starts, restarts and resumes send the agent's role and parent on agent.start as known, none or unknown
  - Standard. Part A of 1.9, split off cairn #3207 at 856 lines; 1.9 keeps the connector pane stamping and waits for it. Linear: CAI-6318 blocks CAI-6301.
- [x] 1.9 CAI-6301 The connector sets CAIRN_AGENT_KIND and CLAUDE_CODE_AUTO_COMPACT_WINDOW at agent.start (depends on: 1.8)
  - Standard. Done (cairn #9 merged, 6e1aa2c2e). lane-start.mts sets the kind today, so 1.10 deletes it only after the connector sets it. The connector does not set CAIRN_PARENT_AGENT_ID: the roster owns the parent, and the two agent-config hooks that read the variable work without it.
- [x] 1.10 CAI-6236 agent-config: delete lane-start.mts and its tests (depends on: 1.7, 1.9)
  - Done (agent-config #667 merged, fbeb5b5d2).
- [x] 1.11 CAI-6237 Source cut: Cairn drops what it kept only for agent-config's lane-start.mts (depends on: 1.10)
  - Standard. Done in the pull request that ticked this row.
- [x] 1.12 CAI-6302 agent-config: lane-start.mts sets the same compaction window as the connector until it is deleted
  - Done (agent-config #617 merged, 812471c).
- [x] 1.13 CAI-6304 A web or CLI resume of a designated director starts it with CAIRN_AGENT_KIND=director (depends on: 1.9)
  - Canceled: no code. A director's name ends in "-director", and since #191 (88699da03) that is right on every resume path.
- [x] 1.14 CAI-6560 agent-config: the lane start check lets listed teams of an unreadable Linear workspace through on one machine, and never says that their tickets do not exist (depends on: 1.5)
  - Standard. Done (agent-config #654 merged, f4cb52e1c).
- [x] 1.15 CAI-6561 cairn lane start shows the note that the lane checker writes beside its approval (depends on: 1.6)
  - Standard. Done in the pull request that added this row. agent-config writes the note from #654; an older Cairn discards it.
- [x] 1.16 CAI-6573 agent-config: an unread start's row begins a line of its own, whatever the record ends with (depends on: 1.14)
  - Done (agent-config #661 merged, 0afb3fa3).
- [x] 1.17 CAI-5874 A lane started with --parent cairn-director-gem groups under the director, instead of being refused and showing under "no orchestrator"
  - Done (cairn #2925 merged, 4661913b6).
  - Judgment. Linear lists only related links; no edge.
- [x] 1.18 CAI-5920 A managed cairn lane start refuses with a retry line while a searched machine's feed is down, instead of grouping under another machine's namesake orchestrator
  - Done (cairn #3110 merged, 22a22ebb5).
  - Standard. Follows 1.17 (CAI-5874) in managed-lane-start.ts; related to 2.4 (CAI-5913), no edge.
- [x] 1.19 CAI-6142 A managed lane start or set-parent that searches a machine the plane does not hold names it as unknown, instead of saying feed unavailable; retry
  - Done (cairn #3133 merged, 70794b87e).
- [x] 1.20 CAI-6143 A web spawn or an unticketed lane start refuses while a searched machine's feed is down, instead of grouping under a namesake on another machine
  - Standard. Related to 1.18 (CAI-5920), no edge.
  - Done (cairn #3210 merged, 629d5c7).
- [x] 1.21 CAI-6305 The sidecar's named-parent search treats a machine whose feed reopened but whose roster has not arrived as not ready (depends on: 1.20)
  - Done (cairn #3219 merged, 5c6c420e5). Found in the CAI-6143 R1 panel (cairn #3210). The CLI half moved to 1.22. Linear: CAI-6143 blocks CAI-6305.
- [x] 1.22 CAI-6310 A managed cairn lane start's named-parent search refuses at a machine whose feed reopened but whose roster has not arrived (depends on: 1.21)
  - Standard. Done (cairn #180 merged, 8a5533281). Split from CAI-6305: the CLI cannot see roster completeness in the plane's current replies, so this needs a reply field that tells an incomplete roster from a completed empty one.
- [x] 1.23 CAI-6529 `cairn lane start` without a ticket says "started, not grouped" when the parent link was not stored (depends on: 6.3)
- [x] 1.24 CAI-5035 A registered orchestrator without "orch" in its name can be a lane's parent
  - Closed without a change of its own: since CAI-5912 a parent is chosen by its stored role.

## 2. A new agent opens without a question and takes its brief

- [x] 2.1 CAI-5717 A Claude lane started in a new folder on M1, WSL or member-b takes its brief instead of stopping on folder trust
  - Cells: M1 claude, WSL claude, member-b claude.
- [x] 2.2 CAI-5663 A Claude lane on WSL gets its brief instead of startup-unrecognized
  - Cell: WSL claude, together with 2.1.
- [x] 2.3 CAI-5789 The first cairn lane start after a Herdr or host restart is not refused with stale-fence, or the CLI retries the refusal, instead of leaving an empty pane
  - No prerequisite. Reuses the member upgrade's stale-fence retry; Cairn.
- [x] 2.4 CAI-5913 A guarded or managed cairn lane start right after a Herdr or host restart retries a stale-fence refusal, instead of failing with the refusal the relay drops
  - Done (cairn #3054 merged, d6b838222).
  - Standard. Follows 1.17 (CAI-5874) in the same files; Linear lists only related links, so no edge.
- [x] 2.5 CAI-5718 A Codex lane started on the M5 takes its brief instead of stopping on hooks review
  - Cell: M5 codex. Needs the member upgrade that 7.1's deploy carries (CAI-5654's fix reaching the M5). Closes as a duplicate if the cause is CAI-5195, 2.9 or 2.10.
- [x] 2.6 CAI-5121 A Codex or Claude session whose herdr session report is rejected fails visibly at start
  - Dropped: no code. The start that caused it, a raw `herdr agent start`, is refused. Reopen it if a lane shows as idle while it works.
- [x] 2.7 CAI-5194 Managed Codex launches on Windows and the fallback start get the hook-trust check using the Herdr agent.start probe from CAI-6201
  - Done (cairn #3169 merged, 3da655e4c).
- [x] 2.8 CAI-6242 On native Windows, a Codex lane on a native codex.exe with a plugin hook needing review gets the hook-trust flag and plugin switch-off, instead of the quote guard keeping the prompt (depends on: 2.7)
  - Standard. Done (cairn #172 merged, 5bbb0d2ba). Blocked by 2.7 (CAI-5194) in Linear. Related to CAI-5195 (Web V1 fast follows), no edge.
- [x] 2.9 CAI-5496 The hourly sync keeps Codex trust for installer-owned hooks
  - Dropped: no code. The hourly sync installs nothing for Codex. The gap that is left, merged hook changes that do not reach Codex, is CAI-5842.
- [x] 2.10 CAI-4713 The agent-config installer leaves the Codex hooks it installs already trusted
- [x] 2.11 CAI-5193 A Codex lane in a new worktree or subfolder opens without the directory trust prompt (depends on: 3.23)
  - Canceled: no code needed; the evidence is on CAI-5193.
- [x] 2.12 CAI-5197 Claude folder trust is seeded into the config folder the lane launches with (depends on: 3.23)
  - Done (cairn #3150 merged, 5dd8417f7).
- [x] 2.13 CAI-5196 A managed Claude lane in bypass mode opens without the bypass warning (depends on: 3.23)
  - Done (cairn #3160 merged, 3d27ec255).
- [x] 2.14 CAI-6680 The card of an agent that is slow to start keeps its live terminal, instead of "No terminal for this agent"
- [x] 2.15 CAI-5199 An agent stuck at a start-up screen becomes an operator ask that opens its live terminal (depends on: 7.14, 2.14)
  - Its approach gate is done: the ask follows the feed's "stuck in starting" rule and has no buttons that press keys.
- [x] 2.16 CAI-5200 Starting an agent in a pane opened a moment earlier retries on agent_pane_busy
- [x] 2.17 CAI-5622 A live lane start whose pane gets a new terminal is credited again
- [x] 2.18 CAI-6094 A Codex lane start on the M5 delivers its brief, instead of every start refusing with "Agent CLI resolved to a script" because the only codex on the connector PATH is the npm codex.js
  - Done (cairn #3142 merged, ae0598af8).
- [x] 2.19 CAI-6128 After the host publishes an agent profile, a direct start of Codex on a Windows or Linux member works instead of being refused with profile-unsupported
  - Done (cairn #3143 merged, b0f7184fd).
- [x] 2.20 CAI-6146 SPIKE (no PR): why cairn lane start on the Windows host prints "brief not delivered" for a brief that was submitted
  - Related to 2.18 (CAI-6094), no edge. Done: the investigation led to CAI-6306 (cairn #24 merged, 77e92d745).
- [x] 2.21 CAI-6259 On native Windows, every agent start fails with internal because readSocketIdentity lstats Herdr's named pipe and gets EBUSY
  - Standard. Done (cairn #3184 merged, 591009228). Linear lists only related links; no edge.
- [x] 2.22 CAI-6306 cairn lane start says whether a typed brief sat in the composer or was submitted without a seen start
  - Standard. Done (cairn #24 merged, 77e92d745). Fix from the CAI-6146 spike.
- [x] 2.23 CAI-6309 The input layer reads a Codex composer without a "Context N% used" footer (depends on: 2.22)
  - Standard. Done (cairn #174 merged, ab4de6618). Found in the CAI-6306 R1 panel; same file as 2.22, so it waits for it.
- [x] 2.24 CAI-6332 The check that a typed brief was submitted waits long enough for a long brief, and ends as soon as the lane has started (depends on: 2.22)
  - Standard. Follow-up from the CAI-6306 round 4 panel; same confirm loop as 2.22. Linear: CAI-6306 blocks CAI-6332. #185 is paused for a rewrite.
- [x] 2.25 CAI-5310 A lane start with no reply settles as failed after its deadline, and one written rule decides when its slot is released
  - Holds CAI-5095, CAI-4773, CAI-4579 and CAI-4301. The rule has to cover an agent that exited while its shell pane stays open.
- [x] 2.26 CAI-3874 `cairn lane start` names an expired Codex sign-in instead of timing out
- [x] 2.27 CAI-5675 A GitHub lane start logs how long its shell setup took
  - Waits for its trigger: the next start that runs into the 10-second limit.
- [x] 2.28 CAI-6684 A start-up ask says whether the brief arrived, the parent hears when the lane is ready without it, and a start that still moves gets more time (depends on: 1.23, 2.15)
  - Covered by the approach gate of 2.15.
- [x] 2.29 CAI-6681 The director lists open start-up asks through an MCP tool (depends on: 2.15, 2.28)
- [x] 2.30 CAI-6683 The operator stops a stuck lane from its start-up ask, and an open one refreshes without a review step (depends on: 2.15)
- [x] 2.31 CAI-6781 A lane start works when agent-config's launch shim is first on the pane's PATH, and a refused script is named with its path
- [x] 2.32 CAI-6836 A lane start on a Mac waits up to 10 seconds for its GitHub shell setup, instead of refusing after 2
- [x] 2.33 CAI-6894 A Codex start whose first text was taken is not reported as failed when Cairn has no picture of the screen from before
  - Seen once in 12 starts of the setup check on Dec 24, on the build that has 2.24.
- [x] 2.34 CAI-6911 A message to one agent never refuses the start or restart of another agent on the same machine
  - The fifth case of the "stale-fence" refusal, so it is fixed at its cause. Approach check first.
- [x] 2.35 CAI-7035 A lane start waits until the pane's shell is back at its prompt after Cairn's setup line
  - On the host Mac a slow prompt hook makes Herdr refuse the start as busy, and each new try types the line again.
- [x] 2.36 CAI-7049 A lane start on a busy Mac waits until the shell has run Cairn's launch line, instead of giving up at the first look (depends on: 2.35)
- [ ] 2.37 CAI-8325 A start from the web page survives a busy host: a profile read that runs out of time is not reported as "profile-unverified"

## 3. Every machine has what agents need, and is proven with them

- [x] 3.1 CAI-5756 OPS (no PR): run deploy 20 (cairn 2330fd49) on the Windows host and upgrade the members to its build
  - The operator runs deploy 20 on Dec 10, 2026; 4.12 (CAI-5720) waits on it.
  - Canceled in Linear.
- [x] 3.2 CAI-5773 The Windows install sets the user's HERDR_SOCKET_PATH to the socket path Herdr's task already uses, so a Herdr CLI call outside a pane finds the server
  - Found tonight: the Windows launcher carries the installer's config folder, so callers without it see no Herdr; judgment, approach gate first. Done (cairn #2828 merged): the socket, session.json and config.toml do not move; only `herdr agent list`-style calls are claimed, and new windows and scheduled tasks wait on a replica or operator check.
- [x] 3.3 CAI-5775 A Herdr config command on Windows edits the file the running server reads, or refuses and names it
  - No prerequisite; the fix belongs in Cairn, since no upstream Herdr issue matches.
- [x] 3.4 CAI-5788 cairn-tooling resolves @cairn/contract from the installed Cairn release, or refuses loudly, never from a developer checkout
  - No prerequisite; agent-config.
- [x] 3.5 CAI-5803 Lanes and orchestrators can read tracked work over the uplink: the tracked-work read types join the lane list, and mayRead accepts a current lane credential, with no write access
  - Owned by tracker-orch. Judgment: it changes host authorization, so the approach gate carries the security review. Done.
- [x] 3.6 CAI-5817 A spawn is admitted only when the model balancer answers with an HTTP status, not on a bare TCP connect to the gateway port
  - Child of CAI-5815 (a parent link, not an edge). Merged (#2870). Linear carries no class label; the ticket body says standard, so the complexity is left empty here.
- [x] 3.7 CAI-5818 The gateway's key admin and setup use one configured, authenticated Docker endpoint, with no fallback through WSL
  - Judgment (credentials and Docker admin access). The Linear title names the WSL launcher program; it is written out here because the config guard reads that file name as a hostname. Child of CAI-5815 (a parent link, not an edge). Merged (#2869).
- [x] 3.8 CAI-5816 OPS (no PR): WSL's keep-alive comes back by itself after any WSL restart
  - The fix is an OPS step: install Cairn's own WSL holder task on the gateway host, with no code. Related to CAI-5815 but not blocked by it, so no edge.
- [x] 3.9 CAI-5830 agent-config: the Codex rules upgrade accepts AGENTS.md linked to the Cairn profile's current copy, and still refuses every other foreign link
  - Standard. In agent-config. Child of CAI-5621, which it blocks. Its other Linear links are related only; no edge from them.
- [x] 3.10 CAI-5832 A zero-file agent profile refuses before any workspace write, and the host import's digests are re-pinned at a named agent-config commit
  - Judgment. Done (cairn #2892 merged). Child of CAI-5829 (a parent link, not an edge). Related to 3.11 (CAI-5833), 3.12 (CAI-5834) and 3.26 (CAI-5835), no edge.
- [x] 3.11 CAI-5833 The host sidecar's real isolation check reports "not isolated", and publish, rollback and restore reach operator confirmation under the accepted lane gap with a one-line notice
  - Judgment. Done. Child of CAI-5829 (a parent link, not an edge). Related to CAI-5621, 3.10 (CAI-5832) and 3.26 (CAI-5835), no edge.
- [x] 3.12 CAI-5834 A member's agent profile store is created and synced from the host starting from an absent store, with no torn window and with rollback carried
  - Judgment. Done (cairn #2897 merged, 3e8a2136d). Child of CAI-5829 (a parent link, not an edge). Related to 3.10 (CAI-5832) and 3.26 (CAI-5835), no edge.
- [x] 3.13 CAI-5845 A member upgrade accepts a connector plist whose PATH puts the Claude shim first, instead of refusing it as "service-modified"
  - Done (cairn #2902 merged, 06c095e76).
  - Standard. Related to CAI-5435 (Done; no row here), which already keeps the winning claude across an upgrade but not in the install record. Linear lists no blockers, so no edge.
- [x] 3.14 CAI-5852 A guided member upgrade's gateway port check owns the connector the same way the service check does, so a shim-first plist does not refuse as gateway-client-port-in-use (depends on: 3.13)
  - Done (cairn #2908 merged, f27f01887).
  - Standard. Blocked by 3.13 (CAI-5845). Related to CAI-5435 (no row here), no edge.
- [x] 3.15 CAI-5853 The M5 go script backs up the host's tracked work store before the cutover and restores it on rollback, so a release that migrates the store can be undone
  - Done (cairn #2962 merged, 91f4bb931).
  - Standard. Blocked by CAI-5656, which has no row here, so no edge. Related to CAI-5651 (no row here), no edge.
- [x] 3.16 CAI-5897 The Herdr restart check reads the config home from a Windows launcher with CRLF line endings, instead of refusing with "Cannot verify the running Herdr session"
  - Canceled: not a defect; the evidence is on CAI-5897.
- [x] 3.17 CAI-5609 A gateway-routed Codex lane holds no gateway key
  - Done (cairn #2757 merged).
- [x] 3.18 CAI-5418 On WSL, Cairn's Herdr service runs from the installed release
  - Done (cairn #2674 merged); its live check on WSL runs after the next deploy.
- [x] 3.19 CAI-5585 Every fleet machine runs the Codex version the installed release declares
  - Done (cairn #2811 merged, f2902eeb). The declared version is a minimum (CAI-6044), and Cairn does not install Codex.
- [x] 3.20 CAI-5734 gemini-prose has no key on WSL lanes
  - A WSL lane's outbound prose goes unchecked. Overlaps CAI-5269 (agent-config, gateway route for gemini-prose); close as covered if that lands first.
  - Canceled in Linear.
- [x] 3.21 CAI-5748 Native Windows Codex starts use pane-cli-probe.ts for the one-line version refusal (depends on: 3.19)
  - Follow-up to 3.19. The native Windows Codex launch check uses the shared connector module pane-cli-probe.ts (CAI-6201).
  - Done (cairn #3148 merged, 1f2027d7d).
- [x] 3.22 CAI-5749 Claude starts use pane-cli-probe.ts for the one-line version refusal (depends on: 3.19)
  - Dropped: no code. A minimum version does not catch a Claude Code that updated itself to a bad version.
- [x] 3.23 CAI-5722 OPS (no PR): re-run the lane matrix after the cell tasks and record every cell (depends on: 7.1, 7.2, 2.1, 2.2, 2.5, 4.12, 3.18, 3.19, 10.3)
  - Canceled: CAI-6030 runs the same matrix on every machine and for every agent kind before v1.0.0.
  - New failing cells get tickets in P-CAI-121 and join the plan by their real links, not a fixed wave.
  - Only the tasks kept for it (8.2, 2.11, 2.12, 2.13, 3.24, 10.4) wait on this re-run, because it decides which of them should exist: afterwards, confirmed ones lose this link and the rest are canceled.
- [x] 3.24 CAI-5586 Every machine that dispatches lanes has the model registry and ladder state (depends on: 3.23)
  - Done (cairn #3145 merged, daf97bb97; its agent-config half, CAI-6193, is agent-config #597, f6430b3f1).
- [x] 3.25 CAI-6006 OPS (no PR): read-only CLI and member inventory on m1, m5, member-b and mac, and removal of review-2982's leftover M1 worktrees
  - Canceled in Linear.
- [x] 3.26 CAI-5835 agent-config: the Codex rules --check and uninstall accept AGENTS.md linked to the Cairn profile, so the Codex source install's macOS preflight passes on a machine with a profile
  - Standard. Done. In agent-config. Child of CAI-5621 (a parent link, not an edge). Related to 3.9 (CAI-5830), CAI-5831, 3.10 (CAI-5832), 3.11 (CAI-5833), 3.12 (CAI-5834) and CAI-5829, no edge.
- [x] 3.27 CAI-6520 On Windows, a Codex lane whose request is refused by Cairn's local listener gets the refusal, instead of a dropped connection while it is still uploading
  - Standard. Done (cairn #228 merged, e27102149). Found while CAI-6511 was measured; it builds on that fix.
- [x] 3.28 CAI-5407 The connector reads each harness CLI from the same path a lane's pane runs, and reports any other copies it finds
  - Done. All four parts are merged: CAI-6201 and 3.29 to 3.31.
  - Judgment. Linear lists no blockers.
  - 3.29 to 3.31 are its PRs 2 to 4. Its PR 1, CAI-6201 (the shared pane CLI probe, merged as #3161), has no row here and blocks 3.29 and 3.30. This ticket also blocks CAI-5408 and CAI-5409, which sit outside this project.
- [x] 3.29 CAI-6216 On macOS and Linux, the harness report reads each CLI from the pane's PATH and lists the service's other copies as alternates (CAI-5407 PR 2)
  - Done (cairn #3167 merged, ce8a235ce).
- [x] 3.30 CAI-6217 On native Windows, the hourly harness report reads each CLI from a pane and lists the service's other copies (CAI-5407 PR 3) (depends on: 3.29)
  - Done (cairn #17 merged, 2b7d5b859).
- [x] 3.31 CAI-6218 Cairn Web shows where each member's CLI reading came from and lists the other copies found (CAI-5407 PR 4) (depends on: 3.29)
  - Done (cairn #16 merged, 38ed9b5ab).
- [x] 3.32 CAI-6251 Antigravity (agy) is a first-class CLI in the harness report: its version, path, source and other copies reach the Fleet versions panel (depends on: 3.30, 3.31)
  - Standard. Done (cairn #181 merged, b72c3bbcb). Blocked by 3.30 (CAI-6217) and 3.31 (CAI-6218) in Linear.
- [x] 3.33 CAI-6848 An agent's knowledge-base server on the host loads the search index at the first search, instead of at every start
  - Measured on the host: 95 MB for an idle server that has not searched, 1,238 MB for one that has. One runs for each agent.
- [x] 3.34 CAI-6903 The connector's gateway probe test ends on a Mac instead of spinning at exit
  - It has to answer whether a running connector can do the same.

## 4. Gemini agents work like Claude and Codex

- [x] 4.1 CAI-5837 The composer's slash-command picker for a Gemini (agy) lane lists agy's built-in commands and the machine's user and workspace skills
  - Standard. Done (cairn #2788 merged, 760432f34), opened Dec 9 before the ticket existed. Related to 7.7 (CAI-5782) and 6.1 (CAI-5825), no edge.
- [x] 4.2 CAI-5838 The top bar and fleet rail show a Gemini (agy) lane's model and effort, read from its transcript, launch flags and settings
  - Standard. Merged (#2789), opened Dec 9 before the ticket existed; its review round reconciles with 6.1 (CAI-5825, Done), but Linear holds only a related link, no edge.
- [x] 4.3 CAI-5850 Cairn's install turns off agy's feedback survey on every machine, so a Herdr prompt is never dropped onto the survey
  - Standard. Done (cairn #2935 merged, c83399ce2). Linear lists only related links (4.1, 4.2); no edge.
- [x] 4.4 CAI-5851 A Gemini (agy) lane launch passes effort the way agy accepts it for its model, instead of --effort that agy rejects for Neon
  - Standard. Done (cairn #2930 merged, a144d056d). Linear lists only related links (4.2, 6.1); no edge.
- [x] 4.5 CAI-5919 A Gemini lane started with an effort and no model passes the effort the way agy's default model accepts it, instead of --effort that a Neon default refuses
  - Canceled: the refusal does not reproduce on the current agy; the evidence is on CAI-5919.
- [x] 4.6 CAI-6628 agent-config: a Gemini recon role lets an agent start a Gemini lane, with a recon ticket or without one
  - Done.
- [x] 4.7 CAI-6983 Every Gemini lane on the gateway leaves a full record on its machine, so reopening or restarting it never moves its conversation to another account
- [x] 4.8 CAI-6984 A Gemini start through the gateway that can't be made says why, and is never sent twice after a lost answer
- [x] 4.9 CAI-6976 A new Gemini lane goes through the Cairn host's gateway, so no machine needs its own Google sign-in (depends on: 4.7, 4.8, 5.13)
  - The switch: the saved mode in Providers, one value for the fleet, decides new starts. Its approach gate is done and covers 4.7 and 4.8.
- [x] 4.10 CAI-7000 A Gemini lane in a new folder starts working at once, instead of waiting at agy's question whether to trust the folder
- [x] 4.11 CAI-7001 Every place that starts a Gemini lane shows its route: the command, the web form, the MCP tool and the permission switch (depends on: 4.9)
  - Split from 4.9, which makes the saved Providers mode decide the route.
- [x] 4.12 CAI-5720 cairn lane start --kind gemini starts a lane on M5, M1, WSL and member-b (depends on: 7.1, 3.1, 4.6, 4.9, 4.10, 4.11)
  - Proved on Dec 26, 2026 on the M1, M5 and UM870 through the gateway (CAI-5720); jetragon passed on Dec 22. WSL is no longer a separate machine. The start check knows Gemini lanes (4.6).
  - Cells: all four gemini cells. A member upgrade plus an agy check per machine; the upgrade target ships with 7.1's deploy.
- [x] 4.13 CAI-6643 A Gemini start on a machine without a sign-in says "gemini is not signed in" and closes its pane (depends on: 11.20)
  - Standard. Today it says "internal" and leaves the pane open. Seen on the M5; the M1 and UM870 have no sign-in either.
- [x] 4.14 CAI-6243 An agy lane with a background task strip reads as working during a turn, instead of Input state unknown
  - Done (cairn #3176 merged, 64aacee1d).
- [x] 4.15 CAI-6776 The connector test for readiness while Gemini's ingress starts no longer runs into its time limit in CI
- [x] 4.16 CAI-7028 Cairn knows which conversation a Gemini agent is in, also after /clear or /resume inside agy (depends on: 4.7)
  - The first half of 6.27, split for its size. The approach gate of 6.27 covers it.
- [ ] 4.17 CAI-7058 On Windows, Cairn also knows which conversation a Gemini agent is in after /clear or /resume inside agy (depends on: 4.16)
- [x] 4.18 CAI-7811 A Gemini model that the installed agy doesn't know is refused, instead of another model running under its name
- [x] 4.19 CAI-7857 A Gemini start fails and says so when agy falls back to another model than the one asked for

## 5. A permission switch always brings the agent back

- [x] 5.1 CAI-6004 The Fleet menu's Switch to bypass permissions works for Gemini (agy) lanes, instead of being grayed out
  - Done (cairn #3146 merged, 04ebca29a).
- [x] 5.2 CAI-6214 A restart that aborts after /exit is acknowledged and before Enter settles its journal row
  - Done (cairn #3171 merged, 9e2789a4f).
- [x] 5.3 CAI-6215 The Fleet restart menu picks its switch direction from the live permission mode
  - Done (cairn #3170 merged, 1e338246d).
- [x] 5.4 CAI-6238 The connector reports a Gemini (agy) lane's live permission mode
  - Done (cairn #3172 merged, edd59aabb).
- [x] 5.5 CAI-6757 On Windows, "Switch to bypass permissions" works for an orchestrator that Cairn did not start itself, instead of "Can't restart this agent"
- [x] 5.6 CAI-6785 A permission switch that does not finish no longer blocks the starts and switches of its machine: it holds only its own agent, and only while it runs
  - 5.5 made the switch work for the host's own agents, so an update of the host waits for this row.
- [x] 5.7 CAI-6761 After a permission switch, the agent's row and menu show the new mode at once, not only after its next turn (depends on: 5.6)
  - Starts after 5.6, which changes the same restart.
- [x] 5.8 CAI-6773 A permission switch refuses, or names, before it stops the agent, what its relaunch would refuse or leave out: the home folder and the person's own settings file (depends on: 5.6)
  - It waited for the next change to the relaunch, and 5.6 was that change.
- [x] 5.9 CAI-6930 A permission switch tries again when its restart is refused by the machine's fence (depends on: 6.16, 2.34)
- [x] 5.10 CAI-6931 A permission switch reads the saved model and effort before it closes the old session
- [x] 5.11 CAI-6932 A permission switch that could not start the agent again posts an operator ask with the command that resumes it
- [x] 5.12 CAI-6990 A permission switch works for an agent that has moved into a worktree, and such an agent comes back after a Herdr restart
- [x] 5.13 CAI-7018 A Gemini permission switch asks the conversation which route it is on, not the machine
  - Split from 4.9, whose patch was too large to review.
- [x] 5.14 CAI-7066 A permission switch is saved on the agent's own machine before anything is closed (depends on: 5.12) (merged: #974)
- [x] 5.15 CAI-7063 A permission switch ends exactly the checked Claude process, on Mac, Linux and Windows, and never types /exit (depends on: 5.14) (merged: #1049)
- [x] 5.16 CAI-7069 The agent's own machine starts an agent again from its saved permission switch, once and in the same pane, whatever ended it (depends on: 5.14) (merged: #1052)
- [x] 5.17 CAI-7067 The row shows an open permission switch, with Start and Cancel when the agent does not come back (depends on: 5.14, 5.16) (merged: #1074)
- [x] 5.18 CAI-7156 On Windows a saved permission switch ends Claude cleanly and starts it again by itself in a PowerShell pane, once the shell stands at its prompt (depends on: 5.16) (merged: #1087)
- [x] 5.19 CAI-7279 A saved permission switch keeps its own login, its own mark and its true end before the page saves one (depends on: 5.16, 5.18)
- [x] 5.20 CAI-7364 A Claude agent switched or restarted into bypass shows its Bypass mark in the list before its next turn
- [x] 5.21 CAI-7280 The host saves a permission switch, wraps the agent up and asks for the end, and an open switch holds the pane and the conversation; nothing calls it yet (depends on: 5.15, 5.14, 5.16, 5.18)
- [x] 5.22 CAI-7410 The host keeps the lane and name of an agent that is away for its permission switch, and closes the lane if the switch ends without it (depends on: 5.21)
- [x] 5.23 CAI-7062 A permission switch always brings a Claude agent back in its pane, on Mac and Windows, also with scheduled tasks, a running shell or a changed worktree (depends on: 5.15, 5.17, 5.16, 5.18, 5.19, 5.20, 5.21, 5.22)
- [x] 5.25 CAI-7638 On Windows, Start brings a Claude agent back in a pane whose Claude was ended from outside (depends on: 5.23)
- [ ] 5.26 CAI-8192 When one agent takes over from another, its lanes, open asks and inbox follow to the new agent
- [ ] 5.27 CAI-8193 An agent that takes over can read the saved conversation of the agent before it, also after that one has ended (depends on: 5.26)
- [ ] 5.28 CAI-8219 The host starts a waiting agent of another kind in an agent's folder, and a failed start changes nothing
- [ ] 5.29 CAI-8221 The host ends one exact agent for a harness switch, also in the middle of a turn, and proves that it is gone
- [ ] 5.30 CAI-8194 The host switches an agent to another harness: it starts the new agent, hands over control and ends the old one, and an interruption leaves exactly one in control (depends on: 5.26, 5.27, 5.28, 5.29)
- [ ] 5.31 CAI-8195 Right-click an agent and choose "Switch harness": the menu, its progress on the row, and the same action as a tool for the director (depends on: 5.30)
- [x] 5.32 CAI-7391 A Codex conversation resumed into bypass shows its "Bypass" mark at once, not only after its next turn
- [x] 5.33 CAI-8265 The connector can keep one exact agent out of every automatic restart
- [x] 5.34 CAI-8266 The connector can end one exact agent, also in the middle of a turn, and prove that it is gone (depends on: 5.33)
- [x] 5.35 CAI-8269 The connector can start a waiting agent of another kind in the same folder, and the host can store and recover such a start
- [x] 5.36 CAI-8284 Lanes show the new agent as their parent after one agent took over from another
- [x] 5.37 CAI-8285 Waiting messages and the inbox follow to the new agent after one agent took over from another (depends on: 5.36)
- [x] 5.38 CAI-8290 A waiting start that wasn't confirmed keeps its place until it is really known to be gone (depends on: 5.28)
- [x] 5.39 CAI-8305 A grayed-out permission switch in the agent list says the real reason: this kind can't be switched yet, no live data, no conversation yet, or not allowed on this machine
- [ ] 5.40 CAI-8306 A running Codex agent can be switched to bypass permissions and back from its Permissions menu, in the same conversation (depends on: 5.32)
- [ ] 5.41 CAI-8314 On the host's own machine too, a Codex agent resumed into bypass shows its "Bypass" mark at once (depends on: 5.32)
- [ ] 5.42 CAI-8315 On a touch screen, a grayed-out entry in the agent list's menu shows why it is off (depends on: 5.39)
- [ ] 5.43 CAI-8336 When an agent's provider runs out of usage, Cairn switches the agent to another harness by itself, within limits the operator sets (depends on: 5.31)

## 6. Agents come back after a restart or a resume as they were

- [x] 6.1 CAI-5825 A member upgrade keeps a Gemini lane's saved flags instead of refusing the Herdr restart
  - Standard. Planned upgrades only; reboots and crashes are 6.2 (CAI-5692) and 6.20 (CAI-5273). Linear lists only related links; no edge.
- [x] 6.2 CAI-5692 A restored gemini lane comes back with its permission bypass after a restart
  - Done (cairn #3008 merged, 212411bb3).
- [x] 6.3 CAI-5289 A Codex lane resumed with `cairn lane start --resume` keeps its model instead of coming back on the machine's default
  - A resume without `--model` also erases the saved model. `cairn lane reopen` is not affected while the lane's saved row exists.
- [x] 6.4 CAI-5318 `cairn lane start --resume` finds a Codex session by its ID whatever `--cwd` says, or names the folder it is recorded in (depends on: 6.3, 1.23)
  - Same resume path as 6.3.
- [x] 6.5 CAI-5336 A pane restarted or resumed by session comes back at the effort and model the operator set in that session (depends on: 6.3, 6.4)
  - The launch settings are saved now. What is missing is a change made inside the session.
- [x] 6.6 CAI-6689 An agent resumed in its pane keeps its permission mode, model and effort, and starts on the login its machine uses
- [x] 6.7 CAI-6690 The connector remembers which agents were attached when Herdr or the machine stopped
- [x] 6.8 CAI-6725 Updates of the agents' saved records are worked out from the store at the moment they are written, so a waiting write never wins over a newer list (depends on: 6.7)
- [x] 6.9 CAI-6737 After a Herdr restart the connector can tell what each pane holds, and the attached mark follows its agent and says whether it was working (depends on: 6.8)
  - First of three pull requests split from 6.10. Covered by the approach gate of 6.20.
- [x] 6.10 CAI-6691 After Herdr restarts, the connector resumes each Claude agent that was attached and lists every other one with a reason (depends on: 6.6, 6.7, 6.8, 6.9)
- [x] 6.11 CAI-6878 After a Herdr restart the connector starts no agent while an upgrade runs or while it can't prove that Herdr's own restore is off, and says which agents are back
  - Split from 6.20 for size: the connector's part, still switched off.
- [x] 6.12 CAI-6692 After Herdr restarts, attached Codex agents come back through the connector too (depends on: 6.11)
  - Built switched off, before 6.20 turns the restart on, so an upgrade waits for every kind of agent by one rule.
- [x] 6.13 CAI-6838 After a Herdr restart, an agent that was resumed by hand counts as back, and only its own closed pane takes it off the list
  - Split from 6.15: the connector's part, before its command and tool.
- [x] 6.14 CAI-6858 The messages that list and dismiss agents that did not come back are in the wire contract
  - Split from 6.15 for size: the contract part, before its command.
- [x] 6.15 CAI-6738 The agents that did not come back after a Herdr restart are listed for every machine by a `cairn lane` command and a director tool, each with its reason and command (depends on: 6.10, 6.13, 6.14)
  - Third of three pull requests split from 6.10. Covered by the approach gate of 6.20.
  - The director tool is 6.25.
- [x] 6.16 CAI-6905 A resume after a Herdr restart waits for a slow shell as long as its own time allows
  - Seen on Dec 24 on the host Mac: 35 shells started at once, and neither attached agent came back. No update restarts Herdr until the test described on the ticket has passed once.
- [x] 6.17 CAI-6961 Herdr's own restore can be turned off by a checked edit that keeps the earlier value, and the CLI can read which agents are not back (depends on: 6.15)
  - Split from 6.20. No install calls the edit before 6.20.
- [x] 6.18 CAI-6981 The parts of the restart switch that change nothing yet, and the tests of the resume loop it replaces, land first (depends on: 6.17)
  - Split from 6.20, whose patch was too large to review. No release for the fleet is built between the two.
- [x] 6.19 CAI-6999 Cairn's restart switch and Herdr's own restore setting are set and put back together, by one function (depends on: 6.18)
  - Second part split from 6.20. It changes nothing for a user before 6.20.
- [x] 6.20 CAI-5273 After a machine reboot, attached agents come back through the connector with login, model, effort and mode, and Herdr starts none of them itself (depends on: 6.10, 6.12, 6.15, 6.11, 6.16, 6.17, 6.18, 6.19)
  - Its approach gate is done and covers 6.6, 6.7, 6.10, 6.12 and 6.22. Built in the order 6.6, 6.7, 6.10, 6.11, 6.12, 6.20, 6.22. It also waits for CAI-6477 in setup-uninstall-and-deploys, and replaces CAI-5387 there.
  - Holds CAI-5708 too: Herdr's own restore of agy lanes.
- [x] 6.21 CAI-4972 A resumed Codex lane takes its brief instead of `startup-unrecognized`
  - Needs one live resume first; the known screens are recognized now.
- [x] 6.22 CAI-6693 The web app shows which agents did not come back after a restart (depends on: 6.15)
- [x] 6.23 CAI-6707 A resume that ends unconfirmed or whose first write failed says the truth about the agent's saved record
- [x] 6.24 CAI-6745 A session open in two terminals has one turn record per terminal, so neither can lose or restart the other's
  - Reaches the machines together with 6.10 or before it, never after it.
- [x] 6.25 CAI-6804 The director reads and dismisses the agents that did not come back after a Herdr restart through MCP tools (depends on: 6.15)
  - Split from 6.15 for size.
- [x] 6.26 CAI-6949 A skill empties one machine before a planned restart: finished agents end, working lanes go on from a handoff on another machine
  - The quick version in agent-config. The full one, which moves the conversation too, is `move-agents-off-machine`.
- [x] 6.27 CAI-6957 After Herdr restarts, attached Gemini agents come back through the connector too (depends on: 6.12, 4.7, 4.16)
  - The Gemini half of 6.12. Agents that go through the gateway first, and the machine's own sign-in by the same rule.
- [x] 6.28 CAI-7030 The install says "is back" only for agents Cairn restarted itself, not for ones Herdr restores when its config can't be edited (depends on: 6.20)
- [x] 6.29 CAI-7031 After Herdr restarts on Windows, attached Codex agents come back too (depends on: 6.20, 6.12)
  - 6.12 left Windows out because Codex's hook trust could not be read there. New starts can read it since 2.7.
- [x] 6.30 CAI-7032 agent-config: herdr-reap keeps the pane of an agent that has not come back after a restart (depends on: 6.20)
  - Closing that pane would take the agent off the list of 6.22, with its resume command.
- [x] 6.31 CAI-7037 agent-config: the hourly sync installs herdr-reap too (depends on: 6.30)
  - The installer skips every file named herdr-*, so the fix of 6.30 reaches no machine.
- [x] 6.33 CAI-7535 After a restart on Windows, Gemini agents come back by themselves too

## 7. An orchestrator hears from its lanes and answers their questions

- [x] 7.1 CAI-5711 Send lane reports and operator answers at once, with no hold
  - Cells: M5 claude, M1 codex, WSL codex (exit 7, not confirmed). Done (cairn #2799 and agent-config #461 merged).
- [x] 7.2 CAI-5719 A Codex lane on member-b reports with cairn-report instead of exiting 2 on text given on the command line
  - Cell: member-b codex. Done (agent-config #463 merged); not one of the unfinished lanes.
- [x] 7.3 CAI-4728 lane-start's kickoff ends with the parent route, and the DONE recipe sends one report to it
  - Done. `cairn lane start` writes the parent line itself, and lane-start.mts is deleted (1.10).
- [x] 7.4 CAI-5596 An orchestrator is told when one of its lanes finished its turn with no report
  - Done (cairn #2758 merged on round 2's behaviour, operator ask c986e38c). Makes a red report cell visible without reading screens.
- [x] 7.5 CAI-5631 cairn-report sent to the wrong machine names the machine the agent is on
  - Done (agent-config #448 merged, 9fc9c876).
- [x] 7.6 CAI-5753 An orchestrator's lane-finished notice detects a lane's turn from a signal that covers every prompt source
  - The rewrite the operator chose for CAI-5596 (ask c986e38c); judgment, approach gate first.
- [x] 7.7 CAI-5782 cairn-report delivers a report to a Gemini (agy) agent, instead of refusing
  - No Linear blocker; it relates to 4.12 (CAI-5720) but does not wait on it.
- [x] 7.8 CAI-5796 cairn-report finishes inside the lane's tool timeout and names the send id on every failure
  - No prerequisite; related to 7.4 (the lane-finished notice), no edge. Judgment class (its label changed on Dec 10), approach gate first.
- [x] 7.9 CAI-5797 Rebuild the lane-finished notice state from each complete roster list
  - Done (cairn #2916 merged, 45b2bda1b).
  - Judgment, approach gate first. CAI-5417 waits on that gate so it builds on the settled notice shape.
- [x] 7.10 CAI-5805 The plane's report log names the sending and target lane
  - Done. The log line names the sending and the target lane; an automated notice has no sending lane.
  - Judgment, approach gate approved Dec 10. The Dec 10 log probe is done: every loss was the hold deploy 20 removed, so the scope narrowed to naming the lanes in the log. Plane half of 7.8's lost-report work; Linear lists only related links (CAI-5796, CAI-5797, CAI-5711), so no edge.
- [x] 7.11 CAI-5768 The lane-finished notice records a Herdr 0.9.1 focused-pane turn and counts idle as a finish if 0.9.1 ends a focused turn that way
  - Follow-up to 7.6; extends its fallback detector.
- [x] 7.12 CAI-4966 OPS (no PR): WSL lanes report with cairn-report
  - Canceled in Linear.
- [x] 7.13 CAI-5896 A cairn-report to an idle orchestrator or director is delivered, instead of exit 6 "its input state is unknown" until the pane wakes
  - Standard. Done (agent-config #528 merged, 676fb7340). Linear lists only related links (CAI-5380, 7.10 CAI-5805, CAI-6071); no edge.
- [x] 7.14 CAI-5417 A lane waiting on a permission prompt mid-run alerts its orchestrator with the screen
  - It builds on the finished-turn notice (7.4, 7.6, 7.9), which sends nothing for a waiting lane today. Pressing the key for the lane is not part of it.
- [x] 7.15 CAI-5731 Revisit the menu refusal in report delivery once lanes never stop on prompts (depends on: 2.1, 2.2, 2.5, 3.18, 2.7, 2.11, 2.12, 2.13, 2.15, 3.28)
  - CAI-5711 keeps one immediate refusal when the target's screen shows a menu (the /model picker). The operator chose that for now and asked to revisit it after the prompt problems are tackled. Decide whether it stays, changes or goes, and do it.
  - Canceled in Linear.
  - Blockers outside this keel: CAI-5417 (a lane waiting on a permission prompt alerts its orchestrator) and CAI-5195 (Codex profile hook trust); both moved to Web V1 fast follows on Dec 19. CAI-5417 is back in this project as 7.14.
- [x] 7.16 CAI-6685 A lane's parent is woken once when the lane stops without a report, and not for further turns after its report
- [x] 7.17 CAI-6962 The fleet list says "In review" with the pull request number for a lane whose pull request is being reviewed

## 8. Messages and commands reach the right agent

- [x] 8.1 CAI-5909 The slash-command picker on Windows lists Claude skills linked from outside home, instead of the connector refusing them as escaped links
  - Judgment. Done (cairn #2929 merged, 9b9df4e3c). Related to 4.1 (CAI-5837), no edge.
- [x] 8.2 CAI-5642 SPIKE (no PR): what Claude and Codex do with text typed into a pane mid-turn (depends on: 3.23)
  - CAI-5711 dropped this spike as a prerequisite. Cancel unless the re-run shows a mid-turn report lost or misread.
  - Canceled in Linear.
- [x] 8.3 CAI-6672 An idle Claude agent takes messages while Claude Code shows "until auto-compact" on its own row under the footer
  - Standard. Without it an orchestrator whose context is nearly full refuses every message and lane report.
- [x] 8.4 CAI-4924 A prompt that the daemon took is read back at least once before Cairn reports it as unconfirmed
  - One condition is left, and it may ride along with the next pull request that changes that check. No approach review.
- [x] 8.5 CAI-6924 The connector types a marked command only into an idle Claude session with an empty input box, and reads from the transcript whether it worked
- [x] 8.6 CAI-6908 An agent sends an approved slash command to another session by CLI or MCP tool, under its own name (depends on: 8.5)
  - Asked for by the operator on Dec 24. Approach check first. Its check for an idle session at an empty prompt is the one that CAI-4681 needs too.
- [x] 8.7 CAI-6923 The MCP tool for such a command, and the chat and the receiving agent see who sent it (depends on: 8.6)
- [x] 8.9 CAI-7654 The host keeps messages between agents in a file of their own, with their states and limits
- [x] 8.10 CAI-7655 The host delivers a waiting message to the right agent once, and never into a draft or a question (depends on: 8.9)
- [x] 8.11 CAI-7656 A lane under the director reports into the director's inbox, and a one-shot lane closes on its proven report
- [x] 8.12 CAI-7657 The host proves who sends, finds the target and decides who may write to whom (depends on: 8.10, 8.11)
- [x] 8.13 CAI-7658 `cairn agent send` with its five answers, in the wiki and proven on two machines (depends on: 8.12)
- [x] 8.14 CAI-7566 Agents send each other messages with an MCP tool too, by the same rules as the command (depends on: 8.13)
- [ ] 8.15 CAI-7838 Each orchestrator has two inboxes, one for its lanes and one for other orchestrators, and Cairn wakes it once for all that waits (depends on: 8.13)

## 9. An agent has its own copy of the code

- [x] 9.1 CAI-7602 A machine can make, check and take away an agent's own copy of the code; nothing uses it yet
- [x] 9.2 CAI-7603 Cairn lists the agents' own copies of the code: folder, agent, ticket, branch and why each is still there (depends on: 9.1)
- [x] 9.3 CAI-7541 An agent that starts on a ticket gets its own copy of the code (depends on: 9.1)
- [x] 9.4 CAI-7560 After the merge, Cairn removes the agent's own copy of the code, and never one that still holds work (depends on: 9.2, 9.3, 9.6)
- [x] 9.5 CAI-7561 The web's start form takes a ticket, and the agent then starts in its own copy of the code (depends on: 9.3)
- [x] 9.6 CAI-7759 Cairn says what would be lost if a lane's copy of the code went away, and whether its pull request is merged (depends on: 9.2)

## 10. A lane reaches GitHub, and a push starts no build

- [x] 10.1 CAI-5918 A lane launch on a machine with no Git identity names both git config commands, instead of refusing with launch-precondition-failed
  - Standard. Done (cairn #2936 merged, 0927c4835). Related to CAI-5520 (Done; no row here), no edge.
- [x] 10.2 CAI-5658 A lane on a Windows machine with no repository can still use the user's gh login
  - Done (cairn #2755 merged).
- [x] 10.3 CAI-5736 A Claude lane on the M1 opens its PR with the lane gh instead of answering "GitHub token unavailable"
  - Cell: M1 claude. Done.
- [x] 10.4 CAI-5105 OPS (no PR): Windows host lanes, native and WSL, fetch and push through the GitHub relay (depends on: 3.23)
  - Canceled: native Windows lanes fetch and push in daily work, and lanes no longer run under WSL.
- [x] 10.5 CAI-5884 A lane's gh can read a PR's check runs, instead of a 403 on the M1
  - Done. GitHub gives a lane's kind of token no access to check runs, so agent-config tells lanes to read workflow runs and jobs instead.
  - Standard. Related to 10.2 (CAI-5658) and 10.3 (CAI-5736), no edge.
- [x] 10.6 CAI-6012 cairn-loop-token refuses, instead of exiting 0, when a lane's git sends the push through the connector relay as the operator
  - Done (agent-config #596 merged, 13769c366).
- [x] 10.7 CAI-5253 `gh` in a lane started outside a GitHub checkout says which repository is missing, and `gh auth status` gets a useful answer
  - Holds CAI-5000.
  - Closed without a change: such a lane no longer gets the wrapper that refused, and uses the machine's own `gh`.
- [x] 10.8 CAI-7510 A refusal for a missing GitHub token gives the address of the host's Settings, in the same words from git and gh
- [x] 10.9 CAI-7625 A push to this repository starts no build on the machine: the push hook and everything that served it go
- [x] 10.10 CAI-7626 Cairn no longer counts running push checks

## 11. A lane closes when it is done and leaves nothing behind

- [x] 11.1 CAI-5922 A lane's completion report is recognised by one strict DONE-line matcher, shared by Cairn and the report recipe
  - Standard. Done (cairn #2937 merged, 7144c4eab). Part of CAI-5798 (a parent link, not an edge).
- [x] 11.2 CAI-5923 A lane's connector closes the lane only when it is idle and has taken no input since its report turn ended
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Judgment. Approach re-run on 11.8's trace and approved; split into 11.9 to 11.11 plus this ticket, which builds the guarded close action. Part 2 of 5 of CAI-5798. Blocked by 11.9 (CAI-5947), 11.10 (CAI-5948), 11.11 (CAI-5949), 11.12 (CAI-5951), 11.14 (CAI-5953), 11.16 (CAI-5958) and 11.17 (CAI-5959).
- [x] 11.3 CAI-5924 cairn lane reopen resumes a closed lane for a fix round, and lane start --keep-open keeps a lane from closing itself
  - Done (cairn #2991 merged, 9adce04c5).
  - Judgment (raised from standard after its second review round). Part of CAI-5798.
- [x] 11.4 CAI-5925 The sidecar closes a lane about 30 s after its DONE report is written to its parent, behind a switch that is off by default (depends on: 11.1, 11.3)
  - Done (cairn #3037 merged, e9c0e91e4).
  - Judgment, approach approved on CAI-5798. Part of CAI-5798. Blocked by 11.1 and 11.3 (CAI-5922, CAI-5924).
- [x] 11.5 CAI-5928 A lane's DONE report opens with the exact line Cairn's completion matcher reads, with a test that pins the recipe to that grammar
  - Standard. Done (agent-config #530 merged, f0b5d4638). Blocks CAI-5926. Related to 11.1 (CAI-5922), no edge.
- [x] 11.6 CAI-5931 cairn lane reopen and lane recent read the saved lane row through the sidecar relay, so they work from any machine (depends on: 11.3)
  - Done (cairn #3038 merged, 4549bfab3).
  - Standard. Blocked by 11.3 (CAI-5924); blocks CAI-5926. Related to 11.4 (CAI-5925) and 11.7 (CAI-5944), no edge.
- [x] 11.7 CAI-5944 cairn lane reopen restores a parent orchestrator on a third machine, because the saved lane row keeps the parent's machine as well as its name (depends on: 11.3)
  - Done (cairn #3039 merged, dc10cfc53).
  - Standard. Blocked by 11.3 (CAI-5924). Related to 11.6 (CAI-5931), no edge.
- [x] 11.8 CAI-5945 SPIKE (no PR): can Herdr's pane revision and state_change_seq prove a lane took no input since its turn ended, for Claude, Codex and Gemini
  - Standard. Done: the verdict and trace are on CAI-5945. Blocks 11.2 (CAI-5923).
- [x] 11.9 CAI-5947 SPIKE (no PR): on Herdr 0.9.5, what a focused pane's turn end reports, and whether Codex background work outlives a turn
  - Standard. Done: the findings are on CAI-5947. Blocks 11.2 (CAI-5923).
- [x] 11.10 CAI-5948 The connector records every write to a pane, so a guarded close can refuse a pane that took plane input since a turn ended
  - Judgment (write path), approach approved on 11.2. Done (#2951 merged, ae4bf8710).
  - Its code was removed by CAI-6009 under upgrade-members-not-compat.
- [x] 11.11 CAI-5949 The connector reads whether a Claude or Codex composer is provably empty, from recorded screens, so a guarded close never discards a draft
  - Judgment (raised after review round 2 of #2950), approach approved. Done (#2950 merged, 37383e271).
  - Its code was removed by CAI-6009 under upgrade-members-not-compat.
- [x] 11.12 CAI-5951 The connector proves a lane's harness image and reads its version from that image
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Judgment, approach approved. Split after the build plan: capture and evidence moved to 11.16 (CAI-5958), close recheck and reader wiring to 11.17 (CAI-5959). Blocks 11.2 (CAI-5923) and 11.16 (CAI-5958).
- [x] 11.13 CAI-5952 A recording script captures the Claude and narrow-pane close-reader screens, and the Claude tuple joins the recorded-environment table
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Standard. Runs on a test box.
- [x] 11.14 CAI-5953 herdr-client binds each close read to the exact Herdr release from the ping reply and returns one typed read result
  - Judgment, approach approved on 11.12. Done (#2955 merged, f5070ec47).
  - Its code was removed by CAI-6009 under upgrade-members-not-compat.
- [x] 11.15 CAI-5954 On Windows, the connector captures a lane's harness version from the running process, so a Windows lane can close itself
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Judgment. Blocked by 11.12 (CAI-5951). Related to 11.2 (CAI-5923), no edge.
- [x] 11.16 CAI-5958 The connector captures each marked-start lane's harness image and version after launch and keeps the evidence for its close
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Judgment, approach approved on 11.12. Blocked by 11.12 (CAI-5951); blocks 11.17 (CAI-5959) and 11.2 (CAI-5923).
- [x] 11.17 CAI-5959 The connector rechecks a lane's captured harness image around each close read and gives the close readers one verified environment
  - Canceled: guarded close removed under upgrade-members-not-compat (CAI-6009).
  - Judgment, approach approved on 11.12. Blocked by 11.16 (CAI-5958); blocks 11.2 (CAI-5923). Its done-when run uses marked recording lanes started by the orchestrator.
- [x] 11.18 CAI-6297 cairn lane stop closes a lane's pane on any machine through the plane's agent.kill and prints the kill report
  - Standard. Builds on the plane's existing agent.kill and kill report and on set-parent's roster lookup; no prerequisite. Draft PR cairn #3204.
- [x] 11.19 CAI-6308 Flake: sidecar "a disconnected DONE report stays unconfirmed and leaves the lane open" fails on the macOS CI runner
  - Done (cairn #3221 merged, 9725edc83). The test waited on nothing between the report and the turn end; it now waits for the connector to receive the report.
- [x] 11.20 CAI-6642 An agent whose page nobody has open is not held by a browser, so `cairn lane stop` closes it
  - Standard. On Dec 22 a stop was refused for minutes after the operator had left the agent's page.
- [x] 11.21 CAI-5926 A lane started as one-shot is closed by Cairn once its job is done; every other lane stays open (depends on: 11.4, 11.5, 11.6)
  - Holds CAI-5798. A start without `--ticket` or `--one-shot` saves no row on a host without `laneCapacityMode`, and the close skips a lane without one, so settle that first.
- [x] 11.22 CAI-3851 On Windows, stopping a Claude lane ends claude.exe and its PowerShell
  - The code is merged. One live stop on member-b with a look at its processes closes it.
- [x] 11.23 CAI-3171 A finished lane's scratch files, worktree and Docker objects are removed from the Windows host
  - Holds CAI-3168.
- [x] 11.24 CAI-5477 A lane's Herdr workspace closes when its agent ends, on macOS and Windows (depends on: 5.14)
  - The approach is approved: after a Herdr restart Cairn closes its own empty workspaces whose text has not changed since the restore and whose shell has no child. A pane that a saved switch needs stays.
- [x] 11.25 CAI-6996 The web form starts a one-shot lane, and the fleet list marks it (depends on: 11.21)

## 12. The hooks work: they stop a harmful command and let the rest through

- [x] 12.1 CAI-5750 A lane session's hook refuses pkill -f, pkill by name and killall, so one lane cannot kill another lane's processes
  - Filed by the director after the M1 incident on Dec 10 (a lane's pkill -f matched every package test run on the machine). No prerequisite.
- [x] 12.2 CAI-5759 The kill guard refuses only real kill commands, not an absolute kill path or command -p kill written inside a here-doc or quoted text
  - Found by the review of 12.1 (it predates that change); no prerequisite.
- [x] 12.3 CAI-5766 agent-config: both commit gates register as pinned-node <gate>.mts with onFailure: block, so a broken Node or a missing gate file blocks a commit instead of letting it through
  - Needs the TypeScript commit gate from agent-config #485, which belongs to another project; that prerequisite is a Linear blocked-by link, not an edge here.
- [x] 12.4 CAI-5774 Hooks run inside a lane resolve a lane's real GitHub repository through the lane Git wrapper, and refuse when they cannot
  - Done when the Claude round gate reads the stored origin and refuses an unresolved repository, a resolved repository with zero runs counts 0, and the ledger gate is CAI-5776. No prerequisite.
- [x] 12.5 CAI-5776 The PR ledger gate resolves a lane's repository from the relay URL, and the Codex copy names the real cause
  - No prerequisite.
- [x] 12.6 CAI-5804 A guard hook whose module is missing blocks with one named line instead of failing open, and a pull of the primary checkout cannot leave linked hooks pointing at unlinked files
  - Standard. In agent-config. Linear lists no blockers, only related links; no edge.
- [x] 12.7 CAI-5812 The silent-success commit gate acts only on a real git commit, not on a command whose heredoc text to a file names commits
  - Done (agent-config #524 merged, ec06f7518). CAI-5878 retired the commit gate.
  - Standard. In agent-config. Linear blocks it on CAI-5772, whose row is in the review keel (move-pr-review-service section 6), so no edge here; it builds on that ticket's shared command tokenizer.
- [x] 12.8 CAI-5826 agent-config: the review round gate answers a branch-scoped panel dispatch within its hook timeout on a machine with a large review run store, so it can block on failure
  - Standard. In agent-config. Linear lists only related links (CAI-5696, CAI-5804); no edge.
- [x] 12.9 CAI-5765 The identical-tokens fixture covers a here-doc with a backtick substitution, and the kill guard's shell option parser skips the operands of the rc-file, init-file and emulate options
  - Follow-up to 12.2; builds on its fixture and option parser.
- [x] 12.10 CAI-5777 Both review round gate copies resolve the repository through one shared resolver that reads the stored origin URL
  - Builds on 12.4's stored-URL read; depends on 12.4.
- [x] 12.11 CAI-5127 agent-config: name the Codex SessionStart and Stop hooks that print "Failed" in a codex exec run on the M5, and fix the cause
- [x] 12.12 CAI-6809 agent-config: a lane never waits at a Claude permission prompt; it is refused at once and told what to do instead (merged: agent-config#724)
- [x] 12.13 CAI-6817 The lane hooks see a parent that was changed with `cairn lane set-parent`
- [x] 12.14 CAI-6825 agent-config: the lane hooks ask Cairn who an agent's parent is now, instead of reading the roster only (depends on: 12.13)
  - Split from 12.13, because it changes another repository.
- [x] 12.15 CAI-6857 `cairn lane parent` starts without loading the whole CLI, so a lane hook on a Windows machine gets its answer in time (depends on: 12.13)
  - Measured: 2.5 to 2.8 s on the Windows member and 1.4 to 1.6 s on the Windows host, only to start; `cairn director`, which has the short start, takes 0.4 s.
- [ ] 12.16 CAI-8355 An agent can't stop the Herdr server it lives in: "herdr server stop" from an agent's pane is refused unless it names its own test server

## 13. Agents get the guide, brief, skills and settings for their role

- [x] 13.1 CAI-5695 Cairn starts Claude lanes with tui default on every host
- [x] 13.2 CAI-6652 Every Claude session that Cairn starts compacts at the number in the settings
  - Standard. Today Cairn sets 650,000 tokens for a lane and 520,000 for an orchestrator, and that beats the operator's settings.
- [x] 13.3 CAI-6144 agent-config: the orchestrator skill runs one mutant per build requirement before a panel, so a requirement test that cannot fail is sent back to the lane first
  - Done (agent-config #607 merged, 37b66299e).
- [x] 13.4 CAI-6145 agent-config: the orchestrator skill's preflight lists test cases that reach host services, so a brief runs only the other cases on a live host
  - Done (agent-config #608 merged, 18305eedf).
- [x] 13.5 CAI-7200 Every brief Cairn delivers names the agent's machine and the others, and says that fleet-wide work covers them all
- [x] 13.6 CAI-4747 Cairn gives an orchestrator its guide for the lifetime of its session (depends on: 8.13, 9.3, 13.13)
- [x] 13.7 CAI-7540 A short guide shows an agent how to turn what a person wants into a plan and small tickets in their Linear
- [x] 13.8 CAI-7223 A lane that builds or reviews code starts without the skills its machine's settings name
- [x] 13.9 CAI-7542 Cairn brings the guide for a director: one agent above the orchestrators, and the one a person talks to (depends on: 13.6)
- [x] 13.10 CAI-6535 The host stores each provider's line of models and efforts, and which kind of work starts where
- [x] 13.11 CAI-2273 A simple place in Settings sets each provider's line of models (depends on: 13.10)
- [x] 13.12 CAI-7853 agent-config: the start check and the pin commands read the model setting from Cairn, and the file is only the fallback (depends on: 13.10)
- [x] 13.13 CAI-7902 Cairn has a guide for an orchestrator, and an agent started as one is told to read it (depends on: 8.13, 9.3)
- [ ] 13.14 CAI-7905 OPS (no PR): A signed-in orchestrator reads its guide by itself, also after a shortened conversation, and takes two tickets to merged changes (depends on: 13.9)

## 14. The lane code holds only what is needed

- [x] 14.1 CAI-5799 SPIKE (no PR): audit Cairn's 131 commands by real use
  - Decides which commands beyond the core 11 become MCP tools; no code and no PR. Relates to CAI-5800, no edge.
- [x] 14.2 CAI-5827 agent-config: remove the unused `lane-amend.mts stats` subcommand
  - Standard. Done. Linear relates it to 14.1 (CAI-5799), the command audit; no edge.
- [x] 14.3 CAI-6196 Audit and cut bloat in Lanes of every kind tickets and lane/cross-machine communication packages
  - Done. Every ticket of the audit is Done or Canceled.
  - The container for the Dec 19 audit, never worked directly. Its children are 14.5 and 1.1, 1.2, 1.3, 1.7, 1.10 and 1.11, and 14.4 is a child of its child CAI-6208 (parent links, not edges).
  - The audit moved 34 tickets to Web V1 fast follows on Dec 19, and their rows left this keel: CAI-5829, CAI-5831, CAI-5847, CAI-5621, CAI-5195, CAI-5999, CAI-5983, CAI-5964, CAI-5963, CAI-5908, CAI-5859, CAI-5857, CAI-5856, CAI-5787, CAI-5740, CAI-5815, CAI-5800, CAI-5801, CAI-5802, CAI-5798, CAI-5926, CAI-6003, CAI-6147, CAI-6148, CAI-5979, CAI-5921, CAI-5912, CAI-5417, CAI-5259, CAI-5970, CAI-5823, CAI-5757, CAI-4831 and CAI-5708.
- [x] 14.4 CAI-6212 Source cut (CAI-6208 part 2): remove the remaining below-58 protocol branches in connector, cli, web and mcp
  - Done (cairn #199 merged, 5bd1927b8).
  - Blocked by CAI-6208 (done), which has no row here.
- [x] 14.5 CAI-6252 Source cut: the refusals, fixtures and smoke left behind by the protocol floor 58 cut go, and the input-inference smoke runs at the current protocol (depends on: 14.4)
  - Done (cairn #207 merged, 1584caa34).
- [x] 14.6 CAI-6166 The lanes-on-every-machine keel has a row for every open ticket in Lanes of every kind on every machine, with its Linear blocking edges
  - Done (cairn #3130 merged, 6f49240ca).
- [x] 14.7 CAI-6240 The lanes-on-every-machine keel has a row for every open ticket in Lanes of every kind on every machine
  - Done (cairn #3174 merged, e72cc3b4d).
- [x] 14.8 CAI-6283 The lanes-on-every-machine keel groups its tickets by workstream, not by the day they were added, and ticks every merged row
  - Standard. Done (cairn #3196 merged, f191a79cd). Linear lists only related links; no edge.
- [ ] 14.9 CAI-8335 SPIKE (no PR): what one description per agent program would take, so that adding a program to Cairn is mostly one entry

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6232", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-6233", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-6234", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6528", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-6530", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-5556", "noPr": null, "dependsOn": ["1.4", "1.5"], "complexity": "judgment", "gate": "none" },
    { "task": "1.7", "ticket": "CAI-6235", "noPr": null, "dependsOn": ["1.2", "1.3", "1.6"], "complexity": "standard", "gate": "none" },
    { "task": "1.8", "ticket": "CAI-6318", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.9", "ticket": "CAI-6301", "noPr": null, "dependsOn": ["1.8"], "complexity": "standard", "gate": "none" },
    { "task": "1.10", "ticket": "CAI-6236", "noPr": null, "dependsOn": ["1.7", "1.9"], "complexity": "standard", "gate": "none" },
    { "task": "1.11", "ticket": "CAI-6237", "noPr": null, "dependsOn": ["1.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.12", "ticket": "CAI-6302", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "1.13", "ticket": "CAI-6304", "noPr": null, "dependsOn": ["1.9"], "complexity": "standard", "gate": "none" },
    { "task": "1.14", "ticket": "CAI-6560", "noPr": null, "dependsOn": ["1.5"], "complexity": "standard", "gate": "none" },
    { "task": "1.15", "ticket": "CAI-6561", "noPr": null, "dependsOn": ["1.6"], "complexity": "standard", "gate": "none" },
    { "task": "1.16", "ticket": "CAI-6573", "noPr": null, "dependsOn": ["1.14"], "complexity": "standard", "gate": "none" },
    { "task": "1.17", "ticket": "CAI-5874", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.18", "ticket": "CAI-5920", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.19", "ticket": "CAI-6142", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.20", "ticket": "CAI-6143", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.21", "ticket": "CAI-6305", "noPr": null, "dependsOn": ["1.20"], "complexity": "standard", "gate": "none" },
    { "task": "1.22", "ticket": "CAI-6310", "noPr": null, "dependsOn": ["1.21"], "complexity": "standard", "gate": "none" },
    { "task": "1.23", "ticket": "CAI-6529", "noPr": null, "dependsOn": ["6.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.24", "ticket": "CAI-5035", "noPr": null, "dependsOn": [], "waitsFor": "An orchestrator cannot take an \"-orch\" name.", "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-5717", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-5663", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-5789", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-5913", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-5718", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-5121", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-5194", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.8", "ticket": "CAI-6242", "noPr": null, "dependsOn": ["2.7"], "complexity": "standard", "gate": "none" },
    { "task": "2.9", "ticket": "CAI-5496", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.10", "ticket": "CAI-4713", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.11", "ticket": "CAI-5193", "noPr": null, "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "2.12", "ticket": "CAI-5197", "noPr": null, "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "2.13", "ticket": "CAI-5196", "noPr": null, "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "2.14", "ticket": "CAI-6680", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.15", "ticket": "CAI-5199", "noPr": null, "dependsOn": ["7.14", "2.14"], "complexity": "judgment", "gate": "none" },
    { "task": "2.16", "ticket": "CAI-5200", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.17", "ticket": "CAI-5622", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "2.18", "ticket": "CAI-6094", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.19", "ticket": "CAI-6128", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.20", "ticket": "CAI-6146", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.21", "ticket": "CAI-6259", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.22", "ticket": "CAI-6306", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.23", "ticket": "CAI-6309", "noPr": null, "dependsOn": ["2.22"], "complexity": "standard", "gate": "none" },
    { "task": "2.24", "ticket": "CAI-6332", "noPr": null, "dependsOn": ["2.22"], "complexity": "standard", "gate": "none" },
    { "task": "2.25", "ticket": "CAI-5310", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.26", "ticket": "CAI-3874", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.27", "ticket": "CAI-5675", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.28", "ticket": "CAI-6684", "noPr": null, "dependsOn": ["1.23", "2.15"], "complexity": "judgment", "gate": "none" },
    { "task": "2.29", "ticket": "CAI-6681", "noPr": null, "dependsOn": ["2.15", "2.28"], "complexity": "standard", "gate": "none" },
    { "task": "2.30", "ticket": "CAI-6683", "noPr": null, "dependsOn": ["2.15"], "complexity": "standard", "gate": "none" },
    { "task": "2.31", "ticket": "CAI-6781", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.32", "ticket": "CAI-6836", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.33", "ticket": "CAI-6894", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.34", "ticket": "CAI-6911", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.35", "ticket": "CAI-7035", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.36", "ticket": "CAI-7049", "noPr": null, "dependsOn": ["2.35"], "complexity": "standard", "gate": "none" },
    { "task": "2.37", "ticket": "CAI-8325", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-5756", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-5773", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-5775", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-5788", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-5803", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-5817", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "3.7", "ticket": "CAI-5818", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-5816", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-5830", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-5832", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-5833", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.12", "ticket": "CAI-5834", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.13", "ticket": "CAI-5845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.14", "ticket": "CAI-5852", "noPr": null, "dependsOn": ["3.13"], "complexity": "standard", "gate": "none" },
    { "task": "3.15", "ticket": "CAI-5853", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.16", "ticket": "CAI-5897", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.17", "ticket": "CAI-5609", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "3.18", "ticket": "CAI-5418", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.19", "ticket": "CAI-5585", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.20", "ticket": "CAI-5734", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.21", "ticket": "CAI-5748", "noPr": null, "dependsOn": ["3.19"], "complexity": "standard", "gate": "none" },
    { "task": "3.22", "ticket": "CAI-5749", "noPr": null, "dependsOn": ["3.19"], "complexity": "standard", "gate": "none" },
    { "task": "3.23", "ticket": "CAI-5722", "noPr": "OPS", "dependsOn": ["7.1", "7.2", "2.1", "2.2", "2.5", "4.12", "3.18", "3.19", "10.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.24", "ticket": "CAI-5586", "noPr": null, "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "3.25", "ticket": "CAI-6006", "noPr": "OPS", "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "3.26", "ticket": "CAI-5835", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.27", "ticket": "CAI-6520", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.28", "ticket": "CAI-5407", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.29", "ticket": "CAI-6216", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.30", "ticket": "CAI-6217", "noPr": null, "dependsOn": ["3.29"], "complexity": "judgment", "gate": "none" },
    { "task": "3.31", "ticket": "CAI-6218", "noPr": null, "dependsOn": ["3.29"], "complexity": "standard", "gate": "none" },
    { "task": "3.32", "ticket": "CAI-6251", "noPr": null, "dependsOn": ["3.30", "3.31"], "complexity": "standard", "gate": "none" },
    { "task": "3.33", "ticket": "CAI-6848", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.34", "ticket": "CAI-6903", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-5837", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-5838", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-5850", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-5851", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-5919", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.6", "ticket": "CAI-6628", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.7", "ticket": "CAI-6983", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.8", "ticket": "CAI-6984", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.9", "ticket": "CAI-6976", "noPr": null, "dependsOn": ["4.7", "4.8", "5.13"], "complexity": "judgment", "gate": "none" },
    { "task": "4.10", "ticket": "CAI-7000", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.11", "ticket": "CAI-7001", "noPr": null, "dependsOn": ["4.9"], "complexity": "standard", "gate": "none" },
    { "task": "4.12", "ticket": "CAI-5720", "noPr": null, "dependsOn": ["7.1", "3.1", "4.6", "4.9", "4.10", "4.11"], "complexity": "standard", "gate": "none" },
    { "task": "4.13", "ticket": "CAI-6643", "noPr": null, "dependsOn": ["11.20"], "complexity": "standard", "gate": "none" },
    { "task": "4.14", "ticket": "CAI-6243", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.15", "ticket": "CAI-6776", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.16", "ticket": "CAI-7028", "noPr": null, "dependsOn": ["4.7"], "complexity": "judgment", "gate": "none" },
    { "task": "4.17", "ticket": "CAI-7058", "noPr": null, "dependsOn": ["4.16"], "complexity": "judgment", "gate": "none" },
    { "task": "4.18", "ticket": "CAI-7811", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.19", "ticket": "CAI-7857", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-6004", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "5.2", "ticket": "CAI-6214", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-6215", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-6238", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-6757", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-6785", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-6761", "noPr": null, "dependsOn": ["5.6"], "complexity": "standard", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-6773", "noPr": null, "dependsOn": ["5.6"], "complexity": "standard", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-6930", "noPr": null, "dependsOn": ["6.16", "2.34"], "complexity": "judgment", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-6931", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-6932", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-6990", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-7018", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.14", "ticket": "CAI-7066", "noPr": null, "dependsOn": ["5.12"], "complexity": "judgment", "gate": "none" },
    { "task": "5.15", "ticket": "CAI-7063", "noPr": null, "dependsOn": ["5.14"], "complexity": "standard", "gate": "none" },
    { "task": "5.16", "ticket": "CAI-7069", "noPr": null, "dependsOn": ["5.14"], "complexity": "judgment", "gate": "none" },
    { "task": "5.17", "ticket": "CAI-7067", "noPr": null, "dependsOn": ["5.14", "5.16"], "complexity": "standard", "gate": "none" },
    { "task": "5.18", "ticket": "CAI-7156", "noPr": null, "dependsOn": ["5.16"], "complexity": "judgment", "gate": "none" },
    { "task": "5.19", "ticket": "CAI-7279", "noPr": null, "dependsOn": ["5.16", "5.18"], "complexity": "judgment", "gate": "none" },
    { "task": "5.20", "ticket": "CAI-7364", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.21", "ticket": "CAI-7280", "noPr": null, "dependsOn": ["5.15", "5.14", "5.16", "5.18"], "complexity": "judgment", "gate": "none" },
    { "task": "5.22", "ticket": "CAI-7410", "noPr": null, "dependsOn": ["5.21"], "complexity": "judgment", "gate": "none" },
    { "task": "5.23", "ticket": "CAI-7062", "noPr": null, "dependsOn": ["5.15", "5.17", "5.16", "5.18", "5.19", "5.20", "5.21", "5.22"], "complexity": "judgment", "gate": "none" },
    { "task": "5.25", "ticket": "CAI-7638", "noPr": null, "dependsOn": ["5.23"], "complexity": "standard", "gate": "none" },
    { "task": "5.26", "ticket": "CAI-8192", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.27", "ticket": "CAI-8193", "noPr": null, "dependsOn": ["5.26"], "complexity": "judgment", "gate": "none" },
    { "task": "5.28", "ticket": "CAI-8219", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.29", "ticket": "CAI-8221", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.30", "ticket": "CAI-8194", "noPr": null, "dependsOn": ["5.26", "5.27", "5.28", "5.29"], "complexity": "judgment", "gate": "none" },
    { "task": "5.31", "ticket": "CAI-8195", "noPr": null, "dependsOn": ["5.30"], "complexity": "judgment", "gate": "none" },
    { "task": "5.32", "ticket": "CAI-7391", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.33", "ticket": "CAI-8265", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.34", "ticket": "CAI-8266", "noPr": null, "dependsOn": ["5.33"], "complexity": "judgment", "gate": "none" },
    { "task": "5.35", "ticket": "CAI-8269", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.36", "ticket": "CAI-8284", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.37", "ticket": "CAI-8285", "noPr": null, "dependsOn": ["5.36"], "complexity": "judgment", "gate": "none" },
    { "task": "5.38", "ticket": "CAI-8290", "noPr": null, "dependsOn": ["5.28"], "complexity": "judgment", "gate": "none" },
    { "task": "5.39", "ticket": "CAI-8305", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.40", "ticket": "CAI-8306", "noPr": null, "dependsOn": ["5.32"], "complexity": "judgment", "gate": "none" },
    { "task": "5.41", "ticket": "CAI-8314", "noPr": null, "dependsOn": ["5.32"], "complexity": "standard", "gate": "none" },
    { "task": "5.42", "ticket": "CAI-8315", "noPr": null, "dependsOn": ["5.39"], "complexity": "standard", "gate": "none" },
    { "task": "5.43", "ticket": "CAI-8336", "noPr": null, "dependsOn": ["5.31"], "complexity": "judgment", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-5825", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-5692", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-5289", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-5318", "noPr": null, "dependsOn": ["6.3", "1.23"], "complexity": "judgment", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-5336", "noPr": null, "dependsOn": ["6.3", "6.4"], "complexity": "judgment", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-6689", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-6690", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.8", "ticket": "CAI-6725", "noPr": null, "dependsOn": ["6.7"], "complexity": "judgment", "gate": "none" },
    { "task": "6.9", "ticket": "CAI-6737", "noPr": null, "dependsOn": ["6.8"], "complexity": "judgment", "gate": "none" },
    { "task": "6.10", "ticket": "CAI-6691", "noPr": null, "dependsOn": ["6.6", "6.7", "6.8", "6.9"], "complexity": "judgment", "gate": "none" },
    { "task": "6.11", "ticket": "CAI-6878", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.12", "ticket": "CAI-6692", "noPr": null, "dependsOn": ["6.11"], "complexity": "judgment", "gate": "none" },
    { "task": "6.13", "ticket": "CAI-6838", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.14", "ticket": "CAI-6858", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.15", "ticket": "CAI-6738", "noPr": null, "dependsOn": ["6.10", "6.13", "6.14"], "complexity": "standard", "gate": "none" },
    { "task": "6.16", "ticket": "CAI-6905", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.17", "ticket": "CAI-6961", "noPr": null, "dependsOn": ["6.15"], "complexity": "judgment", "gate": "none" },
    { "task": "6.18", "ticket": "CAI-6981", "noPr": null, "dependsOn": ["6.17"], "complexity": "standard", "gate": "none" },
    { "task": "6.19", "ticket": "CAI-6999", "noPr": null, "dependsOn": ["6.18"], "complexity": "standard", "gate": "none" },
    { "task": "6.20", "ticket": "CAI-5273", "noPr": null, "dependsOn": ["6.10", "6.12", "6.15", "6.11", "6.16", "6.17", "6.18", "6.19"], "complexity": "judgment", "gate": "none" },
    { "task": "6.21", "ticket": "CAI-4972", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.22", "ticket": "CAI-6693", "noPr": null, "dependsOn": ["6.15"], "complexity": "standard", "gate": "none" },
    { "task": "6.23", "ticket": "CAI-6707", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.24", "ticket": "CAI-6745", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.25", "ticket": "CAI-6804", "noPr": null, "dependsOn": ["6.15"], "complexity": "standard", "gate": "none" },
    { "task": "6.26", "ticket": "CAI-6949", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.27", "ticket": "CAI-6957", "noPr": null, "dependsOn": ["6.12", "4.7", "4.16"], "complexity": "judgment", "gate": "none" },
    { "task": "6.28", "ticket": "CAI-7030", "noPr": null, "dependsOn": ["6.20"], "complexity": "standard", "gate": "none" },
    { "task": "6.29", "ticket": "CAI-7031", "noPr": null, "dependsOn": ["6.20", "6.12"], "complexity": "judgment", "gate": "none" },
    { "task": "6.30", "ticket": "CAI-7032", "noPr": null, "dependsOn": ["6.20"], "complexity": "standard", "gate": "none" },
    { "task": "6.31", "ticket": "CAI-7037", "noPr": null, "dependsOn": ["6.30"], "complexity": "standard", "gate": "none" },
    { "task": "6.33", "ticket": "CAI-7535", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-5711", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.2", "ticket": "CAI-5719", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.3", "ticket": "CAI-4728", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.4", "ticket": "CAI-5596", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "7.5", "ticket": "CAI-5631", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.6", "ticket": "CAI-5753", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-5782", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-5796", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.9", "ticket": "CAI-5797", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.10", "ticket": "CAI-5805", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.11", "ticket": "CAI-5768", "noPr": null, "dependsOn": ["7.6"], "complexity": "standard", "gate": "none" },
    { "task": "7.12", "ticket": "CAI-4966", "noPr": "OPS", "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "7.13", "ticket": "CAI-5896", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.14", "ticket": "CAI-5417", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.15", "ticket": "CAI-5731", "noPr": null, "dependsOn": ["2.1", "2.2", "2.5", "3.18", "2.7", "2.11", "2.12", "2.13", "2.15", "3.28"], "complexity": "standard", "gate": "none" },
    { "task": "7.16", "ticket": "CAI-6685", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.17", "ticket": "CAI-6962", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-5909", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-5642", "noPr": "SPIKE", "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "8.3", "ticket": "CAI-6672", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.4", "ticket": "CAI-4924", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.5", "ticket": "CAI-6924", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.6", "ticket": "CAI-6908", "noPr": null, "dependsOn": ["8.5"], "complexity": "judgment", "gate": "none" },
    { "task": "8.7", "ticket": "CAI-6923", "noPr": null, "dependsOn": ["8.6"], "complexity": "standard", "gate": "none" },
    { "task": "8.9", "ticket": "CAI-7654", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.10", "ticket": "CAI-7655", "noPr": null, "dependsOn": ["8.9"], "complexity": "judgment", "gate": "none" },
    { "task": "8.11", "ticket": "CAI-7656", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.12", "ticket": "CAI-7657", "noPr": null, "dependsOn": ["8.10", "8.11"], "complexity": "judgment", "gate": "none" },
    { "task": "8.13", "ticket": "CAI-7658", "noPr": null, "dependsOn": ["8.12"], "complexity": "standard", "gate": "none" },
    { "task": "8.14", "ticket": "CAI-7566", "noPr": null, "dependsOn": ["8.13"], "complexity": "standard", "gate": "none" },
    { "task": "8.15", "ticket": "CAI-7838", "noPr": null, "dependsOn": ["8.13"], "complexity": "judgment", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-7602", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-7603", "noPr": null, "dependsOn": ["9.1"], "complexity": "standard", "gate": "none" },
    { "task": "9.3", "ticket": "CAI-7541", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.4", "ticket": "CAI-7560", "noPr": null, "dependsOn": ["9.2", "9.3", "9.6"], "complexity": "judgment", "gate": "none" },
    { "task": "9.5", "ticket": "CAI-7561", "noPr": null, "dependsOn": ["9.3"], "complexity": "standard", "gate": "none" },
    { "task": "9.6", "ticket": "CAI-7759", "noPr": null, "dependsOn": ["9.2"], "complexity": "judgment", "gate": "none" },
    { "task": "10.1", "ticket": "CAI-5918", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-5658", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "10.3", "ticket": "CAI-5736", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.4", "ticket": "CAI-5105", "noPr": "OPS", "dependsOn": ["3.23"], "complexity": "standard", "gate": "none" },
    { "task": "10.5", "ticket": "CAI-5884", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.6", "ticket": "CAI-6012", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.7", "ticket": "CAI-5253", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.8", "ticket": "CAI-7510", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.9", "ticket": "CAI-7625", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.10", "ticket": "CAI-7626", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-5922", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.2", "ticket": "CAI-5923", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.3", "ticket": "CAI-5924", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.4", "ticket": "CAI-5925", "noPr": null, "dependsOn": ["11.1", "11.3"], "complexity": "judgment", "gate": "none" },
    { "task": "11.5", "ticket": "CAI-5928", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.6", "ticket": "CAI-5931", "noPr": null, "dependsOn": ["11.3"], "complexity": "standard", "gate": "none" },
    { "task": "11.7", "ticket": "CAI-5944", "noPr": null, "dependsOn": ["11.3"], "complexity": "standard", "gate": "none" },
    { "task": "11.8", "ticket": "CAI-5945", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.9", "ticket": "CAI-5947", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.10", "ticket": "CAI-5948", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.11", "ticket": "CAI-5949", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.12", "ticket": "CAI-5951", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.13", "ticket": "CAI-5952", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.14", "ticket": "CAI-5953", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.15", "ticket": "CAI-5954", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.16", "ticket": "CAI-5958", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.17", "ticket": "CAI-5959", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.18", "ticket": "CAI-6297", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.19", "ticket": "CAI-6308", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.20", "ticket": "CAI-6642", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.21", "ticket": "CAI-5926", "noPr": null, "dependsOn": ["11.4", "11.5", "11.6"], "complexity": "standard", "gate": "none" },
    { "task": "11.22", "ticket": "CAI-3851", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.23", "ticket": "CAI-3171", "noPr": null, "dependsOn": [], "waitsFor": "Two real lanes have run and ended on the Windows host under the new cleanup rule.", "complexity": "standard", "gate": "none" },
    { "task": "11.24", "ticket": "CAI-5477", "noPr": null, "dependsOn": ["5.14"], "complexity": "judgment", "gate": "none" },
    { "task": "11.25", "ticket": "CAI-6996", "noPr": null, "dependsOn": ["11.21"], "complexity": "standard", "gate": "none" },
    { "task": "12.1", "ticket": "CAI-5750", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.2", "ticket": "CAI-5759", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.3", "ticket": "CAI-5766", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.4", "ticket": "CAI-5774", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.5", "ticket": "CAI-5776", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.6", "ticket": "CAI-5804", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.7", "ticket": "CAI-5812", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.8", "ticket": "CAI-5826", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.9", "ticket": "CAI-5765", "noPr": null, "dependsOn": ["12.2"], "complexity": "standard", "gate": "none" },
    { "task": "12.10", "ticket": "CAI-5777", "noPr": null, "dependsOn": ["12.4"], "complexity": "standard", "gate": "none" },
    { "task": "12.11", "ticket": "CAI-5127", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.12", "ticket": "CAI-6809", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.13", "ticket": "CAI-6817", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.14", "ticket": "CAI-6825", "noPr": null, "dependsOn": ["12.13"], "complexity": "standard", "gate": "none" },
    { "task": "12.15", "ticket": "CAI-6857", "noPr": null, "dependsOn": ["12.13"], "complexity": "standard", "gate": "none" },
    { "task": "12.16", "ticket": "CAI-8355", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.1", "ticket": "CAI-5695", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.2", "ticket": "CAI-6652", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.3", "ticket": "CAI-6144", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.4", "ticket": "CAI-6145", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.5", "ticket": "CAI-7200", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.6", "ticket": "CAI-4747", "noPr": null, "dependsOn": ["8.13", "9.3", "13.13"], "complexity": "judgment", "gate": "none" },
    { "task": "13.7", "ticket": "CAI-7540", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "13.8", "ticket": "CAI-7223", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.9", "ticket": "CAI-7542", "noPr": null, "dependsOn": ["13.6"], "complexity": "judgment", "gate": "none" },
    { "task": "13.10", "ticket": "CAI-6535", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "13.11", "ticket": "CAI-2273", "noPr": null, "dependsOn": ["13.10"], "complexity": "standard", "gate": "none" },
    { "task": "13.12", "ticket": "CAI-7853", "noPr": null, "dependsOn": ["13.10"], "complexity": "standard", "gate": "none" },
    { "task": "13.13", "ticket": "CAI-7902", "noPr": null, "dependsOn": ["8.13", "9.3"], "complexity": "judgment", "gate": "none" },
    { "task": "13.14", "ticket": "CAI-7905", "noPr": "OPS", "dependsOn": ["13.9"], "waitsFor": "Two sign-ins on a clean Windows computer for runs 2 and 3.", "complexity": null, "gate": "none" },
    { "task": "14.1", "ticket": "CAI-5799", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.2", "ticket": "CAI-5827", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.3", "ticket": "CAI-6196", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "14.4", "ticket": "CAI-6212", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.5", "ticket": "CAI-6252", "noPr": null, "dependsOn": ["14.4"], "complexity": "standard", "gate": "none" },
    { "task": "14.6", "ticket": "CAI-6166", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.7", "ticket": "CAI-6240", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.8", "ticket": "CAI-6283", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.9", "ticket": "CAI-8335", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
