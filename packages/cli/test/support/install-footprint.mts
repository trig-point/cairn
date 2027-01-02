import { resolveCorpusSyncPaths, type ConfigEnvironment } from "@cairn/contract/config";
import { resolveHostInstallPaths, resolveMemberInstallPaths, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";

/**
 * What install writes and what uninstall does with each kind of write, from the uninstall audit of Oct 23 (CAI-3197).
 * Every path resolver, resolved path, install record field and service kind must have a row here, so a new one with no
 * uninstall path fails `uninstall-footprint.test.mts`. Rooted spellings: S state, C config, H home, L LOCALAPPDATA, X herdr.
 */

/** `removed`: uninstall removes it. `kept`: it stays and is named. `input`: a folder or setting install reads, never a write. */
type Disposition = Readonly<{ kind: "removed" | "kept" | "input"; note?: string; only?: NodeJS.Platform }> | Readonly<{ kind: "leftover"; ticket: string; note: string }>;

const removed: Disposition = { kind: "removed" };
const input: Disposition = { kind: "input" };
const installLockDisposition: Disposition = { kind: "kept", note: "Darwin retains the shared lock; Windows removes it" };

/** Each exported `resolve*` function of `@cairn/contract/config` and `@cairn/contract/install-config`. */
export const PATH_RESOLVERS: Readonly<Record<string, Disposition>> = {
  resolveSetupLockPath: { kind: "kept", note: "Darwin retains the shared lock; Windows removes it" }, resolveSetupAnswersPath: removed, resolveNotificationLockPath: removed,
  resolveInstallLockPath: installLockDisposition,
  resolveHostInstallPaths: { kind: "removed", note: "per field, below" }, resolveMemberInstallPaths: { kind: "removed", note: "per field, below" },
  resolveSnapshotProducerPaths: { kind: "removed", note: "per field, below" }, resolveCorpusSyncPaths: { kind: "removed", note: "per field, below" },
  resolveHerdrSigningStateDirectory: removed,
  resolveHerdrSigningRollbackRecord: { kind: "removed", note: "the .pre-sign copy it proves is restored over herdr or removed" },
  resolveConfigFilePath: removed, resolveFleetStatePath: removed, resolveFleetStateLockPaths: removed, resolveRegistryReloadPaths: removed,
  resolveArchitectureStorePath: { kind: "removed", note: "beside the default state file and a configured one" },
  resolveMachineReportsPath: { kind: "removed", note: "beside the default state file and a configured one" },
  resolveProvenBuildsPath: { kind: "removed", note: "beside the default state file and a configured one" },
  resolveBackupRoleDirectory: removed, resolveCorpusRelaySocketPath: removed, resolveSpawnRelaySocketPath: removed, resolveSelfRevokeSocketPath: removed,
  resolveDispatchRosterPath: { kind: "removed", note: "at the default path and at a configured one; a configured folder is only named" },
  resolveModelSettingsPaths: { kind: "removed", note: "with the lock's .break and staged copies" },
  resolveTaskLedgerPath: { kind: "input", note: "no install writer; a backup job may name it as a store" },
  resolveLaneTemplatesPath: { kind: "input", note: "written by hand; no install writer" },
  resolveWebBuildDirectory: input, resolveFleetDefaultsSourcePath: input, resolveAgentConfigToolingDirectory: input,
};

/** Each field of the resolved path objects, as `<resolver>:<field>`; a member's fields are a subset of the host's. */
export const RESOLVED_PATHS: Readonly<Record<string, Disposition>> = {
  "host:home": input, "host:configHome": input, "host:stateHome": input,
  "host:herdr": { kind: "kept", note: "herdr's own folder, named" },
  "host:cairnState": { kind: "kept", note: "Darwin retains the setup and install locks; Windows removes the directory when empty" },
  "host:configPath": removed, "host:lockPath": installLockDisposition, "host:recordPath": removed, "host:corpusKnownHostsPath": removed,
  "host:corpusBootstrapPath": { kind: "removed", note: "kept while the authoring checkout stays, see KEPT_WITH_PROOF" },
  "host:credentialPath": removed, "host:keyPath": removed, "host:publisherConfigPath": removed, "host:tunnelConfigPath": removed,
  "host:logDirectory": removed, "host:corpusHome": { kind: "removed", note: "the snapshot clone inside is kept with its key, see KEPT_WITH_PROOF" },
  "host:authoringRoot": { kind: "kept", note: "the corpus checkout, named" },
  "host:historicalCorpusHome": { kind: "input", note: "an older release's producer folder; install only reports it" },
  "producer:directory": removed, "producer:bin": removed, "producer:installer": removed, "producer:key": removed, "producer:publicKey": removed,
  "producer:savedPlist": { kind: "removed", only: "darwin" }, "producer:legacySavedPlist": { kind: "removed", only: "darwin" },
  ...Object.fromEntries(["stateDirectory", "jobPath", "statusPath", "runLockPath", "supervisorGuardPath", "attemptPath", "transitionPath",
    "receiptPath", "knownHostsPath", "episodePath"].map((field) => [`corpusSync:${field}`, removed])),
};

/** Resolved paths that name a folder; the footprint test plants a file at every other removed path. */
export const FOLDER_FIELDS: ReadonlySet<string> = new Set(["host:cairnState", "host:logDirectory", "host:corpusHome", "producer:directory", "producer:bin", "corpusSync:stateDirectory"]);

/** Every path the resolved path objects name, as `<resolver>:<field>`. */
export function resolvedPaths(environment: ConfigEnvironment, nodeId: string): Map<string, string> {
  const host = resolveHostInstallPaths(environment, nodeId);
  // The layout resolves the producer with this process's separators, so the test does too.
  const groups = { host, member: resolveMemberInstallPaths(environment, nodeId), producer: resolveSnapshotProducerPaths(host, process.platform),
    corpusSync: resolveCorpusSyncPaths(environment) };
  return new Map(Object.entries(groups).flatMap(([group, fields]) => Object.entries(fields).map(([field, path]) => [`${group}:${field}`, path] as const)));
}

/** Each field the install record can hold, and how uninstall undoes what it records. */
export const RECORD_FIELDS: Readonly<Record<string, Disposition>> = {
  version: input, agentKinds: input, antigravityPaths: input, pendingRestarts: input, taskHostRestarts: input, tunnelDigest: input, notificationRetry: input, releaseRoot: input, releaseLink: input, fleetModelGateway: input, receiptPath: input,
  services: { kind: "removed", note: "each recorded launchd job or Windows task with its definition" },
  corpusSyncService: { kind: "removed", note: "the recorded sync job and its launcher" },
  member: { kind: "removed", note: "the member's credential and key; the host is asked to revoke it" },
  memberApplication: input,
  modelRegistry: input,
  keptGatewayRestore: input,
  codexDefaultConfig: { kind: "removed", note: "Cairn's block in the recorded Codex config; the file stays" },
  retainedGatewayPaths: { kind: "kept", note: "retained member key and CA paths survive recordless cleanup" },
  retainedReplayComplete: { kind: "removed", note: "the replay checkpoint leaves with the active install record" },
  admissions: { kind: "removed", note: "each admitted machine's credential and attempt folder" },
  modelGateway: { kind: "removed", note: "each created container and volume, and their images" },
  tunnelStrayEvidence: { kind: "removed", note: "stray tunnel processes are ended" },
  movedGateways: { kind: "removed", note: "what a moved gateway recorded, by the same rule as modelGateway" },
};

/** Each kind of resource the install record's `modelGateway.resources` can name. */
export const GATEWAY_RESOURCE_KINDS: Readonly<Record<string, Disposition>> = { container: removed, volume: removed };

/** Each supervisor kind a service target can have. */
export const SERVICE_KINDS: Readonly<Record<string, Disposition>> = {
  launchd: removed, "windows-task": removed,
  "systemd-user": { kind: "leftover", ticket: "CAI-3200", note: "uninstall refuses on Linux" },
};

/** Writes the resolvers above do not name, planted by the footprint test; kept as rooted paths beside the install record's own. */
export const SHARED_WRITES = ["S/setup-cloudflare/node/credentials.json", "S/setup-cloudflare/node/intent.json", "S/setup-cloudflare/node/lock.db",
  "S/gateway-role-change.json.123.00000000-0000-4000-8000-000000000000.tmp",
  "S/gateway-move-state.json", "S/gateway-move-state.json.123.00000000-0000-4000-8000-000000000000.tmp",
  "S/model-gateway/client-key", "S/model-gateway/fleet-claude-ca.pem", "S/model-gateway/teamclaude-ca.pem",
  "S/connector/gateway-keys/keys.json", "S/connector/gateway-routes/route.json", "S/connector/fleet-mode.json", "S/connector/host-identity.json", "S/connector/lane-proxy.sock", "S/connector/env-probe.json",
  "S/lan/host-cert.pem", "S/lan/host-key.pem",
  "S/connector/corpus-operations.db", "S/connector/corpus-publication.json", "S/connector/node-old.lock", "S/connector/node-old.connector-owner.json",
  "S/connector/attachments/upload.bin", "S/fleet-revocation.json", "S/fleet-revocation.json.lock", "S/fleet-revocation.json.run-lock.db",
  "S/fleet-revocation.json.run-lock.db-journal", "S/fleet-revocation.json.run-lock.db-wal", "S/fleet-revocation.json.run-lock.db-shm",
  "S/fleet-revocation.json.run-lock.db.holder.json", "S/fleet-revocation.json.run-lock.db.holder.db", "S/fleet-revocation.json.gateway-instance.json",
  "S/fleet-revocation.json.gateway-keys.json", "S/fleet-revocation.json.architecture.json",
  "S/fleet-revocation.json.architecture.json.123.00000000-0000-4000-8000-000000000000.tmp", "S/fleet-revocation.json.machine-reports.json",
  "S/fleet-revocation.json.machine-reports.json.123.00000000-0000-4000-8000-000000000000.tmp", "S/fleet-revocation.json.proven-builds.json",
  "S/fleet-revocation.json.proven-builds.json.123.00000000-0000-4000-8000-000000000000.tmp", "S/install-admission/request.json", "S/corpus-bootstrap.json", "S/corpus-bootstrap-known-hosts",
  "S/corpus-write-lock.db", "S/corpus-write-lock.db-wal", "S/corpus-write-lock.db-shm", "S/setup-lock.db", "S/deploy-keys.json", "S/move-question.json", "S/move-answer.json", "S/update-notice.json", "S/local-sign-ins.json", "S/local-sign-ins.json.123.00000000-0000-4000-8000-000000000000.tmp", "S/logs/connector.log",
  "S/logs/connector.log.1", "S/logs/sidecar.log.3", "S/logs/relay.log.2",
  "S/credentials/old-node.json", "S/keys/cairn-old-node-corpus", "S/backup/canonical/job.json", "S/corpus-sync/job.json",
  "S/.cairn-corpus-sync-node/scratch", "S/corpus/logs/install.out.log", "S/corpus/installer.lock",
  "S/ask-receipts/pane-774a303a7031/001765000000000-6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f.json",
  "C/setup-answers.json", "C/config.json.20261022T154110Z.8a677968-0000-4000-8000-000000000000.member-backup",
  "C/config.json.123.00000000-0000-0000-0000-000000000000.tmp", "C/dispatch-roster.json", "C/dispatch-roster.json.lock",
  "C/agent-identities.json", "C/agent-identities.json.lock", "C/final-check/run.json", "C/models.env", "C/models.env.installed.json",
  "C/models.env.lock", "C/logs/relay.log", "H/.config/aidb-corpus/id_ed25519", "H/.config/aidb-corpus/id_ed25519.pub", "H/.config/aidb-corpus/id_ed25519.cairn.json",
  "H/.config/aidb-corpus/bin/install.mts", "H/.cairn/setup-check/probe.txt", "H/.local/state/cairn/notification-lock.db",
  "H/.local/state/cairn/review-admission/admission.sqlite"] as const;

export const PLATFORM_WRITES: Readonly<Record<"darwin" | "win32", readonly string[]>> = {
  darwin: ["H/.local/share/cairn/logs/bootstrap-fixture.log", "C/macos-screen-recording/confirmation.json", "H/.local/state/cairn/herdr-signing/sign.lock",
    "H/.local/share/cairn/tools/node-v22.23.4/bin/node", "H/.local/share/cairn/tools/bootstrap.lock/pid", "H/.local/share/cairn/git-credential-helpers.json", "H/.local/share/cairn/bootstrap-installs.json",
    "H/.local/share/cairn/tools/checkout.json", "H/.local/share/cairn/tools/gh/bin/gh", "H/.local/share/cairn/tools/releases/cairn-fixture/.bootstrap-build.json", "H/.local/share/cairn/tools/releases/cairn-fixture/packages/cli/dist/bin.js", "H/.local/share/cairn/tools/.cairn-archive-partial/archive.tar.gz", "H/.local/share/cairn/tools/.cairn-archive-partial/retired/packages/cli/dist/bin.js"],
  win32: ["L/Cairn/logs/bootstrap-fixture.log", "S/launchers/cairn-task-host-0a.exe", "L/Cairn/tools/node-v22.23.4/node.exe", "L/Cairn/setup/cairn-wsl-holder.ps1", "L/Cairn/git-credential-helpers.json", "L/Cairn/bootstrap-installs.json",
    "L/Cairn/tools/checkout.json", "L/Cairn/tools/gh/bin/gh.exe", "L/Cairn/tools/releases/cairn-fixture/.bootstrap-build.json", "L/Cairn/tools/releases/cairn-fixture/packages/cli/dist/bin.js", "L/Cairn/tools/.cairn-archive-partial/archive.tar.gz", "L/Cairn/tools/.cairn-archive-partial/retired/packages/cli/dist/bin.js"],
};

/** The bootstrap's launchers and their ownership record, planted with digests that match, so uninstall takes them for its own. */
export const LAUNCHER_WRITES: Readonly<Record<"darwin" | "win32", Readonly<{ record: string; launchers: readonly string[] }>>> = {
  darwin: { record: "H/.local/share/cairn/tools/launcher.json", launchers: ["H/.local/bin/cairn", "H/.local/bin/cairn.mjs"] },
  win32: { record: "L/Cairn/tools/launcher.json", launchers: ["L/Cairn/bin/cairn.cmd", "L/Cairn/bin/cairn.mjs"] },
};

/** All that may remain: checkouts (one shaped like Cairn state), agent logins and herdr's own folder. */
export const ALLOWED_TO_REMAIN = ["H/cairn/.git/HEAD", "H/cairn/.git/cairn-bootstrap", "S/authoring/.git/HEAD", "S/authoring/document.md", "S/corpus/repo/.git/HEAD", "S/connector/attachments/repo/.git/HEAD",
  "S/backup/canonical/clone/.git/HEAD", "H/worktree/.git", "H/worktree/source.ts", "H/.claude/login.json", "H/.codex/auth.json",
  "X/sessions/scratch/history", "H/.local/state/herdr/agent-detection/status.toml"] as const;

/** Writes the audit found that uninstall leaves, planted beside the ones it removes. */
export const AUDIT_WRITES: Readonly<Record<"shared" | "darwin" | "win32", readonly string[]>> = {
  shared: ["S/mcp-registration.json", "H/.cm/0a1b2c3d/scratch", "H/.cache/cairn/aidb-vec.db", "H/.cache/cairn/fastembed/model.onnx",
    "H/.cache/cairn/cockpit/handoff/next.json", "S/fleet-revocation.json.next", "S/fleet-revocation.json.reclaim", "S/.corpus-auth-0a1b2c/key",
    "C/models.env.lock.break", "S/fleet-revocation.json.lock.claim-00000000-0000-4000-8000-000000000000",
    "S/fleet-revocation.json.lock.reclaim.claim-00000000-0000-4000-8000-000000000001", "S/fleet-revocation.json.lock.stale-123-1761321600000-00000000-0000-4000-8000-000000000002",
    "C/models.env.00000000-0000-4000-8000-000000000003.installing", "C/models.env.installed.json.00000000-0000-4000-8000-000000000004.installing",
    "C/models.env.lock.123.00000000-0000-4000-8000-000000000005.tmp", "C/models.env.lock.break.123.00000000-0000-4000-8000-000000000006.stale"],
  darwin: ["H/.local/bin/herdr.pre-sign", "H/.local/share/cairn/tools/pnpm/store/index.json"],
  win32: ["L/Cairn/tools/pnpm/store/index.json"],
};

/** The audit writes uninstall still leaves, each with the ticket that removes it; its fix PR deletes the row first, as its red commit. */
export const KNOWN_LEFTOVERS: Readonly<Record<string, string>> = {};

/** A kept thing and the record a reinstall needs to adopt it; uninstall must keep the record while the thing stays. */
export const KEPT_WITH_PROOF: readonly Readonly<{ kept: string; proofs: readonly string[]; ticket?: string }>[] = [
  // The corpus record, its known hosts, the write lock and the host's deploy key, for the footprint test's node.
  { kept: "S/authoring/.git/HEAD", proofs: ["S/corpus-bootstrap.json", "S/corpus-bootstrap-known-hosts", "S/corpus-write-lock.db", "S/corpus-write-lock.db-wal",
    "S/corpus-write-lock.db-shm", "S/keys/cairn-uninstall-host-corpus", "S/keys/cairn-uninstall-host-corpus.pub"] },
  { kept: "S/corpus/repo/.git/HEAD", proofs: ["H/.config/aidb-corpus/id_ed25519", "H/.config/aidb-corpus/id_ed25519.pub", "H/.config/aidb-corpus/id_ed25519.cairn.json"] },
];

/** `staging`: a temporary path renamed or removed in the same run. `edited`: a line in a file the person owns, which uninstall takes out. */
type BootstrapWrite = Readonly<{ kind: "removed" | "kept" | "staging" | "edited"; planted?: Readonly<Record<"darwin" | "win32", readonly string[]>>; note?: string }>;

/**
 * Each file write in `scripts/bootstrap-*.mts`, as `<file> <call>(<path argument>)`, and the rooted files the footprint test plants
 * for it; an entry ending in a slash is a folder holding one. A kept write must be a KEPT_WITH_PROOF kept thing or proof (CAI-3223).
 */
export const BOOTSTRAP_WRITES: Readonly<Record<string, BootstrapWrite>> = {
  "bootstrap-checkout.mts mkdirSync(stage)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/.cairn-archive-partial/"], win32: ["L/Cairn/tools/.cairn-archive-partial/"] },
    note: "recorded before creation; uninstall removes a killed bootstrap's partial download or unpack" },
  "bootstrap-checkout.mts mkdirSync(releases)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/releases/"], win32: ["L/Cairn/tools/releases/"] } },
  "bootstrap-checkout.mts renameSync(checkout)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/releases/cairn-fixture/"], win32: ["L/Cairn/tools/releases/cairn-fixture/"] } },
  "bootstrap-checkout.mts renameSync(retired)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/.cairn-archive-partial/retired/"], win32: ["L/Cairn/tools/.cairn-archive-partial/retired/"] } },
  "bootstrap-checkout.mts writeFileSync(stage)": { kind: "staging", note: "writeAtomic's staged copy" },
  "bootstrap-checkout.mts writeFileSync(download)": { kind: "staging", note: "the public archive pair, inside the archive stage removed with it" },
  "bootstrap-checkout.mts renameSync(path)": { kind: "staging", note: "writeAtomic's rename over each path below" },
  "bootstrap-checkout.mts writeAtomic(recordPath)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/checkout.json"], win32: ["L/Cairn/tools/checkout.json"] } },
  "bootstrap-checkout.mts writeAtomic(join(checkout, RELEASE_BUILD_RECORD))": { kind: "removed", planted: {
    darwin: ["H/.local/share/cairn/tools/releases/cairn-fixture/.bootstrap-build.json"], win32: ["L/Cairn/tools/releases/cairn-fixture/.bootstrap-build.json"],
  } },
  "bootstrap-checkout.mts mkdirSync(runtime.tools)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/"], win32: ["L/Cairn/tools/"] } },
  "bootstrap-checkout.mts mkdirSync(bin)": { kind: "removed", planted: { darwin: ["H/.local/bin/"], win32: ["L/Cairn/bin/"] }, note: "its launchers; macOS keeps the launcher folder itself" },
  "bootstrap-checkout.mts writeAtomic(ownershipPath)": { kind: "removed", planted: { darwin: [LAUNCHER_WRITES.darwin.record], win32: [LAUNCHER_WRITES.win32.record] } },
  "bootstrap-checkout.mts writeAtomic(path)": { kind: "removed", planted: { darwin: LAUNCHER_WRITES.darwin.launchers, win32: LAUNCHER_WRITES.win32.launchers } },
  "bootstrap-checkout.mts writeAtomic(profile)": { kind: "edited", note: "the shell profile's PATH line (CAI-3160)" },
  "bootstrap-tools.mts mkdirSync(runtime.tools)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/tools/"], win32: ["L/Cairn/tools/"] } },
  "bootstrap-tools.mts mkdirSync(dirname(bootstrapLog))": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/logs/"], win32: ["L/Cairn/logs/"] } },
  "bootstrap-tools.mts writeFileSync(bootstrapLog)": { kind: "removed", planted: { darwin: ["H/.local/share/cairn/logs/bootstrap-fixture.log"], win32: ["L/Cairn/logs/bootstrap-fixture.log"] } },
};

/** The names in `actual` that `table` does not classify. */
export function unclassified(actual: Iterable<string>, table: Readonly<Record<string, unknown>>): string[] {
  return [...new Set(actual)].filter((name) => !Object.hasOwn(table, name)).sort();
}
