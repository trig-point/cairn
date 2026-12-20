## Context

Every file:line below was read in this branch's worktree at origin/main 060338fc9 on Nov 11 2026. Statements marked "inference" were not measured.

**Where the time and the bugs go.** About 85 bug tickets landed in the Web V1 project in the 12 days to Nov 11, counted by title, not by root cause. By part of setup, the GitHub corpus steps (repository, deploy keys, known_hosts, sync and snapshot tasks) are the largest group, about 17; agent readiness and lane start or stop about 15. Both Windows failures on Nov 11 stopped in corpus steps (`corpus-sync-init` at "known-hosts-invalid" and `corpus-github-host` at `CORPUS_KEY_UNUSABLE`). In the green Windows run, the nine corpus steps took 149 s of 532 s of setup steps, and `host-install-rerun` another 136 s. Sources: the orchestration reports `install-rethink-20261111/00-overview.md` and `02-install-time.md`.

**Setup has never finished in a test.** The host step order ends with the publication steps and then `setupFinalCheckSteps` (`packages/cli/src/setup-command.ts:112-114`). `host-stage-publication-marker` asks a person to "Promote ... in Corpus Inbox" (`packages/cli/src/setup-publication.ts:16-25`), `host-publication-marker` waits up to 960,000 ms for a scheduled push (`setup-publication.ts:8,27-63`), and `setup-browser-confirmation` throws `HumanStepRequired` unless a person answers "Did you verify all browser checks?" (`packages/cli/src/setup-final-check.ts:96-115`). The harness accepts exit 3 at the promotion step and prints "Final setup check skipped" (`packages/journeys/support/install-macos.mts:102-109`); the Windows harness reuses the same function. The receipt end marker is written only on exit 0 (`setup-command.ts:180`), so each test uninstall reports an unfinished setup run (`packages/cli/src/uninstall-receipt.ts:78`).

**How corpus reads and writes travel today.** A member's MCP sends writes to its connector's relay socket (`packages/mcp/src/forward/route.ts:84-107`), up the uplink to the sidecar and down to the host's connector, which runs the tool in a fresh child process per call (`packages/connector/src/corpus/mcp-stdio.ts:84-98`). The sidecar's default is 4 corpus relays per leg (`packages/sidecar/src/connector-uplink/server.ts:207`); the local request type is "one write, one attempt" with a 2 MiB request cap (`packages/contract/src/fleet/uplink-wire.ts:572,580-586`). Members read a git snapshot fetched every 5 minutes from GitHub (`packages/cli/src/member-install-snapshot-producer.ts:37`), selected at `packages/mcp/src/read-root.ts:47-59`; the host's MCP reads its authoring folder (`read-root.ts:45`). The web reader in the sidecar reads a pinned snapshot under `paths.corpusRoot` (`packages/sidecar/src/compose.ts:1200-1214`, `packages/sidecar/src/corpus/index.ts:1174-1260`), with freshness from `fetch-status.json` and a git ancestry check (`index.ts:480-510`, `packages/sidecar/src/corpus/git-comparator.ts:25-68`).

**The panel.** Six critique seats from five provider families all returned "reconsider" (`cairn-install-crucible-2026-11-11/30-panel-synthesis.md`). Every seat's strongest argument was to ship the gate on the current design and move the corpus afterwards. The operator overruled that on Nov 11 at about 3:50 PM ET: "We need to cut our losses and just move to the proper solution which was always going to be the host or an S3 bucket or whatever." At about 4:00 PM ET he declined separate ruling-store entries: the spec, the tickets and AGENTS.md are the record.

## Goals / Non-Goals

**Goals:**
- The corpus lives only on the host; nothing about it touches GitHub.
- Setup is four parts that each finish alone, and the whole setup finishes on a test machine with exit 0 and a complete receipt.
- Every install run shows its result and its evidence without another run.
- The recurring families (fixed time limits, hidden causes, other tools' first-run state) stop at a check, not one ticket at a time.
- Cairn installs on a stranger's machine without a GitHub account.

**Non-Goals:**
- An occasional backup copy of the corpus (the operator's own idea, "once an hour or once every couple hours"): after Web V1.
- Letting the person choose where the corpus lives: after Web V1.
- Deleting the `cairn backup` code: after Web V1; about 20 non-backup files import its helpers (for example `packages/cli/src/setup-answer-schema.ts:2`, `setup-tool-process.ts:3`, `host-install-materials.ts:8`, `install-host.ts:19`).
- Migrating the operator's own two machines: they stay on the current build until after the release gate, and the migration is rehearsed on test guests first.
- Rented or hosted test machines: the HTPC and the M1 stay ("I'm fine with keeping the test machine").
- Setup speed work beyond dropping the second host install (caching Cloudflare arguments, hashing once, fewer read-backs).

## How this change amends an unarchived change

The requirements this change replaces live in `beta-onboarding` and `corpus-git-canonical`, which exist only inside the unarchived `cross-machine-control-plane` change; `openspec/specs/` is empty. OpenSpec cannot express a delta against them. Tested on Nov 11 2026 with OpenSpec 1.6.0 in a scratch copy: `openspec validate --strict` accepted a MODIFIED delta for `beta-onboarding`, but `openspec archive` refused it with "beta-onboarding: target spec does not exist; only ADDED requirements are allowed for new specs. MODIFIED and RENAMED operations require an existing spec." A passing validation therefore proves nothing about these deltas.

So the requirements are written as six new capabilities (`host-local-corpus`, `setup-parts`, `uninstall-outcomes`, `install-test-runs`, `outside-command-limits`, `public-release-download`), and each requirement names the earlier text it replaces by file and line. Two consequences:
- Until both changes are archived, the older text stays in `cross-machine-control-plane`; where the two disagree, this change wins, and AGENTS.md says so for the corpus.
- `cross-machine-control-plane` must be archived first. When this change is archived afterwards, the replaced requirements must be struck from `openspec/specs/beta-onboarding` and `openspec/specs/corpus-git-canonical` with REMOVED and MODIFIED deltas written then, against specs that will exist by that point.

The same applies, more lightly, to `openspec/changes/ci-and-codebase-diet/specs/ci-pipeline/spec.md:108,168`, which `install-test-runs` amends.

## Decisions

### 1. The corpus lives in a folder on the host
Corpus init creates the template and conventions file locally and writes the canonical block into config. Every GitHub step goes: `corpus-repository`, `corpus-github-host`, `corpus-snapshot-key` and the two deploy key steps (`packages/cli/src/setup-corpus.ts:67,81-93`), the repository question (`packages/cli/src/setup-questions.ts:70`), the remote checks and push in `packages/cli/src/corpus-init.ts:100-147`, and the commit-and-push job (`packages/cli/src/corpus-sync/`, 28 files, with its 60 s interval at `corpus-sync/launcher-status.ts:5`).

Writing the corpus config before the first host install removes `host-install-rerun`, which exists only because "Corpus init rewrites the host config after the first install starts its services" (`packages/cli/src/setup-host.ts:92-95`).

Alternatives: keep GitHub through the gate (every seat's steelman; rejected by the operator); send each member a copy over the Cairn connection (route B; not for Web V1, and it keeps the snapshot and lease code).

### 2. Members read and write over the Cairn connection; host down means no corpus
Reads take the path writes already take. The operator: "I don't understand why reads and writes couldn't follow the same comms channel or pipeline ... that we're using for the fleet machines to communicate with one another", and on availability, "when the host is down, the host is down. That's on me to fix the fact that my host was down."

The cost is measured, not assumed: the operator's host was in Fedora from 3:28 AM to 12:07 PM ET on Nov 11, about 8.6 hours, and under this decision every member agent has no corpus for such a window (00-overview, "Environment losses"). The 2026-09 topology decision rejected live reads for exactly this availability reason; that reason was argued, not measured, and the operator has now accepted the cost. The named host-unreachable status makes the outage visible instead of looking like an empty corpus.

The forwarded set is 12 tools, not 13 as report 01 says: `CORPUS_MCP_TOOL_NAMES` lists 17 (`packages/contract/src/corpus-mcp-tools.ts:5-23`), four are forwarded writes (`packages/mcp/src/forward/forward-write.ts:24-42`), and `cockpit_handoff` writes a local pickup file and "does NOT touch the durable AIDB corpus" (`packages/corpus-core/src/register-tools.ts:947-960`), so it stays local.

### 3. Reads go through one long-lived helper process on the host (measured)
Task 6.1 is done (CAI-3897 comment, Nov 11 2026). Medians of 20 on the operator's host with the real corpus (3,525 documents):
- A fresh MCP child per call, today's relay shape (`mcp-stdio.ts:84-98`): search 6,676 ms, get 4,922 ms. Process start is only 160 to 220 ms of that.
- One long-lived MCP process: search 3,294 ms and get 1,297 ms with calls 4 s apart; back to back, get 3 ms.
- Network from the operator's member Mac to the host: about 39 ms.

The cost is corpus work, not process start. `loadCorpus` reparses every document when its 3 s cache expires (`packages/corpus-core/src/corpus.ts:433`), and the vector index is keyed on that parse (`hybrid.ts:48`), so it is rebuilt too. So reads go through one long-lived helper process (the existing `server.mjs` over stdio), not a child per call and not inside the connector, where seconds of search work would share an event loop with the uplink and heartbeats. The timed cache becomes invalidation on change (task 7.9), which also speeds the host's own reads. Expected after both: about 45 ms per get and 1.5 to 3.5 s per search from a member.

Reply sizes: the largest get reply was 265,168 bytes; the largest search reply 15,026 bytes at the default limit and 63,409 at limit 100. Nothing in the relay caps a reply today; the only ceiling is the socket default of 100 MiB. The read reply cap is 1 MiB, about four times the largest measured reply, with a named refusal above it. A fifth concurrent relayed call from one machine is refused at once, not queued (`packages/sidecar/src/connector-uplink/server.ts:207`), so reads get their own in-flight limit and never use up the write limit of 4. The request type today carries one write (`uplink-wire.ts:580-586`); reads need their own request and reply pair.

Task 7.9 uses a metadata check every 3 seconds instead of a file watch. On a generated 3,525-document corpus, the metadata walk took 203 ms median on the Windows host and 40 ms on the Mac (20 runs each). Unchanged fingerprints retain parsed documents and indexes; writes in the reading process invalidate immediately. Snapshot health keeps a separate 3 second expiry using the same interval constant. The watch was not built because its lifecycle and event timing on three platforms cost more complexity than saving this walk justified. Revisit a watch that lets reads skip the walk if host read latency is reported as a problem or the corpus grows to roughly ten times this size.

### 4. The web reader reads the host's folder directly (recommended)
The choice is between two sources.

**Keep local git, with a commit after each write.** The host keeps a snapshot producer fetching from its own authoring repository, which the producer already supports as a local path (`packages/corpus-snapshot/install.mts:177-185`). The sidecar reader stays as built, with pinned snapshots, leases (`packages/sidecar/src/corpus/index.ts:1231-1257`) and commit-based freshness (`index.ts:480-510`). Costs:
- A new commit step in the write path, with a new partial-success case (the write landed, the commit failed) that needs its own recovery.
- git on Windows in the write path, the area where report 01 places CAI-3727's index lock (inference from a branch name).
- One scheduled task and the lease and cleanup code stay on the host. That code family left 275 snapshots (32 GB) and 1,468 lease files on the operator's member Mac (report 01, section 2).

**Read the folder directly.** The host's MCP already does this (`packages/mcp/src/read-root.ts:45`) and already reports its source as "none (authoring tree)" instead of a commit (`packages/corpus-core/src/register-tools.ts:151-152`). Corpus writes replace files by rename (`packages/corpus-core/src/stage-live.ts:51`, `packages/corpus-core/src/inbox-publisher.ts:172`), so a single document read is never half-written. Costs:
- A rewrite of the reader's snapshot pinning and lease code (`index.ts:1174-1260`) and its freshness logic, and a contract change, since `corpus.document` carries a snapshot commit and two freshness axes (`openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md:46-62`).
- No point-in-time view: a listing paged across a write can mix before and after.
- Cairn keeps no history of the corpus. The folder's existing `.git` is left alone, and the user may commit it themselves.

**Recommendation: read the folder directly.** It adds no code to the write path, removes the last scheduled task and the lease store from the host, and matches what the host's own agents already see. The lost history is consistent with backup being the user's job. Task 5.7 carries this as `judgment`, so the lane's approach gate can still overturn it; if it does, the 5.7 PR rewrites the web reader requirement in `host-local-corpus` and the tasks that depend on it (5.8, 5.9, 7.8).

### 5. Backup is the user's job; the code stays for now
Setup itself registers nothing for backup today. The host install registers a backup service for each job file left by a manual `cairn backup init` (`packages/cli/src/host-install-services.ts:38-48`), and that registration stops. The restore drill gate (`beta-onboarding/spec.md:120`) and the backup requirement (`corpus-git-canonical/spec.md:158-167`) are replaced. Deleting `packages/cli/src/backup/` waits, because non-backup code imports its helpers (Non-Goals).

### 6. Setup is four parts with completion records
The parts and today's steps:
- **install**: prerequisites, `pinnedNodeStep`, tool installs (`tool-*`), the host or member install, corpus init on the host.
- **connect**: the Cloudflare flow steps and `host-reachability`.
- **agents**: `setup-mcp-claude` and `setup-mcp-codex` (`packages/cli/src/setup-mcp.ts:120`).
- **check**: the plane agents probe, then the browser confirmation, both outside setup's run (decision 7). `--machine-only` runs the probe alone for install test runs.

Each part writes a completion record in machine state. `cairn setup` keeps one question pass and runs the parts in order. The gateway readiness steps (Docker, the WSL holder) stay with the part that needs them; only the agent sign-in steps leave (decision 8). Cloudflare stays automated ("Cloudflare is the one thing I feel like has been pretty simple"). The spec fixes the command names; the exact record format is settled in task 4.1 (`judgment`).

### 7. Setup ends at the last machine check
`host-stage-publication-marker`, `host-publication-marker` and `setup-corpus-publication-marker` are removed. The last of these only reads what `readMarker` returns from the publication check (`setup-publication.ts:65-70`, `setup-final-check.ts:81-94`). `setup-plane-agents` (`setup-final-check.ts:57-79`) becomes the last step. `setup-complete` no longer waits on a person's confirmation (`setup-final-check.ts:117-124`). Inference, unverified: `setup-plane-agents` needs no Access session on a test machine; task 3.1 must confirm this on a real run, because if it does need one the harness still cannot finish.

Task 4.2 then moves `setup-plane-agents` out of setup into `cairn setup check`, because it starts real agents and sign-in leaves setup (decision 8). Setup ends at `setup-complete` after MCP registration. The install test runs keep the probe through `cairn setup check --machine-only`, once after install and once after reinstall.

The member check `member-publication-marker` parses "read root: snapshot" and a snapshot commit from the reply (`packages/cli/src/setup-member-marker.ts:8-11`), so it breaks once members stop reading snapshots. A host without a marker sends a join payload without one, and the member check already skips in that case (`setup-member-marker.ts:20-24`). Task 7.5 replaces it with one live read through the host.

### 8. Agent sign-in moves to lane start
The `readiness-claude` and `readiness-codex` steps run the CLI's status command and start its login inside setup (`packages/cli/src/setup-readiness.ts:18-37,51-78`). They move to lane start, where the failure can be acted on, with a named error. The Windows OpenSSH readiness step stays for now; whether anything still needs it once the corpus SSH steps are gone is not checked (open question).

### 9. The uninstall check, and legacy removal for one release
The harness compares byte-exact inventories (`packages/journeys/support/install-macos.mts:187-196,270-271`; inventory helpers in `install-inventory.mts`). It becomes three named checks. The planted SSH file and known documents the harness writes into the host's corpus folder after setup are compared by hash; a shell profile passes when every line present before install is still there, unchanged and in order, since setup may add lines. Uninstall keeps the legacy removal code for one release: `uninstall-snapshot-job.ts`, `uninstall-deploy-keys.ts`, `uninstall-known-hosts.ts`, `uninstall-producer-keys.ts`, the corpus sync routing in `uninstall-services.ts:38-50`, and the snapshot producer branch in `uninstall-plan.ts:640`. That code is first isolated so it imports nothing from `corpus-sync/` or `packages/corpus-snapshot`, which this change deletes.

### 10. Install runs get their own workflow
The install jobs run inside `.github/workflows/nightly.yml` under the workflow-wide `concurrency: group: nightly` (`nightly.yml:30-32`): `macos-guest` (`:552`), `windows-guest-reset` (`:604`) and `windows-install` (`:639`). They already have per-machine groups (`replica-machines` at `:558-559`, `replica-windows` at `:609-610,644-645`). Only the Mac guest uploads an artifact (`:595-599`). The new workflow keeps the per-machine groups, drops the shared one, accepts a branch, and uploads a bundle on both systems. "Never a required check" keeps it out of `ci-result` and `ci/targets.json`. No GitHub-hosted runner is used, as `scripts/ci-runner-workflows.test.mts` enforces.

### 11. One wrapper and one lint rule for outside commands
The house pattern is a choke point plus a counted-allowance lint (AGENTS.md, CAI-3059 and CAI-3146). Examples of today's literal limits: `GIT_COMMAND_TIMEOUT_MILLISECONDS = 5_000` (`packages/sidecar/src/corpus/git-comparator.ts:5`) and a 60 s member marker timer (`setup-member-marker.ts:32`). A seat's regex count in `packages/cli/src` found about 42 named time constants, 22 inline `timeout:` options and 276 bindingless catches; that is an estimate, not a parser count.

Setup hides arbitrary error text on purpose, because it may contain credentials (`packages/cli/src/setup-types.ts:15-19`, used at `setup-runner.ts:147`). So the setup log redacts credentials, and the public reason stays short. The wrapper is built after the big deletions, so no code about to be deleted gets migrated.

### 12. Cairn is fetched from a public archive
Today `build-archive.yml` publishes each build's archive and checksum as a prerelease on the private repository (`.github/workflows/build-archive.yml:66-83`). The bootstrap finds and signs in to the GitHub CLI (`scripts/bootstrap-tools.mts:73-82`) and fetches with `gh release view` and `gh release download` (`scripts/bootstrap-checkout.mts:130-148`). The Windows harness downloads a zipball with a token (`packages/journeys/support/install-windows.mts:224-236`). The operator accepted a hosted release page with the source kept private ("Okay good on the hosted release page"). Where the archive is hosted (a public repository that holds only release assets, or object storage behind Cloudflare) is left to task 10.1 (`judgment`).

### 13. AGENTS.md records the two approved items and the corpus pointer
Two short paragraphs: the corpus pointer, and the two approved items (E and F), to which no CAI-3446 hold applied. The held-work paragraph's heading and opening move to the past tense, and two sentences mark the CAI-3446 hold and the conditions that waited on it as ended; the Web V1 freeze text is unchanged.

## Risks / Trade-offs

- [Members lose the corpus whenever the host is unreachable, 8.6 hours on Nov 11] → the named host-unreachable status; the operator accepted the cost; a backup copy is deferred, not rejected.
- [The corpus change lands during the freeze and replaces about 20,000 lines with new code close to the gate] → host side first, member side after a measurement, each task one PR; the operator's fleet stays on the old build until after the gate.
- [The host folder becomes the only copy, so one wrong removal loses it for good] → the planted corpus folder with known hashes in every test run; the old-member cleanup refuses when its path overlaps the authoring folder.
- [Machines installed by today's build keep old tasks if the removal code is deleted too early] → legacy removal kept for one release and proven by an old-install, new-uninstall run.
- [Loosening the uninstall check hides a wrong deletion] → the "planted files unchanged" check is the half that stays strict.
- [Reads over the relay are slow, or a reply is too large] → the 6.1 measurement before 7.1; a named refusal over the cap.
- [The web reader shows a listing that mixes before and after a write] → each page carries its read time; a document read is whole.
- [The lint rule's allowance counts drift] → the windows-hide pattern: a count that no longer matches fails.

## Migration Plan

1. Build and prove on test guests: host side first, then members, then the old-install, new-uninstall run.
2. Rehearse the operator's migration on a guest (steps from report 01, section 6). Install the old build, write documents, confirm nothing is pending to push, back up the authoring folder, `_inbox` and the corpus write-lock database with a hash manifest, uninstall, install the new build pointed at the kept folder, and compare the manifest. Host setup refuses a folder it did not create, so this needs an adopt-an-existing-folder path that no task here builds; it is planned with the migration after the gate.
3. After the release gate, run the same steps on the operator's host and member Mac. The GitHub corpus repository stays as a frozen archive until the operator decides otherwise.
4. Rollback: reinstall the previous release. Its corpus repository is unchanged, because this change never writes to it.

## Open Questions

- Is the release gate machine a host only, or does it include a member? This sets whether group 7 is on the gate path.
- Does `setup-plane-agents` need an Access session on a test machine? (decision 7)
- Warm search has a floor near 1.5 s with the corpus cached that nobody has profiled (CAI-3897: in-process timing could not run on the release build).
- Where the public archive is hosted: settled by task 10.1.
- Does anything still need Windows OpenSSH once the corpus SSH steps are gone? (decision 8)

**For the operator: where this change says more or less than the Nov 11 rulings.** One line each; confirm or correct.

More than he decided:
- Agent sign-in checks move from setup to lane start (setup-parts, 9.1, 9.2); this follows from splitting setup, not from a ruling on lane start.
- 5.10 stops the host install registering a backup service for a manual `cairn backup init` job; the backup code itself stays until after Web V1.
- The outside-command wrapper (8.1 to 8.3) goes beyond the one lint rule he approved; it rests on "stop the bug families at the source".
- Known corpus documents are written after setup and hashed after uninstall, checking that the host's only copy survives; his bar names files planted before install.
- The read path details (one long-lived helper, a 1 MiB reply cap, a separate read limit) come from the CAI-3897 measurement, not from him.
- 7.9 edits `hybrid.ts`; this change treats it as a cache change outside `corpus-hold-v1`.
- The GitHub corpus repository stays as a frozen archive after his migration, and adopting an existing folder for that migration is left to after-gate work.

Less than he decided:
- Rebuilding the guest image when Defender reports drift: the evidence bundle records Defender status, but no task rebuilds on drift.
- Whether the gate machine is a host only or includes a member is still open (above).
