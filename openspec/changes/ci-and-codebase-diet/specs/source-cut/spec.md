## ADDED Requirements

### Requirement: A cut removes only what Cairn does not need
A source cut SHALL remove code nothing reaches, re-checks of a fact a boundary already validated, bespoke multi-stage rollback where write-temp-then-rename or one transaction per store does the job, wrappers that exist only so a test can inject a double, hand-written copies of tables that can be generated, guards another check already enforces, and duplicate platform code where only the command differs. The tests that pinned the removed code SHALL be deleted in the same PR. Moving code into more files, generating the same machinery, or removing a real denial SHALL NOT count as a cut. A cut SHALL NOT remove a finished user feature: a feature leaving V1 needs the operator's scope decision and is archived, not deleted. A cut PR MAY change the tests and config the cut itself needs (deleting the tests that pinned the removed code, lowering baselines and allowance counts), and SHALL add no guard, lint rule or CI step.

#### Scenario: Code moved into more files
- **WHEN** a PR splits a module into several files without removing behaviour
- **THEN** it is not a cut

#### Scenario: A real denial
- **WHEN** a candidate cut would let a request through that the boundary refuses today
- **THEN** it is not cut

### Requirement: Each package's audit comes before its cut
Before a package is cut, a source audit of that package SHALL list its PR-sized cut candidates and draft its test diet ticket. That diet ticket is the package's share of the full validity pass after the cuts: it goes in the Test diet project and is blocked by CAI-3446. Each major package SHALL get its own audit, in this fixed order: CAI-3312 (`scripts/`), CAI-3338 (cli), CAI-3339 (connector), CAI-3340 (host-service), CAI-3341 (sidecar), CAI-3342 (`apps/web`), CAI-3343 (movement and the eight small packages: agent-environment, core, corpus-snapshot, fleet-settings, herdr-client, mcp, model-relay and notify), CAI-3344 (corpus-core), and CAI-3345 (contract). `scripts/` goes first because it ships nothing. The remaining order follows the install and cross-machine work and the open V1 ticket counts measured on Oct 25, 2026; it SHALL NOT be recomputed from later ticket counts. The review panel SHALL discuss each package's audit on its own, not only sign it off, and the operator SHALL okay it. A package's cut and diet tickets SHALL be filed only after both. There SHALL be no line-count target.

#### Scenario: An audit is done
- **WHEN** a package's audit output is in AIDB
- **THEN** no cut or diet ticket for that package is filed until the panel has discussed that audit and the operator has okayed it

#### Scenario: One audit is okayed and the next is not
- **WHEN** the `scripts/` audit has been discussed and okayed and the cli audit has not
- **THEN** cut tickets for `scripts/` may be filed and none for cli

### Requirement: Existing journeys guard each package's cuts
The work SHALL go package by package in the fixed audit order. Before a package's first cut, the lane SHALL run the existing merged journeys that reach it. Each cut PR SHALL delete the dead or redundant code and the unit tests that pinned only the removed code, using validity step 0. Each cut PR SHALL make a local flip for each kept behaviour. After the package's last cut, the orchestrator SHALL run the same journeys once more, rather than after every cut. If that run fails, the package's cuts SHALL be bisected to find whether one of them broke it, and the failure SHALL be handled under the journey failure requirement below. Existing unit tests of behaviour that stays SHALL remain the safety net during the cuts; deleting them because a journey covers them (validity step 2) waits for the full validity pass.

A package's pass SHALL never wait for a new journey to be built. It is complete when every approved cut ticket for that package is Done, other than a cut moved to a later pass, and the existing journeys that reach it have passed after its last cut. A cut blocked by a ticket in a later package's pass SHALL move into the latest such pass in the audit order whose ticket is not Done; packages within one combined audit are not later than each other. The orchestrator SHALL add a blocking relation from the moved cut to that pass ticket and list the cut there, and the cut's own package's pass then completes without it. The receiving pass SHALL NOT complete until every cut moved into it is Done and its after-run also includes the existing journeys that reach each moved cut's own package. A moved cut stays Source cut work and still blocks CAI-3446. No install run SHALL be required for a package pass. Journey failures follow the requirement below. At most two packages' passes SHALL be open at once: the next package in the audit order MAY start while the current one is open, and a third SHALL start only when the earlier of the two is complete. Completed audits do not raise that limit; only the operator can.

#### Scenario: A third package waits
- **WHEN** the `scripts/` and cli passes are both open and the connector audit is okayed
- **THEN** connector cut tickets may be filed, and no connector cut lane starts until the `scripts/` pass is complete

#### Scenario: A cut waits on a later package's pass
- **WHEN** a connector cut is blocked by a contract cut
- **THEN** it blocks the contract pass ticket and lands within that pass, the contract pass's after-run also runs the journeys that reach the connector, and the connector pass completes without it

#### Scenario: The journeys fail after a package's last cut
- **WHEN** the journey run after a package's last cut fails
- **THEN** the package's cuts are bisected to find whether one broke it, the failure is handled under the journey failure requirement, and the pass waits for a passing run

#### Scenario: A package has a missing journey
- **WHEN** all approved cuts for a package are Done, its existing journeys passed after the last cut, and an inventory journey is still missing
- **THEN** the package's pass is complete without building that journey

#### Scenario: A journey already covers kept behaviour
- **WHEN** a cut keeps behaviour whose unit test is also covered by a merged journey
- **THEN** the unit test stays through the cuts and is considered under step 2 only in the full validity pass

### Requirement: Each cut PR shows its evidence
Each cut PR SHALL show the package's line counts in the CI merge tree HEAD against its current-main first parent HEAD^1. It SHALL show the symbols and callers removed, the command, commit and result of the existing journeys' run before the package's first cut, and a local flip for each kept behaviour. The run after the package's last cut is recorded on the package's pass ticket. A skipped or unavailable journey run is not passing evidence. Every test deletion SHALL carry validity step 8's evidence as `specs/test-validity/spec.md` states it. Any user-visible change SHALL be named, listed in the package's operator-okayed audit, and matched by a spec or `AGENTS.md` change in the same PR; that text records the operator's decision and never stands in for it.

#### Scenario: A cut changes what a user sees
- **WHEN** a cut changes a message or flow a user meets
- **THEN** the same PR names the change, points to the line of the operator-okayed audit that lists it, and updates the spec or `AGENTS.md` that states it; if the audit does not list it, the change stops for the operator

#### Scenario: A journey cannot run
- **WHEN** an existing journey that reaches the package is skipped or unavailable before the package's first cut or after its last cut
- **THEN** that run does not complete the package's pass

### Requirement: Journeys reach Cairn only through its public boundaries
A journey SHALL be a black-box contract: it drives Cairn only through the web app in a browser, the `cairn` CLI, the plane's wire protocol as `@cairn/contract` defines it, and processes started from built entry points, and asserts only what those show. It SHALL import no other workspace module. Its harness SHALL set machines up through the CLI or written config files, never through internal writers. Journeys belong to user behaviours and can cross several packages; an existing journey SHALL be reused wherever it reaches a package.

CAI-3449 SHALL remove the three existing places where journeys reach past this boundary. It is the one journey ticket allowed to run before CAI-3446 is Done, and SHALL land before any `scripts/` cut that touches `agent-config/codex/cairn-tooling/plane-client.mts`.

#### Scenario: A cut breaks a journey that reached past the boundary
- **WHEN** a valid cut changes nothing a person could see and breaks a journey because it imported the removed module
- **THEN** the journey is rewritten to drive the boundary, and the cut stands

#### Scenario: A cut touches the plane client
- **WHEN** a `scripts/` cut touches `agent-config/codex/cairn-tooling/plane-client.mts` and CAI-3449 has not landed
- **THEN** that cut waits for CAI-3449

### Requirement: A failing journey keeps its assertion when the product is wrong
A failing journey SHALL be investigated. If its expected result is wrong, the lane SHALL name the mistaken requirement and fix the journey. If the cut broke the feature, the cut SHALL be fixed. If the journey is right and the cut did not cause the failure, the journey SHALL keep its assertion and the defect SHALL be fixed under its own approved bug-fix ticket under the V1 freeze below, citing the real install run when one found it. A journey PR SHALL change no product code. No journey SHALL be deleted or weakened, and no required feature removed, to make it pass. Correcting an existing journey under this rule does not authorize building a missing journey or extending its harness or runner before the cuts finish.

#### Scenario: A journey fails in a package's run
- **WHEN** an existing journey fails in the run before a package's first cut or after its last cut
- **THEN** the lane finds whether the journey or the cut is wrong and fixes that one; a defect neither caused is recorded and fixed on its own approved ticket, and the journey keeps its assertion

### Requirement: New journeys and held work wait for CAI-3446
Until CAI-3446 is Done, held work SHALL stop, including work already running: no agent SHALL dispatch or resume it, continue implementation, editing, commits, validation, publication, review or merge, or push to or rebase its branch. Held work includes building missing journeys, changing or extending the journey harness or runner, the full validity pass across the repo, every Guardrails ticket, every CI pipeline ticket, and every flake or test-only ticket in any project, including CAI-3443 and CAI-3444. This holds by what the work is, whatever its project, repository, branch or start date; being a prerequisite of a cut is not an exception. A Guardrails ticket adds or tightens a check that fails a PR or refuses a lane; a CI pipeline ticket changes what a CI run or the nightly does; a flake ticket fixes an intermittent test failure; a test-only ticket changes or adds unit tests for code that stays.

An approved Source cut ticket that blocks CAI-3446 is never held by it, even when it changes only tests (CAI-3403) or removes a guard. Running existing journeys and correcting them under the journey-failure rule, CAI-3449's boundary repair, and the spec changes this spec requires are allowed. CAI-3447 also permits the lane-start approval, check and merge-check actions, allowlist change and their fixtures; this is the only lane-refusal change allowed before CAI-3446 is Done, and it does not release other Guardrails or CI pipeline work. These exceptions do not release new journey, harness or runner work. The orchestrator SHALL classify actual scope before setting a ticket's CAI-3446 edge and split mixed work before dispatch. Tickets already Done are not reopened. Reading records to enforce a hold and correcting blocker records are not work on held tickets.

The new journey work includes CAI-3313, CAI-3319, CAI-3321, CAI-3322, CAI-3323, CAI-3324, CAI-3358, CAI-3389 and CAI-3391, and each package's missing journeys, harness, runner setup and wiring. CAI-3369 remains Source cut work that does not block CAI-3446; it waits for CAI-3389 and therefore cannot run before CAI-3446 is Done.

After CAI-3446 is Done, the Test diet phase SHALL first build the missing inventory journeys on the cut code. Each SHALL merge to main and run in the nightly before the full validity pass starts across the repo. That pass SHALL apply steps 0 to 8, including step 2, with step 8's evidence for every deletion. Every ticket still needs its own blockers and holds cleared.

The four PRs opened before the hold, #1370 (CAI-3331), #1372 (CAI-3418), #1374 (CAI-3310) and #1381 (CAI-3309), SHALL remain untouched drafts until CAI-3446 is Done: no further work, check reruns, PR changes, closing, recreating, marking ready or retargeting. Their work SHALL NOT move to another ticket or PR to continue it; their branches and worktrees SHALL be kept. A lane still open on one SHALL stop with its worktree kept.

#### Scenario: A journey ticket while cuts are open
- **WHEN** a missing-journey or harness ticket has its other blockers Done and CAI-3446 is open
- **THEN** it stays held, unless it is CAI-3449 within its boundary-repair scope

#### Scenario: A Source cut ticket that changes only tests
- **WHEN** a Source cut ticket that blocks CAI-3446 changes only tests or removes a guard
- **THEN** it is not blocked by CAI-3446 and may be dispatched with its package's pass

#### Scenario: The cuts are done but a journey is missing
- **WHEN** CAI-3446 is Done and a missing inventory journey has not merged and run in the nightly
- **THEN** the journey work may start when its other blockers clear, and the full validity pass waits

#### Scenario: A parked PR falls behind main
- **WHEN** CAI-3446 is open and #1370, #1372, #1374 or #1381 is behind main or conflicted
- **THEN** it stays an untouched draft, and its branch and worktree stay

### Requirement: An unrelated test failure gets one rerun
A test unrelated to the change that fails on a cut or journey PR SHALL be rerun once, and that rerun decides. If it passes, it is a flake: until CAI-3446 is Done no agent SHALL fix, delete, quarantine or move it to `ci/nightly-only.json`, and its flake ticket SHALL be blocked by CAI-3446. A repeated failure is not a flake. If main shows the same failure, the orchestrator SHALL report it to the operator with the run link; nobody SHALL merge on the red, fix that test or rerun a third time. Otherwise the PR SHALL fix the failure it caused.

#### Scenario: A flake turns a cut PR red
- **WHEN** an unrelated test fails on a cut PR and passes on its one rerun
- **THEN** the cut PR goes ahead, the test stays as it is, and its flake ticket is blocked by CAI-3446

#### Scenario: A failure repeats on rerun
- **WHEN** an unrelated test fails on a cut PR and fails again on its one rerun
- **THEN** the PR does not merge; if main shows the same failure the orchestrator reports it with the run link, and otherwise the PR fixes it

### Requirement: Linear blockers and lane-start enforce the order
Every hold on a ticket SHALL be a Linear blocking relation or an allowlist change, never only an announcement. The orchestrator SHALL classify scope when filing a ticket or changing its scope and split mixed work before dispatch. CAI-3446 SHALL block every open ticket the hold covers, including the new journey tickets listed above. Every Source cut ticket other than CAI-3369 and CAI-3446 SHALL block CAI-3446. CAI-3389 SHALL block CAI-3369. CAI-3449 SHALL block each scripts cut whose approved scope touches `agent-config/codex/cairn-tooling/plane-client.mts`. Required edges SHALL be written when the ticket is filed or its scope changes, as blocking relations, not related links.

Each package SHALL have one Source cut ticket titled `OPS (no PR): <package> pass complete`, blocking CAI-3446. It SHALL go Done only when that package meets the pass-complete rule above, with a comment giving the command, commit and result of the journey run after the package's last cut and naming any cut moved out of or into the pass. The check does not refuse pass or audit tickets because of their kind; review SHALL keep them undispatched. Each cut ticket for package N SHALL be blocked by package N-2's pass ticket, so package 3 waits on package 1 and package 4 waits on package 2. After CAI-3446 closes, each package's validity ticket SHALL be blocked by its missing-journey tickets; those tickets SHALL go Done only after their journeys merge and run green in the nightly.

Until CAI-3446 is Done, `scripts/lane-allowlist.json` SHALL list only `Source cut` under `projects`, with only CAI-3361 and CAI-3449 under `tickets`, both with reason `operator-request`. CAI-3449's entry permits only its boundary repair. The narrowed project list already refuses today's outside holds: the V1 freeze, parked PRs #1370, #1372, #1374 and #1381, and diet-3389 (CAI-3389). The allowlist SHALL set `cutPhaseGate: "CAI-3446"`; while set, a Source cut ticket SHALL be refused unless it has an outgoing `blocks` relation to that gate. This check intentionally refuses CAI-3369 too; its CAI-3389 blocker holds it until that journey work completes. The reviewed allowlist change after the reconciled close SHALL remove `cutPhaseGate` and restore Test diet, CI pipeline and Guardrails alongside Source cut. It SHALL NOT add a V1 project or release the V1 freeze. CAI-3443 and CAI-3444 keep their other blockers.

Agent tooling SHALL run from `agent-config/codex/cairn-tooling/` through `run.mts`, with `CAIRN_CHECKOUT` naming an absolute built Cairn checkout. `scripts/lane-allowlist.json` SHALL stay in that checkout. The shared approval in `agent-config/codex/cairn-tooling/lane-ticket.mts` SHALL first refuse CAI-3446 itself with "CAI-3446 is the gate ticket and cannot run a lane", then a finished ticket, then a ticket outside the approved projects and entries with "not approved", then any blocker whose state type is not `completed`. Canceled blockers SHALL also trigger refusal. Individual entries SHALL get the same blocker check. A blocker refusal SHALL name every unresolved blocker in one line.

The reader SHALL page through all inverse and outgoing relations, using the inverse `blocks` node's `issue` as the blocker and the outgoing `blocks` node's `relatedIssue` as the blocked ticket. An HTTP error, any GraphQL errors even alongside data, a malformed node, missing relations or pageInfo, a nonadvancing cursor, a null ticket on a later page, a change to the target's identity, project or state, or more than 20 pages SHALL refuse the read. A non-null cursor SHALL NOT repeat, including on the final page. A next page requires a nonempty cursor. The recognized first-page "Entity not found" response SHALL still mean the ticket does not exist. Missing relation data SHALL never mean no blockers.

Every local or native start, resumption and fix-round prompt SHALL first run `node /path/to/agent-config/codex/cairn-tooling/run.mts lane-ticket-check.mts --ticket CAI-N` or the same approval in the start action. Check SHALL exit zero only on approval and otherwise print the one-line refusal and exit nonzero, without creating identities or touching herdr. It SHALL load no launch config unless the start's pins are passed; with pins it also reads the ladder and the model registry. A refused check SHALL prevent the prompt. Approval MAY be memoized within one invocation only; an earlier invocation grants no later approval. Panel seats, relays and review lanes that do not work a ticket do not need a ticket check.

Before merge, `run.mts merge-check.mts --ticket CAI-N --opened <time> --path <changed-path>` (repeating `--path`) SHALL re-run approval and check every changed path. The orchestrator SHALL supply the PR's ticket, its creation time and every changed path from GitHub's file list, including each rename's `previous_filename`. The command SHALL read the allowed paths from the one `Package:` line of the ticket's description, which names files or folders separated by commas, and SHALL refuse a ticket with no such line or more than one. When the description changed after the PR opened, the output SHALL say so, and that alone SHALL NOT refuse. Paths SHALL be on that line, under a folder on it, or in the fixed shared set: `AGENTS.md`, `scripts/config-guard-allowlist.json`, the baseline and allowance records directly in `scripts/` (a name ending `-baseline.json` or `-allowances.json`), and files under `openspec/changes/ci-and-codebase-diet/`. `scripts/lane-allowlist.json` is not shared. A stray path, canceled ticket, new blocker or unreadable read SHALL stop the merge. This command SHALL use no network beyond Linear. Review SHALL check the Package line against the approved audit; drydock SHALL still review content for held test-only work.

The stop rules SHALL apply overnight too: a user-visible change outside the okayed audit, a repeated failure also on main, or a skipped journey SHALL park that ticket. The orchestrator SHALL continue only work that does not depend on it.

#### Scenario: A guard ticket shows ready
- **WHEN** a Guardrails ticket shows ready while CAI-3446 is open
- **THEN** lane-start refuses it because its project is not approved

#### Scenario: A blocked Source cut ticket
- **WHEN** CAI-3369 is started while CAI-3389 is open
- **THEN** lane-start refuses it and names CAI-3389

#### Scenario: A relation page cannot be read
- **WHEN** the second page of a ticket's relations fails to load
- **THEN** the check refuses and no lane starts

#### Scenario: A fix round on a held lane
- **WHEN** a script prepares a fix-round prompt for a held ticket
- **THEN** check refuses and the prompt is not sent

#### Scenario: A cut PR reaches another package
- **WHEN** a scripts cut PR changes a file under `packages/cli`
- **THEN** merge-check refuses the stray path

#### Scenario: A third package's cut is started too soon
- **WHEN** package 3's cut is started while package 1's pass ticket is open
- **THEN** lane-start refuses and names the pass ticket as its blocker

### Requirement: Logbooks record the seams
The orchestrator SHALL use the /logbook procedure to file a logbook in AIDB at each seam below, before starting the next work that depends on it:

- Each package's OPS pass ticket goes Done: name the cuts merged, cuts moved in or out, lines removed, journeys run before and after, flips and any parked ticket.
- CAI-3446 closes: include the reconciled inventory.
- The allowlist is restored after CAI-3446.
- The missing journeys have merged and run green in the nightly, before the full validity pass starts.
- Each package's validity pass is done.
- Test diet is done, lifting the V1 freeze.

A ticket parked overnight SHALL also get a line in the next logbook.

#### Scenario: A package pass is complete
- **WHEN** a package's pass ticket goes Done
- **THEN** a logbook is filed before a cut for package N+2 starts

### Requirement: The reconciled inventory closes the Source cut gate
CAI-3446 is Done when every Source cut ticket other than CAI-3369 and CAI-3446 is Done or Canceled. Before closing it, the orchestrator SHALL read every page of the Source cut project inventory and CAI-3446's blocker relations from Linear and reconcile them. Every unfinished Source cut ticket except those two SHALL block CAI-3446; a missing edge SHALL be added and CAI-3446 SHALL stay open. An unreadable or incomplete inventory or relation read SHALL NOT close it. The orchestrator SHALL record the ticket keys, states and reconciliation in a comment before moving it to Done. No agent SHALL cancel a Source cut ticket or remove a required blocker to close the gate.

No install run SHALL gate CAI-3446 or Test diet (operator ruling `install-run-not-a-gate`, Oct 31, 2026, 3:03 PM ET). The end-of-cut install and uninstall run on the macOS and Windows test machines continues in parallel as CAI-3545, agent-run, until one cycle passes with an empty inventory compare. Windows runs SHALL go through the Windows test machine's desktop over Chrome Remote Desktop, never over ssh or a hidden scheduled task (ruling `windows-install-runs-never-ssh`). The operator's own watched install is the Web V1 final gate, outside this change.

No PR SHALL name CAI-3446 as its ticket in its branch name, commit titles or body: merge automation would close the gate early. The spec, allowlist and test changes this rule needs SHALL ride CAI-3447, a Source cut ticket that blocks CAI-3446 and is never blocked by it. If anything other than the orchestrator's recorded read moves CAI-3446 to Done, the orchestrator SHALL move it back to Backlog and the hold SHALL stay.

#### Scenario: The Source cut inventory is complete
- **WHEN** a fresh, complete inventory shows every Source cut ticket except CAI-3369 and CAI-3446 Done or Canceled, and its blocker relations are reconciled
- **THEN** the orchestrator records the read and moves CAI-3446 to Done

#### Scenario: A PR names CAI-3446 as its ticket
- **WHEN** a branch, commit title or PR body names CAI-3446 as its ticket
- **THEN** it is renamed to its own ticket before publication, and if a merge closes CAI-3446 anyway, the orchestrator returns it to Backlog

### Requirement: Web V1 stays frozen through Source cut and Test diet
Web V1 SHALL remain frozen until both Source cut and Test diet are done (operator ruling `v1-frozen-during-diet`, Oct 27, 2026, 3:09 PM ET). Only approved bug fixes and small tweaks the operator asks for MAY proceed. Completing one package's cut or closing CAI-3446 SHALL NOT release other V1 work. Each exception SHALL be a single approved ticket listed in `scripts/lane-allowlist.json` with reason `operator-request` for the operator's approved bug or requested tweak, or a ticket the operator names in the allowlist change, or `install-run-fix` for a product defect a real install run found. The latter SHALL cite the failing command, output and commit from that run on the macOS or Windows test machine; a package-suite failure alone is not an install-run fix. CAI-3361 is the operator-approved bug allowed on Oct 27 at 3:14 PM ET.

A regression caused by the current cut SHALL be fixed in that cut; a failing journey follows the journey-failure requirement. A guard or CI-tooling defect and a flake SHALL NOT qualify as an install-run fix. No freeze exception SHALL release held CI pipeline, Guardrails, flake, test-only or full-validity work before CAI-3446 is Done.

#### Scenario: A feature on a package already cut
- **WHEN** a V1 feature ticket touches only packages whose cuts are complete but Source cut or Test diet is still open
- **THEN** it stays frozen

#### Scenario: An operator-requested small tweak
- **WHEN** the operator requests a small tweak and its approved ticket is listed with reason `operator-request`
- **THEN** it may proceed after the ticket's state, blockers, holds and scope checks pass

#### Scenario: An install-run fix
- **WHEN** a real install run on the Windows test machine finds a product defect
- **THEN** its approved fix may proceed as one ticket citing that run and listed with reason `install-run-fix`

#### Scenario: An unrelated flake
- **WHEN** a package test fails and its one rerun shows a flake rather than a regression the cut caused
- **THEN** it is not an install-run fix and its ticket waits for CAI-3446
