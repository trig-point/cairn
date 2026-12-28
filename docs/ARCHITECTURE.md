# Cairn architecture map

A two-page map of who owns what, what works today, and what is waiting to be deleted. For
diagrams of each flow and the protocol versions, read [the wiki architecture page](wiki/architecture.md).
For how CI and the nightly run test the code, read [how Cairn tests itself](TESTING.md).
When this page and the code disagree, the code wins; fix this page in the same PR.

## Release state

Every merge to main adds its build's files to the `builds` prerelease (`.github/workflows/build-archive.yml`).
A Windows host deploy requires green `ci-result` and a green nightly `windows` job on the
candidate SHA before staging. The M5 also checks a versioned native Windows replica smoke
receipt in the host-deploy state's `spawn-evidence` directory. The receipt ties the same
build and archive digest to a successful agent start and confirmed stop over a Herdr named pipe.
After a successful native Windows start and stop, `scripts/windows-spawn-smoke.mts` writes the receipt
that the deploy gate reads.
A host deploy that finishes and verifies tags its commit, publishes a GitHub release and
republishes the Pages site (`scripts/host-deploy-go.mts`, `scripts/deploy-release.mts`).
A watchdog on another machine alerts when an update or the host fails, and names the page that says
[what to do](wiki/install/go-back.md) (`scripts/deploy-watchdog.mts`). It never changes the host. An update refuses to start without a live
watchdog.

The watchdog also sends one alert when a fleet machine's disk is low, with the machine's name and its
free space. The host reads the disks and applies the limit; the watchdog only reads the result from
`/fleet-occupancy`. The next alert for that disk comes only after its free space was 10 percent above
the limit. A disk that was not read neither sends an alert nor ends one. Without a watchdog, Fleet
Health and the director still show the low disk, but no phone alert is sent.

The watchdog's machine file requires `alertCommand` for phone alerts and accepts an optional
`agentCommand` for agent alerts. Each is a JSON array containing the program followed by its
arguments. Both commands receive the same message on standard input and run in parallel when
configured. The agent command sends the oldest queued alert each cycle. Failed sends are retried
on the next cycle. A delayed alert keeps its original `Since` time. Pending agent alerts do not
block host updates and stay queued if the agent command is removed.

Members are upgraded after the host, so a capability marked LIVE below runs on the host but may be
older on a member that has not been upgraded yet.

## Who owns what

| Part | Code | Owns | Does not own |
|---|---|---|---|
| Web | `apps/web` | Static pages: the fleet rail, agent screens, Tracked Work, the member join dialog. Talks only to the sidecar, same origin: the fleet websocket `/ws` and HTTP for settings (`/settings/github-access`, `/settings/linear-connections`, `/settings/provider-accounts`), saved lane templates (`/api/lanes/templates`), recently closed lanes (`/api/lanes/recent`) and agent profiles (`/cairn/profile` and below it). | Server logic or a backend of its own; never reaches a connector or Herdr directly. |
| Sidecar | `packages/sidecar` | The one server, on the host. Serves the static web build (`src/static-web.ts`); there is no separate front-end service. It answers `/healthz`, accepts browsers on one port and connector uplinks on another, admits and revokes machines, routes spawns, leases and corpus writes. | Panes. Every change to a pane goes through that machine's connector, even on the host. It only reads the host's Herdr for the agent list and input checks (`src/compose.ts`). |
| Connector | `packages/connector` | One process per machine. Dials the sidecar, never the other way round, and runs the sidecar's actions against the local Herdr: workspaces, agent starts, prompts, transcript reads. | Agent sign-ins. Each agent CLI uses its own login. The connector reads only the private files it is configured with (balancer keys and codex-lb dashboard logins), sends each to its own balancer on loopback, and forwards none. |
| Herdr | external (`herdrdev/herdr`), client in `packages/herdr-client` | The terminal panes and agent processes. Cairn speaks its daemon protocol. | Herdr's own code and releases. Cairn installs manage the Herdr service, keep it running across installs or upgrades, and restart it only with `--restart-herdr`; without the flag, a plan that would stop or replace it refuses (`packages/cli/src/install-herdr-lanes.ts`). On a macOS member, `--take-over-herdr` also stops a Herdr Cairn does not manage and replaces it (`packages/cli/src/member-herdr-take-over.ts`). |
| CLI | `packages/cli` | The `cairn` command: `setup`, `install`, `admit`, `revoke`, `lane` (`start`, `starts`, `resume`, `recent`, `reopen`, `templates`, `parent`, `set-parent`), `ask`, `answer`, `director`, `ruling`, `usage`, `profile`, `corpus`, `backup`, `settings`, `tracked-work`, `keel`, `mcp`, `machine`, `sign-herdr`, `model-gateway`, `review-request`, `review-panel`, `bot-round-sweep`, `agent report`, `uninstall` (`src/cli-main.ts`; `agent report` in `src/bin.ts`). Setup calls the same commands a person can run directly. | Long-running work. Every lasting process it installs runs under the OS supervisor through `packages/host-service` (launchd, Task Scheduler, systemd). |
| yo adapter | `packages/connector/src/yo-adapter`, `packages/cli/src/member-yo-adapter.ts` | Optional. On a macOS member that has `yo`, a launchd job that lets review seats reach models through `yo`. | `yo`'s sign-in and secret, which `yo` keeps. |
| Gateways | `packages/model-relay`, `packages/cli/src/model-gateway-*.ts`, `packages/cli/src/cliproxy-*.ts` | Optional. One machine runs the Claude Code and Codex model gateway, reached from members through the relay on the host. It can also run a Gemini gateway (CLIProxyAPI in Docker) for `agy` lanes and small apps; a new install includes it unless the operator leaves it out, a rerun never adds it, and without it `agy` lanes use the machine's own Gemini sign-in. | Provider credentials. A machine that does not opt in keeps its own CLI login. |

Supporting packages: `contract` (every wire shape and the config schema), `chat-view` (Chat View components the web app imports), `corpus-core`, `core`
and `mcp` (the corpus and the MCP server agents use), `host-service` (OS services and Windows
process helpers), `notify` (optional webhook-to-ntfy worker, run as a host service by `packages/cli/src/host-install-services.ts` and `packages/host-service/src/plane-services.ts`), `movement` (`cairn-move`, run by
hand), `agent-environment`, `fleet-settings`, `readiness`, `review-store`, `critic-harness` and
`journeys` (black-box end-to-end tests).

Three rules hold everywhere. The operator's record decides which machine is host: the newest `host` entry in
`host-record.json` in each machine's state folder (`packages/contract/src/host-record.ts`). A machine the record
doesn't name starts no host, and one whose public address answers with another machine's equal or newer number
stops and stays stopped (`packages/sidecar/src/host-start.ts`). The corpus lives only in a folder on the host; members read and write
it over the Cairn connection (`openspec/changes/host-local-corpus-and-split-setup/`). Upgrade the
host first, then the members. Hello refuses a member whose protocol version is outside the
host's supported range.

## Live capability table

LIVE means wired end to end on main and running in the current release. WIP / UNWIRED means the
code or ticket exists but the path is unfinished or unproven on the fleet. REMOVED means
the capability is gone; any remaining code exists only to clean up after it and is listed in
the ledger below.

| Capability | Status | Where it lives, or what is missing |
|---|---|---|
| Fleet rail grouped by orchestrator, agent screen, live terminal | LIVE | `apps/web/src/features/fleet`, `apps/web/src/features/terminal` |
| Session lease (who may type into a session) | LIVE | `apps/web/src/features/lease`, `packages/sidecar` |
| Spawn an agent on any machine from the browser | LIVE | `packages/sidecar/src/spawn/`, `packages/connector/src/actions/executor.ts` |
| `cairn lane start`, including `--ticket` (Claude Code and Codex lanes need a verified agent profile; Muse and Gemini lanes don't) | LIVE | `packages/cli/src/lane-start.ts` |
| Tracked Work board and `cairn tracked-work` | LIVE | `packages/cli/src/tracked-work-command.ts`; a member's lanes appear once that member is upgraded |
| Cross-machine lane reports (`cairn-report`) | LIVE | `agent-config/codex/cairn-tooling/`, sent through the plane |
| Host-local corpus, MCP reads and routed writes | LIVE | `packages/corpus-core`, `packages/mcp/src/forward/route.ts`, `packages/sidecar/src/corpus-write/` |
| Guided setup (`cairn setup` with `install`, `connect`, `agents`, `check`) | LIVE | `packages/cli/src/setup-*.ts` |
| Member admission approved in the host's browser | LIVE | `apps/web/src/app/components/JoinDialog.tsx`, `packages/cli/src/admission-*.ts`, `packages/sidecar/src/connector-uplink/` |
| OS-supervised plane (sidecar, which also serves the web, tunnel, connector, optional notify and relay) | LIVE | `packages/host-service/src/plane-services.ts`, `service.ts` and its launchd, Windows task and systemd modules |
| Claude Code and Codex model gateway through the host relay | LIVE, optional | `packages/model-relay`, `packages/cli/src/model-gateway-*.ts` |
| Gemini gateway for Gemini agents and small apps | LIVE, optional | `packages/cli/src/cliproxy-*.ts`; named in `--model-gateway-kinds` (`packages/cli/src/gateway-kind-selection.ts`) |
| Backup | LIVE | `packages/cli/src/backup/` |
| Webhook notifications | LIVE, optional | `packages/notify`, run as a host service by `packages/cli/src/host-install-services.ts` (`notificationHostService`) and `packages/host-service/src/plane-services.ts` |
| Nightly-only tests run on a PR that touches them | LIVE | `scripts/ci-package-selection.mts` (`nightly_touched`) |
| Scheduled Install runs on Tart and Hyper-V guests | LIVE | Workflows in the private repository `trig-point/cairn-install-ops`; drivers in `packages/journeys/support/` and `ci/` |
| Member upgrade that accepts a reformatted connector plist | LIVE | Install records own and repair member services |
| `--restart-herdr` gracefully stops a Herdr running under the packaged task host, with consent | LIVE | `packages/cli/src/install-herdr-lanes.ts`; without the flag it refuses |
| After a reboot or a Herdr restart the connector, not Herdr, starts Claude, Codex and Gemini agents again | LIVE | `packages/connector/src/restart-sweep.ts`; installs switch it on in `packages/cli/src/herdr-restart-switch.ts`, and `packages/cli/src/member-herdr-restore.ts` waits for the agents. On Windows a Gemini agent starts only while every running agy names another agent's saved conversation |
| A finished host deploy tags its commit and publishes a release | LIVE | `scripts/host-deploy-go.mts`, `scripts/deploy-release.mts` |
| Sidecar credential store (`agentRuntimeCredentials`) | REMOVED | Gone from the schema; strip-on-load code remains (ledger) |
| GitHub-hosted corpus, corpus SSH and deploy keys, snapshots | REMOVED | Host setup no longer calls them; cleanup code remains (ledger) |
| Plane processes running in Herdr panes | REMOVED | Replaced by OS services; Herdr hosts only agents |

## Post-1.0 obsolete-code ledger

The project runs replace-then-retire: the replacement ships and the fleet cuts over first, then
v1.1 deletes what no live machine or caller uses. Nothing here is deleted before v1.0.0.
Each row names production callers, or representative ones plus an `rg` query for the full list,
so the deletion PR shows what must move first. Rerun the query before deleting a row.

| Code | Why it exists | Callers today | Delete when |
|---|---|---|---|
| The atomic launcher inside `packages/host-service`: `src/windows-atomic-*.ts`, `assets/windows-atomic/`, `smoke/windows-atomic-*.mts`, the atomic-only `package.json` scripts (`assets:package`, `assets:smoke`, `assets:session:smoke`, `assets:filesystem:smoke`, `assets:staging:smoke`, `test:session:relay:remaining`) and the `./windows-job-tool` export | A compiled launcher that runs a Windows tool inside a job object with staged files, so every descendant process dies with it. | `src/windows-job-tool.ts` (used by `critic-harness/src/seat-stdio.ts`) and `packages/cli/src/setup-tool-windows-job.ts` (used by `setup-tool-windows-process.ts`); the atomic exports in `src/index.ts` | Both callers run on a replacement with equivalent descendant cleanup. Then remove the atomic files, their tests, the atomic and `windows-job-tool` exports in `src/index.ts`, and the `./windows-job-tool` package export. `scripts/windows-atomic-assets.mts` stays because it also builds, checks and copies the live task host into `dist/windows-task-host/` (read by `src/windows-task-host-asset.ts`). Remove its `windows-atomic` entry and the four `../src/windows-atomic-*.ts` imports that feed it, or the script stops loading and breaks the `build` copy step, `assets:verify`/`rebuild`/`check` and `ci.yml`'s `assets:check`. Keep `scripts/windows-atomic-references/`, the task-host drift checks in `test/windows-atomic-assets.test.mts`, and `withAtomicPackage` (shared by the task-host and antigravity smokes). Its red probe fails on the unlinked import before reaching `windowsAtomicAsset`, so it needs no change. Done when `assets:verify`, `build`, `assets:host-package` and `test/windows-task-host-asset.test.mts` pass. |
| `packages/cli/src/setup-adopt.ts`, `member-handoff.ts`, `adopted-member-record.ts`, `packages/journeys/support/install-macos-adopt.mts` | Adopts a member installed by the older hand-made installers and moves its values over. | `setup-command.ts` and `setup-answers.ts` (the `cairn setup` entry points); `member-handoff.ts` is reached only through `setup-adopt.ts` | Every member has been reinstalled by `cairn setup` at v1.0.0 or later. |
| `packages/cli/src/host-install-corpus-sync.ts`, `member-legacy-snapshots.ts`, `uninstall-legacy-corpus.ts`, `snapshot-key-marker.ts`, `snapshot-producer-releases.ts` | Removes the old corpus snapshot and sync services and keys left by the GitHub corpus. | `install-host.ts` (`retireHostCorpusSync`), `setup-member-runtime.ts` (`checkLegacySnapshots`, `removeLegacySnapshots`), `cairn uninstall` (`uninstall.ts`, `uninstall-plan.ts` and its snapshot-key ownership checks); `snapshot-producer-releases.ts` has only its test. Full list: `rg -l 'uninstall-legacy-corpus\|snapshot-key-marker\|legacy-snapshots\|corpus-sync' packages` | No machine still has the old services; uninstall may then leave harmless leftovers. |
| Retired-key branches: `stripRetiredAgentCredentials` in `packages/contract/src/config.ts`, `stripRetiredKey` in `packages/sidecar/src/connector-uplink/registry-reload-report.ts`, `packages/cli/src/member-config-legacy.ts`, and the refusals that name the key, plus `scripts/check-retired-key-guard.mts` | Strips `agentRuntimeCredentials` from older configs, keeps it in rollback copies, and keeps new code from reading it. | `parseExistingConfig` (every config load), the sidecar registry reload, normal member install config (`member-install-config.ts`, `member-config-render.ts`), and refusals in `admit.ts`, `install-host.ts`, `host-install-config.ts` and `corpus-preflight.ts`. Full list: `rg -l 'RETIRED_AGENT_CREDENTIALS_KEY\|namesRetiredAgentCredentials\|member-config-legacy' packages`, which also finds `setup-adopt.ts`, `setup-answers.ts` and `member-handoff-config.ts`. Both `ci.yml` and `fast-ci.yml` run the guard. | No live config or rollback copy still names the key. Remove the guard and both CI steps in the same PR. |
| Hostile-OS ACL proofs: `packages/host-service/src/windows-key-acl.ts`, `packages/cli/src/backup/key-acl.ts`, and the owner and access-list checks in `packages/host-service/src/windows-private-publication.ts` | Proves a key or private file is readable only by this user, SYSTEM and Administrators. | `backup/init.ts`, `install-member.ts`, `install-host.ts`, `corpus-init.ts`, `corpus-files.ts`, `corpus-pending.ts`, `revoke.ts`, `scripts/bootstrap-tools.mts`. Many callers import through the `@cairn/host-service` barrel by name, such as `connector/src/model-gateway/windows-privacy.ts`. Full list: `rg -l 'key-acl\|windows-private-publication\|readWindowsFileDescriptor\|readKeyDescriptor\|keyDescriptorInvocation\|WindowsConfigWriteOperations\|securePrivateDirectory\|secureWindows(Private)?Directories\|takePrivateRunLock\|WindowsPrivate' packages scripts` | The single-operator threat model is written down for v1.1; keep a plain owner-only check where one is still needed. |
| External deploy kit: `packages/notify/deploy/standalone-install.mts` | Installs the notify router into its own unprivileged Linux LXC on a Proxmox host, outside `cairn install`. | None in `packages/*/src`; run by hand with a site file | A supported install path replaces the LXC router install. Today `cairn install` runs notify only as a host service. |
