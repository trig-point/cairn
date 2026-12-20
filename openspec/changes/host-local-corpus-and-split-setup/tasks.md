# Tasks

Each task is one pull request, or a SPIKE or OPS item with no PR whose Done condition is stated on it. Group headings are containers, never tickets. Each task's blockers, complexity class and gate are in the Keel block at the end of this file. Every gate is `none`, because mutation testing is paused until Web V1 ships (operator ruling), so there is no gate span. The `properties:` line is paused for the same reason. Each PR task has a `Files:` line, and every task has a `tests:` line that names behaviours. A task that changes a contract message also changes, in the same PR, every consumer the typecheck flags, so each PR builds alone; the later web tasks (5.6, 5.8) change what the screen shows. A `Files:` line names the main files, not every importer: a task deletes a file only once nothing it keeps imports it, and updates `scripts/windows-hide-allowances.json` and `scripts/powershell-choke-point-allowances.json` when its launch counts change.

**Shape of the graph.** Work: 42 spec tasks (26 standard, 12 judgment, 4 mechanical); 23 are done, so 19 remain. The remaining tasks are 20 tickets because 5.7 is split into two PRs. Counting those PRs separately, remaining span is 6: 5.7a, 5.7b, 5.9, 5.12, 7.8, 11.1 (CAI-3913, CAI-3937, CAI-3943, CAI-3947, CAI-3950, CAI-3956). Remaining-work parallelism is about 3.3. This is dependency readiness, not a decision on what follows the operator's gate run.

**Ready set now:** 5.4 (CAI-3912), 5.7a (CAI-3913) and 10.2 (CAI-3925) are in flight; 7.5 (CAI-3941) has no unfinished task blockers and can start. CAI-3937 is the second half of 5.7 and waits for CAI-3913. Task 10.4 (CAI-3945) can be drafted now against merged behavior, but merges only after its recorded blockers. Readiness does not grant an allowlist entry or lane start.

**Filed tickets.** All 42 spec tasks are ticketed, with 3.1/3.2 sharing CAI-3899 and 5.7 split across CAI-3913 and CAI-3937. The 16 remaining unowned tasks were filed as CAI-3941 through CAI-3956; each task below names its key. Section 8 and cleanup tasks remain filed regardless of the pending operator gate-scope decision. On the operator's word to start the decided work, eight tasks were filed on Nov 11 2026: 1.1 is CAI-3895, 1.2 is CAI-3898 (blocked by CAI-3895), 2.1 is CAI-3896 (which also fixes the Windows key baseline taken after install), 3.1 is CAI-3899, 5.3 is CAI-3900, 5.10 is CAI-3901, 6.1 is CAI-3897 and 9.1 is CAI-3902. Where a filed ticket and this file disagree, the ticket wins. "The harness requires setup exit 0" is in neither CAI-3895 nor CAI-3898; it stays with setup's ending as 3.2.

**Holds and the freeze.** Every ticket from this change is outside the approved projects of the Web V1 freeze, so each needs a `scripts/lane-allowlist.json` entry with reason `operator-request` (the operator's Nov 11 2026 decision). On Nov 11 2026 the operator approved item E (1.1, 1.2, 5.12) and item F's lint rule (8.4). CAI-3446 has been Done since Oct 31 2026, so no CAI-3446 hold applies to any task here; the other install harness tasks (2.1, 3.2, 5.11, 10.3) need only their allowlist entries. Task 7.9 changes how the corpus cache is cleared, not search results, so it is not corpus recall work under the `corpus-hold-v1` ruling.

**Size.** The split line is about 800 hand-written changed lines. A pure deletion of one package's files is one task. Every deleted test carries step 0's evidence under `Validity outcomes:` (the removed symbol and this change).

## 1. Install runs in their own workflow (item E)

- [x] 1.1 Install runs move to their own workflow, with one queue per test machine, startable from a branch and never a required check (CAI-3895, #1808; GitHub keeps one waiting run per machine queue, so a newer dispatch from any branch replaces a waiting one)
  Files: `.github/workflows/install-runs.yml` (new); `.github/workflows/nightly.yml` (the `macos-guest`, `windows-guest-reset` and `windows-install` jobs, the workflow-wide `nightly` group at :30-32, and the retained-path lists at :45-58); `scripts/ci-runner-workflows.test.mts` if it needs the new file listed.
  tests: a hand start on an unmerged branch runs only the install jobs for that commit; a Windows run does not wait behind the nightly's package suites; the workflow appears in no required check and not in `ci/targets.json`; the no-GitHub-hosted-runner test covers the new file; the nightly still starts the install runs for main.
- [x] 1.2 Every install run uploads an evidence bundle on both systems, pass or fail (CAI-3898, #1816)
  Files: `.github/workflows/install-runs.yml`; `packages/journeys/support/install-windows.mts`, `install-macos.mts`, `install-macos-host-guest.mts`.
  tests: a failed Windows run's artifacts hold the guest's bootstrap and setup logs, service and task state, the process list, the Defender status read at job start and per-step times; a piece that could not be collected is named in the bundle's index with the reason, never silently missing; a passing run uploads the same bundle.

## 2. The uninstall check (item C)

- [x] 2.1 The harness's uninstall check becomes three named checks, with known documents written into the host's corpus folder after setup and compared by hash after uninstall (CAI-3896, #1809; it also fixes the Windows key baseline taken after install)
  Files: `packages/journeys/support/install-inventory.mts`, `install-macos.mts` (:187-196, :270-271), `install-windows.mts`, `packages/journeys/test/install-inventory.test.mts`; the retained-path lists moved by 1.1.
  tests: one changed byte in the planted SSH file or a known corpus document fails "planted files unchanged" with both hashes; a shell profile with a line added passes, and one with a line from before install changed, removed or moved fails, naming the line; a Cairn scheduled task still registered fails "nothing running"; a recorded key that uninstall neither removed nor named fails "credentials"; a leftover Cairn log passes all three checks and is listed in the evidence.

## 3. Setup finishes without a person (item B, its ending)

- [x] 3.1 Setup exits 0 and writes its receipt end marker; marker promotion, the publication wait and the browser question leave setup (CAI-3899, #1813; 4.2 moves the plane agents probe to explicit check)
  Files: `packages/cli/src/setup-command.ts` (:112-114, `withPublicationMarker`), `setup-publication.ts` and `setup-publication-runtime.ts` (deleted), `setup-final-check.ts`, `setup-final-types.ts`, `setup-join.ts`; tests under `packages/cli/test` (`setup-command-flows.test.mts`, the final-check and publication tests).
  tests: a host run from an answers file exits 0 and the receipt holds its end marker; the host order holds no `host-stage-publication-marker`, `host-publication-marker` or `setup-corpus-publication-marker`; a join line carries no marker and member setup skips its marker check; an uninstall after setup reports no unfinished setup run.
- [x] 3.2 The install harness requires setup exit 0 on both systems (CAI-3899, covered by #1813 with 3.1; no separate ticket)
  Files: `packages/journeys/support/install-macos.mts:102-113` and its test.
  tests: exit 3 fails the run, naming the step and its instruction; exit 0 passes.

## 4. Setup split into parts (item B)

- [x] 4.1 Setup becomes four parts, each runnable with `cairn setup <part>` and each recording that it finished (CAI-3910, #1832; check is reserved until 4.2)
  Files: `packages/cli/src/setup-command.ts`, `setup-runner.ts`, `setup-types.ts`, a new `setup-parts.ts`; tests under `packages/cli/test`.
  tests: `cairn setup install` alone finishes and records `install`; `cairn setup agents` before `install` refuses naming `install` and changes nothing; `cairn setup` asks once and runs install, connect and agents in order; a rerun skips finished steps; an unreadable completion record is refused by name, never read as finished.
- [x] 4.2 `cairn setup check` runs the plane agents probe and then opens the web app for the person's confirmation, outside setup's run (CAI-3918, #1841, 98b86add4)
  The probe leaves plain setup and the agents part; both end at setup-complete after MCP registration, with the receipt end marker and exit 0. The same PR keeps the probe in both guest harnesses through an unattended check form without the browser question. APPROACH to ORCH first, including that form and confirmation storage. This ruling follows a source read; confirm on a real run that plain setup starts no agent.
  Files: `packages/cli/src/setup-command.ts`, `setup-parts.ts`, `setup-final-check.ts`, `setup-final-runtime.ts`, `dashboard-browser.ts`, `install-host.ts`, a new `setup-check.ts`; `packages/journeys/support/install-macos.mts`, `install-macos-host-guest.mts`, `install-windows.mts` and affected existing tests.
  tests: a confirmed check records its time; an absent confirmation is not run, and an unattended probe never records human confirmation; setup's exit status and receipt do not change when check runs or fails; plain setup starts no agent; both guests retain unattended probe coverage with its failure failing the run and its output in evidence; the probe needs no Access session. Replace today's one-line check refusal and exit 1; install replaces the old tunnel flag/checklist instruction with `cairn setup connect`; plain setup prints `next: cairn setup check` only once check works.

## 5. Corpus on the host: host side (items A and D)

- [x] 5.1a Corpus init can create the corpus locally with no remote, and the write guard accepts that config (CAI-3916, #1831, 96221b6f6; first PR of the original 5.1)
  Files: `packages/cli/src/corpus-init.ts`, `corpus-preflight.ts`, `corpus-pending.ts`, `packages/corpus-core/src/corpus-write-guard.ts` and their existing tests. This is additive: the remote path remains reachable and host setup stays unchanged until 5.1b.
  tests: local init writes the template, ownership record and canonical config without a remote or network, SSH-key, deploy-key or known_hosts writes; rerunning changes nothing; a foreign non-empty folder is refused; older ownership records remain readable; the write guard accepts the remote-free config while retaining identity and path checks; a real scratch CLI init followed by an MCP write succeeds; the existing remote path still works.
- [x] 5.1b Host setup uses local corpus init and drops every GitHub corpus step and the repository question; uninstall keeps the ownership record and write-lock database whenever it keeps the local corpus folder (CAI-3909, #1844, 6c84cb5c5; second PR of the original 5.1)
  Files: `packages/cli/src/setup-corpus.ts`, `setup-corpus-github.ts`, `setup-corpus-keys.ts`, `setup-corpus-known-hosts.ts`, `setup-host-corpus.ts`, `corpus-init.ts` (the remote path is deleted here), `corpus-git.ts`, `corpus-remote.ts`, `deploy-key-record.ts`, `known-hosts-record.ts`, `setup-questions.ts:70`, `setup-answer-schema.ts`, `host-install-config.ts`, `install-host.ts` and `host-install-materials.ts` (the host corpus key), `corpus-preflight.ts`, `corpus-pending.ts`, `setup-answers.ts` and `setup-join.ts`. Reuse 5.1a's local init and remote-free config. Files that member setup still imports (`setup-corpus.ts`, `setup-corpus-github.ts`, `setup-corpus-known-hosts.ts`, `deploy-key-record.ts`, `known-hosts-record.ts`) lose only their host use here; 7.6 deletes them.
  tests: a clean host setup makes no GitHub call and writes no SSH key or known_hosts line; a saved answers file that still names a corpus repository loads, and the value is ignored with a notice; the remote corpus-init path is removed after local init has landed.
- [x] 5.2 The corpus config is written before the first host install, and `host-install-rerun` goes (CAI-3911, #1859, 0a0813f7c)
  Files: `packages/cli/src/setup-host.ts:92-95`, `setup-command.ts:113`, `setup-host-corpus.ts`, `host-install-config.ts`.
  tests: the host order runs `host-install` once; the connector that install starts reads the corpus block; a setup rerun skips the install.
- [x] 5.3 Removal of the old sync task, snapshot task, keys and known_hosts lines moves into one legacy module that imports nothing this change deletes (CAI-3900, #1811)
  Files: `packages/cli/src/uninstall-snapshot-job.ts`, `uninstall-deploy-keys.ts`, `uninstall-known-hosts.ts`, `uninstall-producer-keys.ts`, `uninstall-services.ts:38-50`, `uninstall-plan.ts:640`, `uninstall-off-machine.ts`, `uninstall-receipt.ts`, `uninstall.ts` (its `corpus-sync/` imports), `uninstall-layout.ts`, a new `uninstall-legacy-corpus.ts`. The legacy module owns the record parsing it needs from `deploy-key-record.ts`, `known-hosts-record.ts`, `corpus-git.ts` and `setup-corpus-github.ts`, and the `corpus-sync/` and snapshot producer helpers uninstall uses, so later deletions cannot break uninstall.
  tests: an install record from the previous release with a sync task and a snapshot task removes both; a recorded deploy key with the GitHub CLI signed out is named with where to delete it, and uninstall continues; a record with no legacy entries does nothing and says nothing about them.
- [x] 5.4 The commit-and-push job is deleted from the CLI, with the `corpus-sync-init` setup step (CAI-3912, #1864, 703017f0d)
  Files: `packages/cli/src/corpus-sync/` (28 files) and its tests, `setup-host-sync.ts`, `setup-host-corpus.ts`, `install-host.ts`, `bin.ts` (the sync command), `corpus-preflight.ts`, `setup-command.ts`.
  tests: the host order has no `corpus-sync-init`; the 5.3 legacy removal tests still pass after the deletion.
- [x] 5.5 Corpus sync status leaves the wire: contract, host service, connector and sidecar (CAI-3942, #1876)
  Files: `packages/contract/src/corpus-sync.ts`, `message-table.ts`, `generated/`, `config.ts` and `install-config.ts` sync keys; `packages/host-service/src/corpus-sync-job.ts`, `windows-run-job.ts`; `packages/connector/src/corpus/sync-reporter.ts`, `uplink/socket.ts`, `connector.ts`; `packages/sidecar/src/corpus-sync/`, `feed/consumer.ts`, `router/launch-status-version.ts`, `connector-uplink/server.ts`, `compose.ts`.
  tests: a feed from an older connector that still sends sync status is handled by name (accepted and ignored, or refused), never crashes the feed; the message table has no sync message; a config file that still carries the sync keys loads.
- [x] 5.6 The web app drops the machine sync label (CAI-3946, #1876; landed with CAI-3942)
  Files: `apps/web/src/shared/components/MachineFeedsStrip.tsx:39-76`, `apps/web/src/shared/fleet/liveMapper.ts`, `model.ts`, `apps/web/test/fleet-live-model.property.test.mts` (the `FLEET_WIRE_MAPPING` totality test, AGENTS.md).
  tests: the machine strip renders with no sync label; the totality test's hand-written list matches the table after the change. Operator check: the fleet screen on a test guest shows each machine without a sync label.
- [x] 5.7 The sidecar's corpus reader reads the host's authoring folder directly, with no snapshot, lease or fetch status; the publication axis stays (CAI-3913, #1861, 355cbcb34; then CAI-3937, #1868, 7fdef6c6d)
  Split: CAI-3913 handles document and status reads with browser protocol 39; child CAI-3937, blocked by CAI-3913, handles listings and removes obsolete web-reader snapshot, lease and freshness code. Both must land before 5.7 is done. Keep the publication endpoint, state/store, collector, reporter and independent write-path checks.
  Files: `packages/sidecar/src/corpus/index.ts`, `corpus/folder.ts`, `git-comparator.ts` (deleted), `compose.ts`, `router/feed-lease.ts`; corpus reply messages and generated consumers in `packages/contract`; required corpus state and listing consumers under `apps/web/src`.
  tests: a read returns the document from the authoring folder with its source and read time; a path under `_inbox/` and a path outside the folder are refused without reading; a foreign node ID is refused before any file access; a read during a write returns the whole old or the whole new document; a missing authoring folder returns `corpus-unavailable` with a reason.
- [x] 5.8 The corpus screen shows the folder source and the read time in place of a commit and freshness (CAI-3944, #1873, 9e2f01c58)
  Files: the corpus reader components and model under `apps/web/src`.
  tests: a document page shows "host folder" and the read time; no commit or fetch state is shown. Operator check: open a document on a test guest's web app.
- [x] 5.9 The host snapshot steps and the host's snapshot producer task leave setup (CAI-3943, #1875, c25b16026)
  Files: `packages/cli/src/setup-host-snapshot.ts` (`corpus-snapshot-schedule` at :270, `corpus-first-fetch` at :295), `setup-host-corpus.ts`, `setup-command.ts`.
  tests: host setup registers no scheduled task for the corpus; the web reader serves a document right after setup.
- [x] 5.10 The host install stops registering backup services, and the backup page says which files to copy (CAI-3901, #1810)
  Files: `packages/cli/src/host-install-services.ts:38-48`, `docs/wiki/install/backup.md`.
  tests: a host install on a machine with a backup job file registers no backup service; the backup page names the authoring folder, `_inbox` and the corpus write-lock database, and says to stop Cairn before copying.
- [x] 5.11 The install harness stops creating a corpus repository per run and stops checking deploy keys (CAI-3914, #1860, 282b4019f)
  Files: `packages/journeys/support/install-run-repository.mts`, `install-macos.mts` (:130-155, the stale-run checks near :320-360), `install-windows.mts:187-200`, `install-macos-host-guest.mts`, the guests' answers files.
  tests: a run creates no GitHub repository; cleanup of a stale run record with no repository passes.
- [ ] 5.12 One install run sets up the previous release and uninstalls it with the new build (CAI-3947)
  Files: `.github/workflows/install-runs.yml`, `packages/journeys/support/install-macos-host-guest.mts`, `install-windows.mts`.
  tests: after the run, no corpus sync or snapshot producer task remains, each recorded key is removed or named, and the three named checks pass.

## 6. Measurement before the member read route (item H)

- [x] 6.1 time corpus search and read through the operator's host, cold and warm, and record the largest reply and the reply size cap (CAI-3897, filed)
  Done when: an AIDB note records, for `aidb_search` and `aidb_get` from the operator's member Mac through the host over the existing relay path and in process on the host, the cold and warm times (median and worst of ten); the largest reply across the 12 corpus read tools on the real corpus; the reply cap the uplink enforces today, from the code and one oversize probe; and a recommendation between in-process corpus-core and one long-lived child, with the reply cap value 7.1 should set.
  tests: none, a measurement with no PR.
  Done Nov 11 2026: results in the CAI-3897 comment and design.md decision 3.

## 7. Corpus on the host: member side (item A)

- [x] 7.1 The contract gains a corpus read request and reply over the uplink, with a 1 MiB reply cap (CAI-3905, #1820)
  Files: `packages/contract/src/fleet/uplink-wire.ts` (uplink frames are hand-parsed here; they do not use a message table or generated validators).
  tests: a read request and its reply round-trip; a 265 KB reply (the largest measured) passes; a reply over 1 MiB is refused by name; a write frame is never accepted as a read.
- [x] 7.2a The host's connector keeps one corpus reader process running, restarts it and reports its health (CAI-3917, #1836, ffc631ef4; first PR of the original 7.2)
  Lifecycle: only the canonical connector starts the reader (`packages/mcp/dist/server.mjs` over stdio). Reuse the official MCP SDK with a child-owning transport; leave `mcp-stdio.ts`, `callPublisherTool` and write settlement unchanged. The reader is ready after MCP initialize. An exit settles its calls as restarting and triggers backoff from 1 s to a 30 s cap; late replies from the old process settle nothing. Three exits within five minutes report failing while restarts continue. Connector stop cancels restarts and waits for the reader and its children to close. This PR adds no read route or protocol-version change; 7.2b connects the route.
  Files: a new supervisor under `packages/connector/src/corpus/`, `packages/connector/src/bin.ts`, `connector.ts`, the heartbeat in `packages/contract/src/fleet/uplink-wire.ts`, `packages/contract/src/message-table.ts` and its generated output, `packages/sidecar/src/connector-uplink/server.ts`, `compose.ts`, `feed/consumer.ts`, `apps/web/src/shared/fleet/model.ts`, `liveMapper.ts` and `shared/components/MachineFeedsStrip.tsx`.
  tests: ten supervisor calls use one initialized process; a noncanonical connector starts none; killing the reader settles its calls, starts a replacement after stepped backoff and permits a later call; repeated exits report restarting or failing in the fleet strip, and disconnect clears the old health; connector stop leaves no child or pending restart. A real scratch-corpus smoke records one PID across ten calls, restart, stop and resident memory at rest.
- [x] 7.2b The host serves relayed corpus reads through that reader, with an independent per-machine read limit and protocol 33 (CAI-3915, #1843, 2889b60c3; second PR of the original 7.2)
  Route: correlate the sidecar's read request and the canonical host's reply under protocol 33, using 7.2a's reader. A read before initialization or during restart gets host-corpus-restarting. Reads have a separate limit of eight in flight per requesting machine; the ninth refuses immediately with read-limit-reached while four writes remain unaffected. Keep current-control-leg authority, reconnect cleanup and the 1 MiB serialized UTF-8 reply cap on each hop. 7.4 adds host-unreachable.
  Files: `packages/contract/src/fleet/uplink-wire.ts` and its parsers and consumers, `packages/connector/src/connector.ts` and its reader integration, `packages/sidecar/src/connector-uplink/server.ts`, `packages/sidecar/src/compose.ts`, and a read router beside `packages/sidecar/src/corpus-write/index.ts`; the chosen hop may also touch `packages/connector/src/actions/executor.ts` and `packages/sidecar/src/connector-uplink/action-dispatcher.ts`.
  tests: relayed search and document reads match local results through one reader; a read before initialization or during restart returns host-corpus-restarting and a later read succeeds; the ninth read refuses while four writes remain unaffected; noncanonical targets, write tools, `cockpit_handoff`, `_inbox` paths and oversized replies are refused by name. Run a real connector, reader and filesystem smoke against a scratch corpus.
- [x] 7.3 A member's Cairn MCP forwards the 12 corpus read tools to the host (CAI-3924, #1849, 0c5a50220)
  Files: `packages/mcp/src/forward/route.ts`, `relay-client.ts`, `packages/mcp/src/read-root.ts`, `packages/connector/src/corpus-relay/listener.ts`, `requester.ts`.
  tests: each of the 12 tools forwards on a member and runs locally on the host; `cockpit_handoff` stays local; a config naming no canonical node keeps the no-corpus state.
- [x] 7.4 Member read tools and the web app show a named host-unreachable status (CAI-3929, #1853, c188dbfc8)
  Files: `packages/mcp/src/forward/relay-client.ts`, `packages/corpus-core/src/errors.ts`, the contract's refusal codes, the fleet and corpus surfaces under `apps/web/src`.
  tests: with the host's connector stopped, a member read returns host-unreachable naming the host; it never returns an empty hit list; the web shows the same status for that member. Operator check: stop the host guest's connector and read from the member.
- [x] 7.5 Member setup checks one live read through the host in place of the snapshot marker check (CAI-3941, #1866, 9778ecd2c)
  Files: `packages/cli/src/setup-member-marker.ts`, `setup-member.ts`.
  tests: member setup passes when the host answers a read; it fails naming host-unreachable when the host does not; no snapshot commit parsing remains.
- [x] 7.6 The member snapshot producer, the member GitHub and snapshot setup steps, and the snapshot read mode are deleted (CAI-3948, #1869, 2397c47a9)
  Files: `packages/cli/src/member-install-snapshot-producer.ts`, `install-member.ts` and `member-install-materials.ts` (they set up the member's GitHub corpus access), `setup-member-github.ts`, `setup-member-snapshot.ts`, `setup-member.ts`, the shared files 5.1b kept for member setup, `packages/mcp/src/read-root.ts:47-59`, the snapshot loading in `packages/corpus-core`.
  tests: the member order has no `member-corpus-host`, `member-corpus-deploy-key` or `member-corpus-snapshot`; member setup registers no scheduled task.
- [ ] 7.7 Member setup and uninstall remove the snapshot folders earlier builds left, name each one, and never touch the host's authoring folder (CAI-3949)
  Files: `packages/cli/src/setup-member.ts`, `uninstall-plan.ts`, a new `member-legacy-snapshots.ts` (or the 5.3 legacy module, if that keeps this PR to one change).
  tests: `snapshots/`, `leases/`, `repo/` and `current` (`current.json` on Windows) under the member's corpus root are removed and each is named; a host corpus folder beside them is unchanged byte for byte; a corpus root that is, contains or sits inside the authoring folder is refused by name with nothing removed; a missing corpus root does nothing and says so.
- [ ] 7.8 The corpus-snapshot package is deleted (CAI-3950)
  Files: `packages/corpus-snapshot/`, workspace and build references, the package's entries in `scripts/windows-hide-allowances.json` and `scripts/powershell-choke-point-allowances.json`, and the AGENTS.md lint scope sentences that name `packages/corpus-snapshot/`.
  Keep `packages/corpus-core/src/corpus-ssh.ts`: the retained publication collector imports it.
  tests: none, a pure package deletion; the 5.3 legacy tests and the 5.12 run guard what uninstall still needs.
- [x] 7.9 The corpus retains parsed caches until metadata changes, checked at most once every 3 seconds (CAI-3908, #1828)
  The reader checks metadata on reads at a 3 second interval, with no folder watch (design.md decision 3). Unchanged fingerprints retain parsed documents and indexes; writes in the reading process invalidate immediately. Snapshot health keeps its separate 3 second expiry.
  Files: `packages/corpus-core/src/corpus.ts`, `corpus-cache.ts`, `hybrid.ts`, and the write and publication paths in `packages/corpus-core`.
  tests: two gets 10 s apart reparse nothing; a write in the reading process is visible immediately; an external edit is seen on the next read eligible for a metadata check; the vector index is rebuilt only after a change.

## 8. One wrapper for outside commands, then the lint rule (item F)

- [ ] 8.1 One wrapper runs outside commands with the two-value limit policy and writes the setup log; setup's tool installs use it (CAI-3951)
  Files: a new `packages/cli/src/outside-command.ts`, `setup-tool-process.ts`, `setup-tool-runtime.ts`, `setup-tool-install.ts`, `setup-tool-windows-process.ts`, `setup-runner.ts` (prints the log path on failure), `setup-types.ts`.
  tests: a local tool stopped at the hang ceiling names the tool, the limit and the elapsed time; a network call is retried until the step deadline and no longer; the log line holds tool, arguments, elapsed time, limit, exit code and stderr tail, with a token redacted; a failure prints the log's path.
- [ ] 8.2 The remaining setup steps run outside commands through the wrapper (CAI-3952)
  Files: `packages/cli/src/setup-host-runtime.ts`, `setup-gateway-runtime.ts`, `setup-readiness-runtime.ts`, `setup-mcp.ts`, `setup/cloudflare-*.ts`, `setup-member-runtime.ts`, `install-host.ts`, `host-install-*.ts`.
  tests: a slow command finishes under the ceiling and is logged with its time; a hung one stops at the ceiling; each failure's cause is in the log.
- [ ] 8.3 Uninstall runs outside commands through the wrapper (CAI-3953)
  Files: `packages/cli/src/uninstall-*.ts`.
  tests: a hung `launchctl` or `schtasks` call stops at the ceiling and names the task; uninstall's log holds every command it ran.
- [ ] 8.4 A lint rule with counted allowances rejects new literal time limits and catch blocks that drop the cause in setup and uninstall code (CAI-3954)
  Files: a new rule under `eslint-rules/`, a new allowance file under `scripts/`, fixtures under `scripts/__eslint_rule_fixtures__/`, the repository ESLint config, a rule test beside `scripts/windows-hide-child-process-rule.test.mts`.
  tests: one rejected fixture (`timeout: 5_000` in a setup file) and one accepted fixture (a call through the wrapper), in memory; one real check that the repository config switches the rule on; a count above or below a file's recorded count fails.

## 9. Agent sign-in checks at lane start (item B)

- [x] 9.1 Lane start refuses with a named error when the selected agent is not signed in or has not finished its first run (CAI-3902, #1814)
  Files: `packages/connector/src/actions/executor.ts` (the spawn path), the sign-in probe moved from `packages/cli/src/setup-readiness.ts:18-37` into a module both can use, a refusal code in `packages/contract`, the lane start error display under `apps/web/src`.
  tests: a Codex lane on a machine where Codex reports "Not logged in" is refused naming Codex, the machine and the sign-in command, and leaves no pane; a signed-in agent starts as before; unreadable status output is refused as unknown and never starts the lane; a lane launched through the model gateway is not checked.
- [x] 9.2 Setup stops checking and starting agent sign-in (CAI-3919, #1857, 4b5578707)
  Files: `packages/cli/src/setup-readiness.ts`, `setup-readiness-runtime.ts`, `setup-readiness-spec.ts`, `setup-command.ts`, `setup-host.ts:40`, `setup-member.ts:42` and affected existing tests.
  tests: setup on a machine where Codex is signed out finishes with exit 0 and its receipt end marker without starting an agent; tool installation and MCP registration stay; OpenSSH, Docker and WSL holder readiness still run where required; gateway authentication and 9.1's named lane-start refusal stay unchanged. Task 4.2 first moves the real-agent probe to explicit check.

## 10. Fetching Cairn from a public archive (item G)

- [x] 10.1 Each build's archive and checksum are published at a public URL that needs no sign-in, with the source kept private (CAI-3921, #1846, 24fedaebb)
  Files: `.github/workflows/build-archive.yml` (:66-83), `scripts/build-archive.mts`.
  tests: one real fetch of the published archive and checksum with no credentials succeeds; the source repository's visibility is unchanged.
- [ ] 10.2 The bootstrap downloads Cairn by URL, checks its checksum, and needs no GitHub CLI or sign-in (CAI-3925)
  Files: `scripts/bootstrap-tools.mts:73-82`, `scripts/bootstrap-checkout.mts:117-160`, `install.sh`, `install.ps1`, `packages/cli/src/setup-prerequisites.ts:29`, `scripts/bootstrap-*.test.mts`.
  tests: a checksum mismatch stops before unpacking, naming both values; a machine without the GitHub CLI completes the bootstrap; the prerequisite list no longer names the GitHub CLI.
- [ ] 10.3 The install harness fetches Cairn from the public URL on both systems (CAI-3955)
  Files: `packages/journeys/support/install-windows.mts:224-236`, `install-macos-host-guest.mts` (the token copy near :380), `.github/workflows/install-runs.yml`.
  tests: a run carries no GitHub token into the guest.
- [ ] 10.4 The install docs describe the four parts, the corpus on the host, backup as the user's job and the public download (CAI-3945)
  Split: CAI-3960 handles setup in parts, the host corpus, member reads and user-owned backups; child CAI-3962, blocked by CAI-3960 and CAI-3925, handles the public download and checksum. CAI-3945 is the container and is never worked directly. Both children must land before 10.4 is done.
  Files: `docs/wiki/install/*.md`, `docs/wiki/onboarding.md`, `scripts/install-guide-commands.test.mts`.
  tests: the install guide command test passes on every new command; no page tells a person to create a GitHub repository or deploy key.

## 11. The public docs, followed literally

- [ ] 11.1 an agent follows the public install docs literally on clean test guests, one host and one member, and records every deviation (CAI-3956)
  Done when: the run's evidence bundle and a list of every place the docs and the product disagreed are recorded in AIDB, and each deviation has a merged docs fix or a ticket.
  tests: none, an operations run with no PR.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["3.1"], "complexity": "mechanical", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1a", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1b", "ticket": null, "noPr": null, "dependsOn": ["3.1", "5.3", "5.1a"], "complexity": "standard", "gate": "none" },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["5.1b"], "complexity": "standard", "gate": "none" },
    { "task": "5.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": null, "noPr": null, "dependsOn": ["5.1b", "5.3"], "complexity": "standard", "gate": "none" },
    { "task": "5.5", "ticket": null, "noPr": null, "dependsOn": ["5.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.6", "ticket": null, "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none" },
    { "task": "5.7", "ticket": null, "noPr": null, "dependsOn": ["5.1b"], "complexity": "judgment", "gate": "none" },
    { "task": "5.8", "ticket": null, "noPr": null, "dependsOn": ["5.7"], "complexity": "standard", "gate": "none" },
    { "task": "5.9", "ticket": null, "noPr": null, "dependsOn": ["5.2", "5.7"], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "5.11", "ticket": null, "noPr": null, "dependsOn": ["5.1b"], "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-3947", "noPr": null, "dependsOn": ["1.1", "2.1", "5.3", "5.4", "5.9"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.1", "ticket": null, "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none" },
    { "task": "7.2a", "ticket": null, "noPr": null, "dependsOn": ["7.1", "7.9"], "complexity": "judgment", "gate": "none" },
    { "task": "7.2b", "ticket": null, "noPr": null, "dependsOn": ["7.1", "7.9", "7.2a"], "complexity": "judgment", "gate": "none" },
    { "task": "7.3", "ticket": null, "noPr": null, "dependsOn": ["7.1", "7.2b"], "complexity": "standard", "gate": "none" },
    { "task": "7.4", "ticket": null, "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "7.5", "ticket": null, "noPr": null, "dependsOn": ["3.1", "7.2b", "7.3", "7.4"], "complexity": "standard", "gate": "none" },
    { "task": "7.6", "ticket": null, "noPr": null, "dependsOn": ["5.1b", "7.2b", "7.3", "7.4", "7.5"], "complexity": "standard", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-3949", "noPr": null, "dependsOn": ["7.6"], "complexity": "judgment", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-3950", "noPr": null, "dependsOn": ["5.9", "5.12", "7.6"], "complexity": "mechanical", "gate": "none" },
    { "task": "7.9", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-3951", "noPr": null, "dependsOn": ["5.4"], "complexity": "standard", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-3952", "noPr": null, "dependsOn": ["8.1", "5.9", "7.6"], "complexity": "standard", "gate": "none" },
    { "task": "8.3", "ticket": "CAI-3953", "noPr": null, "dependsOn": ["8.1", "5.3"], "complexity": "standard", "gate": "none" },
    { "task": "8.4", "ticket": "CAI-3954", "noPr": null, "dependsOn": ["8.2", "8.3"], "complexity": "judgment", "gate": "none" },
    { "task": "9.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.2", "ticket": null, "noPr": null, "dependsOn": ["9.1", "4.1", "4.2"], "complexity": "standard", "gate": "none" },
    { "task": "10.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-3925", "noPr": null, "dependsOn": ["10.1"], "complexity": "standard", "gate": "none" },
    { "task": "10.3", "ticket": "CAI-3955", "noPr": null, "dependsOn": ["10.2", "1.1"], "complexity": "mechanical", "gate": "none" },
    { "task": "10.4", "ticket": null, "noPr": null, "dependsOn": ["4.2", "5.2", "5.10", "7.6", "9.2", "10.2"], "complexity": "standard", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-3956", "noPr": "OPS", "dependsOn": ["1.2", "2.1", "3.2", "5.6", "5.8", "5.11", "5.12", "7.7", "7.8", "8.4", "10.3", "10.4"], "complexity": "judgment", "gate": "none" }
  ]
}
```
