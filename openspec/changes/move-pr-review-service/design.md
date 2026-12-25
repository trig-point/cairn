## Context

The source is aidb-standalone at commit `b86e568e32b09d814bced5e26683ff984d39d2cd`. The checkout is named aidb-hub-tauri. At that revision, the store implementation is `packages/review/src/review-store.ts` and its default path resolver is `packages/core/src/review-run-state.ts`. The checkout's `packages/review-store` directory has no tracked package at that revision. Inventory its history and callers, then port the live implementation once. `packages/mcp-review/src/register-tools.ts` defines the tool surface. `packages/ship-runner/src/review-adapter.ts` and the readiness packet and record modules show what the review workflow consumes.

Drydock's runtime instructions resolve the source CLI and agentic harness from the old checkout. The approach panel also has separate CLI and API seat launchers. Inventory both launch paths, the ship-runner, status and recording calls, and other direct launchers such as the panel watcher. A change to one CLI path alone can leave a second panel entry point running outside the limit.

## Goals / Non-Goals

Cairn owns the review runtime, recording and readback, the review-facing ship-runner and readiness pieces, and the maximum simultaneous panels per machine. Research fan-out is a separate follow-up. The rollout preserves the caller contracts and historical review reads. Review starts pause briefly during the switch. The [archived Reviews pages and connector reader](../../../docs/archive/research-reviews-scorecard.md) are outside this change.

## Decisions

### Keep one history database

The configured review data host and database path stay in place. The current service account uses the SQLite file in its Cairn cache unless `CAIRN_REVIEW_DB` is set. Resolve that effective path once through a review database setting in the typed Cairn config on the data host, and use it for recording, readback, and rollback. Before opening a writable handle, verify the service user and confirm that both writer versions and all retained readers, including MCP and the loop-observability aggregator resolve to the same file. A missing file or conflicting resolution fails preflight. Panel executors on other nodes send history operations through the authenticated review service on the data host. Each executor keeps its own run state and writes to the same history service. Keep SQLite local to its host and use its backup API or a quiesced, verified snapshot that includes WAL data.

Pin the port to a known upstream revision and keep the history schema compatible with both writers during cutover and rollback. Each Cairn history mutation stores its operation receipt in the same SQLite transaction as the affected row on the data host. Later edits leave earlier receipts intact. The examined upstream writer declares revision 2. Check the schema of the deployed writer, file and retained MCP reader before switching, and prove read parity on that revision. The revision-1 web connector reader described in the historical review data route design was archived in CAI-3394. Preserve row contents and identifiers for rounds, seats, findings, judgments and legacy imports. Record a pre-switch backup receipt, integrity results and keyed history comparisons including the old reader's expected results. The backup is for recovery. Rollback routes to the compatible old writer on the same live file so post-switch writes survive.

### Port by existing boundaries

Use Cairn workspace packages and its build and release path. Port or reuse only the dependencies reached by the selected review entry points, including the critic harness, seat isolation, provider routing and run-state helpers. Compare upstream and Cairn contracts first and reuse the existing Cairn implementation where parity is proven. Inventory the imports that cross corpus, sentinel and telemetry boundaries before copying modules. Keep model and billing selection, per-seat outcomes, PR-head identity, tool names, and runner artifacts compatible. The installed panel command owns execution and artifacts. The remote executor client and the data host MCP adapter form one record and readback path. Review judging verifies the checkout and gathers evidence on the execution node. Its history operations use the data host. Keep `review_*` available under the existing `cairn-aidb` server identity by forwarding those operations to Cairn. Research tools continue to run on the existing backend. Inventory running MCP processes and direct SQL writers as well as new launchers. Keep the browser on the existing sidecar contract. Gateway seats use the yo gateway. Direct API seats use their existing per-provider keys through the existing provider launchers. Signed-in CLI seats keep their CLI logins. Cairn keeps provider keys outside its processes, configuration, logs and wire messages. A route outage marks the affected seat unavailable. Account selection stays fixed for the run.

### Seams with the other lanes

| Ticket | CAI-4172 contribution | Other lane's responsibility |
| --- | --- | --- |
| CAI-4171 | Calibrate the M1 and member-b after production acceptance under their admitted fleet node IDs. | Member installation, account and machine setup, and enrollment proof. |
| CAI-4173 | Provide installed entry points for both skills and the temporary refusal at the start boundary. | Skill ownership, distribution across harnesses and rollout of their copies. |
| CAI-2492 | Publish per-node calibration and live panel count. The review service admits panel starts on the execution node. | Project review data alongside the lane limits and live load, and own lane placement and its guard. |
| CAI-2393 | Preserve registered review tool names, callers and behavior at the product MCP boundary. | Existing MCP tool registration contract for review and research. |
| CAI-4138 | Move or reuse the review-facing readiness packet and record interfaces and ship-runner adapter with parity. | Product readiness policy, check inputs and merge eligibility. CAI-4138 consumes the compatible record interface when building its policy. |

### Separate calibration from live activity

The review service publishes two independently fresh values through the authenticated connector and sidecar, for the stable node ID verified from the connection.

- Calibration carries `maxConcurrentPanels`, minimum start spacing in milliseconds (zero when the measured workload needs none), `measuredAt`, `expiresAt`, workload version, roster version and an evidence reference. The effective version covers mode, seat models, launchers and billing routes because they can change where the load falls. A conservative limit may cover lighter modes only where the measurement establishes coverage.
- Activity carries `activePanelCount` and its own observation time. The local admission service counts reserved starts and running panels from the same authoritative state, with completed or reconciled dead runs removed. A fresh observed zero is meaningful.

Both values have explicit unknown states. Calibration becomes unknown when absent, expired on the receiver's clock, malformed or incompatible with the current node, workload or roster. Activity becomes unknown when absent, stale or unreadable, or when the authenticated link drops. The recipient verifies node identity and versions on reconnect and on every update. Unknown values provide no admission headroom. Keep last-known evidence for diagnosis and label its age.

CAI-4172 and CAI-2492 agreed on a 30-second activity bound in CAI-4219. Stamp arrival with the receiver's clock. Treat future timestamps and samples at least 30 seconds old as unknown. An accepted sample has 30 seconds minus its age at arrival left before it becomes unknown.

Reserve one slot per panel and apply spacing through one machine-wide authority before seat launch. Count reservations during startup. Persist each launch intent with a stable run identity that can be used to recover its process even if the launcher dies before saving the handle. On restart, replay reservations, recover live runs, and reclaim a slot after proving the launch never happened or the run finished. A round's or judge's slot ends with the process that runs the review, which holds a lock the operating system frees when it ends, or at the reservation's end time or a restart. Only unresolved calibration launches keep their slots and surface an ownership error. Use the gate for Cairn drydock, approach-panel, ship automation and direct starts. Before publishing a known count or allowing calibration, verify that starts use the installed runtime and that the outgoing runtime has drained. Until calibration is valid, run up to the number of panels in the machine's `connector.reviewPanelSlots` setting (1 without it) where local ownership is known, starting them at least 30 seconds apart when that number is above 1. A judge takes no panel slot. Publish calibration as unknown while the setting applies. Unknown local ownership refuses new starts. The measurement harness alone can reserve a bounded maintenance window for an approved step, through that same authority. Expiry stops new calibration launches and triggers cancellation just as a safety stop does. Regular starts wait until the calibration process trees are verified exited and the host recovers.

## Migration Plan

1. Stage the installed Cairn commands and MCP adapter while the old runtime serves traffic. Verify both callers and record and read back a representative round on a protected copy of the database. Check the rollback path.
2. Pause new review and approach-panel starts on all affected nodes. Both entry points return “Review service is switching, retry in a few minutes.” Drain running work to the maintenance deadline and cancel remaining runs. Confirm their processes have exited and close the outgoing writer's writable handles before transferring ownership. If cleanup or writer ownership is uncertain, abort the transfer and resume on the old runtime once its ownership is verified.
3. Switch the installed entry points and history writer to Cairn on the same history file. Verify the selected runtime and retained reads, then resume starts. Verify drydock records and reads back a round and the approach panel returns its decision artifact. Rollback uses the same pause and cleanup on the same history file.

## The number of panels is proven with real reviews

Decided on Dec 25, 2026. V1 needs one full panel at a time on every machine through `cairn review-panel`; a higher number is tuning and can come later. A machine gets a higher number from real, due reviews run at the same time, not from the calibration harness. The number goes into `connector.reviewPanelSlots`.

Why not the harness:

- A step fails when one reviewer takes longer than its slowest solo run (`calibration-evidence.ts`, `overSolo`). Answer times vary on their own. For nine reviewers on a machine that loses no speed, two panels side by side pass in 5 of 100 tries after 5 solo runs, and in 42 of 100 after 20, the most a plan allows. Four panels pass in 19 of 100.
- A measured limit holds only for the same reviewers, programs and routes. Changing the reviewers invalidates it.
- It costs at least 18 full panels per machine.

The proof, one machine at a time:

1. Before the run, the ticket names the number of panels, the reviews, and the limits for free memory and swap.
2. Passed means: the panels ran at the same time, every reviewer answered, no reviewer ran out of time, free memory and swap stayed within the limits, and nothing was left behind (processes, places in the store, credential files).
3. After the run, the measured numbers are recorded on the ticket, and the setting stays at the new number only if the run passed. Otherwise it goes back to its earlier value.
4. No pull request gets a review only for this proof.

The harness and its commands stay as they are. The next section describes them, and is used only if the number proves wrong on a machine.

## Calibration plan

Use the CAI-2139 review panel step test as the starting method. Its initial simultaneous three-panel run added about 7 GiB of swap and stopped. The repeat sustained four with starts 30 seconds apart. Four was the highest tested, and the old report includes upstream and account failures even though the panels passed. Treat four as a historical result for that workload.

Before any calibration run, the approach panel checks the pinned workload, current seat roster, billing authority and spend ceiling, required overlap, solo controls, repetition, recovery window, and OS-specific safety thresholds for all four nodes. It also checks how a failed account or gateway invalidates a step and the explicit ceiling on tested levels. Record its agreement and the approved run plan on the measurement ticket before reserving any node or starting a calibration panel.

Use a fixed already-reviewed PR head and prompt, the production full drydock roster from the built release, and a fresh solo control on each machine. Increase one panel per step with verified overlap up to the approved ceiling. Keep benchmark run IDs, artifacts and writes isolated from production review history while exercising the installed launch and admission path. Repeat the highest passing level and record actual spacing. Start with the historical 30-second stagger for the M5 comparison and explicitly report whether four still passes. On a safety trip, stop new seat dispatch, cancel and drain the active calibration panels, and keep regular starts waiting until cleanup and host recovery are verified. On an invalid sample, lost overlap, or a confounded result, stop escalation and follow the approved recovery or rerun. If a lower step prevents the M5 four-panel attempt, report four as untested with the reason. Sample host memory pressure, RAM, swap or paging, CPU, panel and seat times and seat outcomes during startup and steady state. Record provider/account errors separately from host pressure. Run the solo control and each step with background work within the same approved budget. Record or reject changes in runner, CI and agent load that invalidate comparison. Run host steps separately where they share a constrained provider account or gateway. Keep raw evidence plus a per-node summary with the highest demonstrated safe level, required start spacing, the first observed limiting factor or the highest level tested, and any unknown measurements. Use the release's supported admission path to activate verified records. Read all four values back at the authenticated receiving boundary agreed with CAI-2492. Prove that an expired calibration is unknown independently of a fresh zero count. A node with inconclusive evidence remains unknown and receives a new approved measurement before completion.

## Risks / Trade-offs

- Schema or path drift can make an old store appear empty. Prove that both callers and the existing reader see the same historical keys and refuse activation when the configured file or compatibility proof is missing.
- A lagging skill can bypass launch admission or use the wrong writer. Keep old entry points on the same switch and require a live pre-switch and post-switch check for each caller.
- Host-wide measurements include other work, and provider contention can resemble host saturation. Capture both, report the attribution limits and decline to publish a cap where evidence is inconclusive.

## Open Questions

The approved measurement plan sets the exact per-OS thresholds and spend envelope. The CAI-2492 contract work sets wire encoding and freshness durations while preserving the independent semantics above.
