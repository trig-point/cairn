import { readdirSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, readRunJournal } from "./run-journal.ts";
import { CODEX_PROFILE_FOLDER_NAME, CONFIG_DIRECTORY_NAME, CORPUS_STAGING_FOLDER_PREFIX } from "./cairn-folders.ts";
import { GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY } from "./github-app.ts";
import { LOCAL_SIGN_IN_FILE_NAME } from "./local-sign-in.ts";
import { HOST_MOVE_VIEW_FILE_NAME } from "./host-move.ts";
import { PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_WEB_LATCH_PREFIX, isPersonCheckWebLatchFile, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_RECOVERY_LOCK_FILE_NAME } from "./person-check.ts";
import { REVIEW_MODEL_SETTINGS_CACHE_PREFIX, REVIEW_MODEL_SETTINGS_FILE_NAME } from "./review-model-settings.ts";
import { LANE_MODEL_SETTINGS_CACHE_PREFIX, LANE_MODEL_SETTINGS_FILE_NAME } from "./lane-model-settings.ts";
import { SETUP_PROBE_DIRECTORY } from "./protocol.ts";
import { CONFIG_FILE_NAME, HOST_CUTOVER_SUFFIX } from "./config.ts";
import { MUSE_LIMITS_FILE } from "./fleet/gemini-usage.ts";
import { HOST_LAN_STATE_DIRECTORY, LANE_PROXY_SOCKET_NAME, MEMBER_HOST_IDENTITY_FILE_NAME } from "./fleet/host-identity.ts";
import { GITHUB_ACCESS_VAULT_DIRECTORY, LINEAR_CONNECTIONS_VAULT_DIRECTORY, LINEAR_WEBHOOKS_VAULT_DIRECTORY } from "./vault-directories.ts";

export { HOST_LAN_STATE_DIRECTORY, LANE_PROXY_SOCKET_NAME, MEMBER_HOST_IDENTITY_FILE_NAME };

/** Everything on a host that an update can change. A way back after a failed update decides about each of these. */

/** `fleet`, `roster`, `models` and `history` are files, and a path follows the file's own name. The other roots are folders. */
export type HostStateRoot = "fleet" | "roster" | "models" | "history" | "state" | "account" | "connector" | "config" | "besideRoster" | "publisher" | "notify" | "launcher" | "commands" | "herdr";
/** The account's own folder holds no host state, only things a way back leaves alone. */
type PlaceRoot = HostStateRoot | "home";
export type HostStateRoots = Readonly<Partial<Record<PlaceRoot, string>>>;

/** Appended to the host's state path. */
export const DESIGN_DECISION_PROOFS_SUFFIX = ".design-decision-proofs.sqlite";
export const DESIGN_DECISION_READINGS_SUFFIX = ".design-decision-readings.sqlite";
export const DESIGN_DECISION_NOTICES_SUFFIX = ".design-decision-notices.sqlite";
export const APP_SURFACE_SQLITE_SUFFIX = ".app-surface.sqlite";
export const APP_AGENT_CHATS_DIRECTORY = "app-agent-chats";
export const RESET_NEWS_SUFFIX = ".reset-news.sqlite";
export const DIRECTOR_INBOX_SUFFIX = ".director-inbox.sqlite";
export const DIRECTOR_INBOX_STAGING_PREFIX = ".director-inbox-";
export const PULL_REQUEST_AGENTS_SUFFIX = ".pull-request-agents.sqlite";
export const VERIFICATION_PACKETS_SUFFIX = ".verification-packets.sqlite";
export const MERGE_READINESS_ANSWERS_TABLE = "merge_readiness_answers";
export const REVIEW_ADMISSION_DIRECTORY = "review-admission";
export const REVIEW_SEAT_CREDENTIALS_PREFIX = "seat-credentials-";
export const REVIEW_SCRATCH_DIRECTORY = "review-scratch";
export const REVIEW_CREDENTIALS_DIRECTORY = "review-credentials";
export const FLEET_REVIEW_TOKEN_FILE_NAME = "fleet-review-token";
export const REVIEW_RESERVATION_LOCK_PREFIX = "review-";
export const REVIEW_CALIBRATION_RESULTS_DIRECTORY = "calibration-results";
export const REVIEW_CALIBRATION_RECOVERY_PREFIX = "recovery-";
export const REVIEW_NO_CHECKOUT_DIRECTORY = "no-checkout";
export const GATEWAY_ROLE_SAVED_FILE = "gateway-role-change.json";
export const GATEWAY_MOVE_STATE_FILE = "gateway-move-state.json";
export const APPROACH_RUN_STAGING_PREFIX = ".approach-run-";

/** Where a path of the list is under its root. */
export const hostStatePath = (root: PlaceRoot, at: string, path: string): string =>
  ["fleet", "roster", "models", "history"].includes(root) ? at + path : `${at}/${path}`;

export type HostStateEntry = Readonly<{
  /** Its name in a saved set and in what the way back says. */
  name: string;
  root: HostStateRoot;
  /** Path under the root; a `*` stands for part of one name. */
  path: string;
  /** More files that go or stay together with `path`. */
  also?: readonly string[];
  kind: "sqlite" | "file" | "folder";
  /**
   * What a way back does with a change made after the save.
   * `refuses`: a person's or an agent's words can be in it, so nothing goes back unless a person asks for it.
   * `stays`: the live one stays; the saved one is used if it is missing, or if the update changed its form.
   * `kept`: the live one is never written back, even if it is missing or the update changed its form. A saved row
   * could make a program repeat what it already did.
   * `goesBack`: why nothing a person entered is lost. `hostOnly`: only Cairn's programs write it, so a change says nothing about a person.
   */
  after: "refuses" | "stays" | "kept" | Readonly<{ goesBack: string; hostOnly?: true }>;
  /** Written into the same file, and only when the update changed its schema: its file identity is pinned. */
  inPlace?: true;
  /** A file that stays can be restored only if absent. */
  restoreMissingOnly?: true;
  /** Holds keys: written back for this account only. */
  keys?: true;
  /** Its files never change once written and can reach gigabytes, so a save links them instead of copying. */
  linked?: true;
}>;

const installer = { goesBack: "Only setup and the update write it." };
const followed = { goesBack: "Setup and a followed move write it; the next greeting corrects it." };
const again = { goesBack: "The host writes it again.", hostOnly: true } as const;
const admission = { goesBack: "A new machine also gets a credential, which refuses." };
const published = { goesBack: "Each installed release writes its own." };
const tables = { goesBack: "Only when the update changed its tables." };

export const HOST_STATE: readonly HostStateEntry[] = [
  { name: "fleet-registry", root: "fleet", path: "", kind: "file", after: "refuses" },
  { name: "tracked-work", root: "fleet", path: ".tracked-work", kind: "sqlite", after: "refuses" },
  { name: "operator-asks", root: "fleet", path: ".operator-asks", kind: "sqlite", after: "refuses" },
  { name: "operator-rulings", root: "fleet", path: ".operator-rulings", kind: "sqlite", after: "refuses" },
  { name: "app-surface", root: "fleet", path: APP_SURFACE_SQLITE_SUFFIX, kind: "sqlite", after: "kept" },
  { name: "reset-news", root: "fleet", path: RESET_NEWS_SUFFIX, kind: "sqlite", after: "kept" },
  { name: "design-decision-proofs", root: "fleet", path: DESIGN_DECISION_PROOFS_SUFFIX, kind: "sqlite", after: "kept" },
  { name: "design-decision-notices", root: "fleet", path: DESIGN_DECISION_NOTICES_SUFFIX, kind: "sqlite", after: "kept" },
  { name: "director-inbox", root: "fleet", path: DIRECTOR_INBOX_SUFFIX, kind: "sqlite", after: "refuses" },
  // The agent still has the text and can hand it in again, and a hand-in must not stop a way back.
  { name: "workflow-changes", root: "fleet", path: ".workflow-changes.sqlite", kind: "sqlite", after: "stays" },
  { name: "pull-request-agents", root: "fleet", path: PULL_REQUEST_AGENTS_SUFFIX, kind: "sqlite", after: "stays" },
  { name: "lane-attempts", root: "fleet", path: ".lane-attempts.sqlite", kind: "sqlite", after: "refuses" },
  { name: "ask-output", root: "fleet", path: ".operator-ask-output", kind: "sqlite", after: "stays" },
  { name: "sender-identity", root: "fleet", path: ".sender-identity.sqlite", kind: "sqlite", after: "stays" },
  // A saved waiting message would be typed a second time.
  { name: "agent-messages", root: "fleet", path: ".agent-messages.sqlite", kind: "sqlite", after: "kept" },
  { name: "session-tickets", root: "fleet", path: ".session-tickets.sqlite", kind: "sqlite", after: "stays" },
  { name: "readiness-starts", root: "fleet", path: ".readiness-starts.sqlite", kind: "sqlite", after: "stays" },
  { name: "verification-packets", root: "fleet", path: VERIFICATION_PACKETS_SUFFIX, kind: "sqlite", after: "kept" },
  { name: "readiness", root: "fleet", path: ".readiness.sqlite", kind: "sqlite", after: "stays" },
  { name: "lifted-stops", root: "fleet", path: ".lifted-stops.sqlite", kind: "sqlite", after: "stays" },
  { name: "pinned-sizes", root: "fleet", path: ".pinned-sizes.sqlite", kind: "sqlite", after: "stays" },
  { name: "turn-completions", root: "fleet", path: ".turn-completions.sqlite", kind: "sqlite", after: "stays" },
  { name: "terminals", root: "fleet", path: ".terminals.sqlite", kind: "sqlite", after: "stays" },
  { name: "webhooks", root: "fleet", path: ".webhooks", kind: "sqlite", after: "stays" },
  { name: "images", root: "fleet", path: ".sent-images", kind: "folder", after: "stays", linked: true },
  // A saved count would let tries already made be made again.
  { name: "api-error-retries", root: "fleet", path: ".api-error-retries.json", kind: "file", after: "kept" },
  { name: "review-line", root: "fleet", path: ".review-line.json", kind: "file", after: "stays" },
  { name: "architecture", root: "fleet", path: ".architecture.json", kind: "file", after: "stays" },
  { name: "machine-reports", root: "fleet", path: ".machine-reports.json", kind: "file", after: "stays" },
  { name: "proven-builds", root: "fleet", path: ".proven-builds.json", kind: "file", after: again },
  { name: "gateway-instance", root: "fleet", path: ".gateway-instance.json", kind: "file", after: again },
  { name: "gateway-key-state", root: "fleet", path: ".gateway-keys.json", kind: "file", after: again },
  { name: "glossary", root: "state", path: "glossary-cache.json", kind: "file", after: again },
  { name: "local-sign-ins", root: "state", path: LOCAL_SIGN_IN_FILE_NAME, kind: "file", after: "stays" },
  { name: "local-person-check", root: "state", path: PERSON_CHECK_FILE_NAME, kind: "file", after: "stays", restoreMissingOnly: true, keys: true },
  { name: "github-access", root: "state", path: GITHUB_ACCESS_VAULT_DIRECTORY, kind: "folder", after: "stays", keys: true },
  { name: "github-apps", root: "state", path: GITHUB_APPS_VAULT_DIRECTORY, kind: "folder", after: "stays", keys: true },
  { name: "github-workflow-push", root: "state", path: GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY, kind: "folder", after: "stays", keys: true },
  { name: "linear-connections", root: "state", path: LINEAR_CONNECTIONS_VAULT_DIRECTORY, kind: "folder", after: "stays", keys: true },
  { name: "linear-webhooks", root: "state", path: LINEAR_WEBHOOKS_VAULT_DIRECTORY, kind: "folder", after: "stays", keys: true },
  { name: "install-admission", root: "state", path: "install-admission", kind: "folder", after: admission },
  { name: "lane-templates", root: "config", path: "lane-templates.json", kind: "file", after: "stays" },
  { name: "lane-model-settings", root: "config", path: LANE_MODEL_SETTINGS_FILE_NAME, kind: "file", after: "stays" },
  { name: "review-model-settings", root: "config", path: REVIEW_MODEL_SETTINGS_FILE_NAME, kind: "file", after: "stays" },
  { name: "machine-name", root: "config", path: "machine-name.json", kind: "file", after: "stays" },
  { name: "dispatch-roster", root: "roster", path: "", kind: "file", after: "stays" },
  { name: "model-settings", root: "models", path: "", also: [".installed.json"], kind: "file", after: "stays" },
  { name: "agent-identities", root: "besideRoster", path: "agent-identities.json", kind: "file", after: "stays" },
  { name: "agent-parent-links", root: "besideRoster", path: "agent-parent-links.json", kind: "file", after: "stays" },
  { name: "start-attempts", root: "connector", path: "start-attempts-*.sqlite", kind: "sqlite", after: "stays" },
  { name: "lane-copies", root: "connector", path: "lane-copies-*.sqlite", kind: "sqlite", after: "stays" },
  { name: "corpus-operations", root: "connector", path: "corpus-operations.db", kind: "sqlite", after: "stays" },
  // These three are known from the code only: no machine has shown them yet.
  { name: "connector-gateway-keys", root: "connector", path: "gateway-keys", kind: "folder", after: "stays", keys: true },
  { name: "gateway-routes", root: "connector", path: "gateway-routes", kind: "folder", after: "stays" },
  { name: "paid-sessions", root: "connector", path: "paid-sessions", kind: "folder", after: "stays" },
  { name: "agent-profiles", root: "connector", path: "agent-profiles", kind: "folder", after: "stays" },
  { name: "fleet-mode", root: "connector", path: "fleet-mode.json", kind: "file", after: again },
  { name: "notifications", root: "notify", path: "notifications.db", kind: "sqlite", after: "stays" },
  { name: "review-places", root: "account", path: `${REVIEW_ADMISSION_DIRECTORY}/admission.sqlite`, kind: "sqlite", after: tables, inPlace: true },
  { name: "review-history", root: "history", path: "", kind: "sqlite", after: tables, inPlace: true },
  // `resume_agents_on_restore`, all that Cairn writes here, is this file's form: a pair with the config's restartResume, which
  // goes back. So the file goes back when the update changed that setting, and else keeps what a person changed in it.
  { name: "herdr-config", root: "herdr", path: "config.toml", also: ["config.toml.cairn-member-restore.json"], kind: "file", after: "stays" },
  { name: "config", root: "config", path: "config.json", kind: "file", after: admission, keys: true },
  { name: "config-before-upgrade", root: "config", path: "config.json.pre-upgrade", kind: "file", after: installer, keys: true },
  { name: "config-local-cutover", root: "config", path: CONFIG_FILE_NAME + HOST_CUTOVER_SUFFIX, kind: "file", after: installer, keys: true },
  { name: "setup-answers", root: "config", path: "setup-answers.json", kind: "file", after: followed },
  { name: "tunnel-config", root: "config", path: "cloudflared.yml", kind: "file", after: installer },
  { name: "publisher-config", root: "publisher", path: "config.json", kind: "file", after: installer, keys: true },
  { name: "install-record", root: "state", path: "install-record.json", kind: "file", after: installer },
  { name: "credentials", root: "state", path: "credentials", kind: "folder", after: "refuses", keys: true },
  { name: "service-launchers", root: "state", path: "launchers", kind: "folder", after: installer },
  { name: "command", root: "commands", path: "cairn.cmd", also: ["cairn", "cairn.mjs"], kind: "file", after: published },
  { name: "other-commands", root: "commands", path: "cairn-connector.cmd", also: ["cairn-connector", "cairn-connector.mjs",
    "cairn-review-credential-owner.cmd", "cairn-review-credential-owner", "cairn-review-credential-owner.mjs"], kind: "file", after: published },
  { name: "command-record", root: "launcher", path: "tools/launcher.json", also: ["tools/checkout.json"], kind: "file", after: published },
];

/** The update program writes it, under its own copy of this name, and the sidecar reads it. */
export const UPDATE_NOTICE_FILE_NAME = "update-notice.json";
export const HOST_UPDATE_HOLD_FILE_NAME = "host-update-hold.json";

export type HostUpdateHold = Readonly<{ kind: "hold"; pointerPath: string; reread: () => Promise<HostUpdateHold | typeof noHold> }> & (
  | Readonly<{ digest: string; journalPath: string; decisionPath: string }>
  | Readonly<{ unreadableReason: string }>
);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const fields = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const noHold = { kind: "none" } as const;
export const hostUpdateDecisionPath = (journalPath: string): string => join(dirname(journalPath), "decision.json");

const hex = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.length === length && /^[a-f0-9]+$/iu.test(value);

async function updateDecisionIsOpen(path: string, onError: (error: unknown) => void): Promise<boolean> {
  try {
    const { word } = JSON.parse(await readFile(path, "utf8")) as { word?: unknown };
    if (word !== "open" && word !== "go back" && word !== "pending failure") throw new Error("Invalid host update decision");
    return word === "open";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") onError(error);
    return false;
  }
}

async function clearUpdateHold(pointerPath: string, onError: (error: unknown) => void): Promise<void> {
  await unlink(pointerPath).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") onError(error); });
}

export async function readHostUpdateHold(stateDir: string, releaseBuild: string | undefined, nodeId: string,
  onError: (error: unknown) => void = console.error, checkDecision = true): Promise<HostUpdateHold | typeof noHold> {
  const pointerPath = join(stateDir, HOST_UPDATE_HOLD_FILE_NAME);
  const base = { kind: "hold", pointerPath, reread: () => readHostUpdateHold(stateDir, releaseBuild, nodeId, onError, false) } as const;
  const unreadable = (unreadableReason: string): HostUpdateHold => ({ ...base, unreadableReason });
  let pointer: unknown;
  try { pointer = JSON.parse(await readFile(pointerPath, "utf8")); }
  catch (error) { return errorCode(error) === "ENOENT" ? noHold : unreadable(`Cannot read the host update pointer: ${String(error)}`); }
  if (!fields(pointer, ["digest", "journalPath", "targetSha", "nodeId"]) || !hex(pointer.digest, 64)
    || !hex(pointer.targetSha, 40) || !nonblank(pointer.journalPath)
    || !nonblank(pointer.nodeId)) return unreadable("Invalid host update pointer");
  if (pointer.nodeId !== nodeId) return noHold;
  const { digest, journalPath } = pointer;
  const journal = await readRunJournal(journalPath);
  if (journal.kind !== "run") return unreadable(journal.kind === "unreadable" ? journal.cause : "Host update journal is missing");
  if (journal.run.run !== "host-update" || journal.run.id !== digest) return unreadable("Host update journal does not match the pointer");
  if (journal.run.end !== null) return noHold;
  if (!hex(releaseBuild, 40)) return unreadable("Host update build is unknown");
  if (pointer.targetSha.toLowerCase() !== releaseBuild.toLowerCase()) return noHold;
  const decisionPath = hostUpdateDecisionPath(journalPath);
  if (!checkDecision || !await updateDecisionIsOpen(decisionPath, onError)) return { ...base, digest, journalPath, decisionPath };
  await clearUpdateHold(pointerPath, onError);
  return noHold;
}

export async function pollUpdateHoldOpen(hold: HostUpdateHold, signal: AbortSignal, intervalMs = 250,
  onError: (error: unknown) => void = console.error): Promise<void> {
  let nextLog = 0;
  const report = (error: unknown) => {
    const now = performance.now();
    if (now >= nextLog) { nextLog = now + PROGRAM_RUN_SEEN_EVERY_MILLISECONDS; onError(error); }
  };
  while (!signal.aborted) {
    const current = await hold.reread();
    if (current.kind === "none") return;
    if ("decisionPath" in current && await updateDecisionIsOpen(current.decisionPath, report)) {
      if (signal.aborted) break;
      await clearUpdateHold(hold.pointerPath, onError);
      return;
    }
    await delay(intervalMs, undefined, { signal });
  }
  signal.throwIfAborted();
}


const leftAlone = (why: string, places: Readonly<Partial<Record<PlaceRoot, readonly string[]>>>) =>
  Object.entries(places).flatMap(([root, paths]) => paths.map((path) => ({ root: root as PlaceRoot, path, why })));

/** What a way back leaves alone, with everything under it, and why. A save names every path that is on neither list. */
export const HOST_STATE_LEFT_ALONE: readonly Readonly<{ root: PlaceRoot; path: string; why: string; matchFile?: (name: string) => boolean }>[] = [
  ...leftAlone("Install sweeps staging files before recovering an interrupted cutover.", { config: [`${CONFIG_FILE_NAME}${HOST_CUTOVER_SUFFIX}.*.tmp`] }),
  ...leftAlone("Per-chat Claude settings and session data.", { connector: [APP_AGENT_CHATS_DIRECTORY] }),
  ...leftAlone("Disposable ticket readings.", { fleet: ["", "-wal", "-shm", "-journal"].map(side => DESIGN_DECISION_READINGS_SUFFIX + side) }),
  ...leftAlone("Records that a person-check key has been active on this host.", { state: [PERSON_CHECK_LATCH_FILE_NAME] }),
  { root: "state", path: `${PERSON_CHECK_WEB_LATCH_PREFIX}*`, why: "Records when a web key takes effect.", matchFile: isPersonCheckWebLatchFile },
  ...leftAlone("A key recovery permit tied to a live sign-in code.", { state: [PERSON_CHECK_RECOVERY_FILE_NAME, `${PERSON_CHECK_RECOVERY_LOCK_FILE_NAME}*`] }),
  // review-round-overrides is owned by packages/connector/src/review-round-destination.ts.
  ...leftAlone("It holds the operator's yes.", { state: ["host-record.json", "host-move-yes.json"], account: ["review-round-overrides"] }),
  ...leftAlone("The move plan and retained view.", { state: ["host-move.json", HOST_MOVE_VIEW_FILE_NAME] }),
  ...leftAlone("One question of a move and its answer, gone once it is read.", { state: ["move-question.json", "move-answer.json"] }),
  ...leftAlone("It tells open pages that an update begins, and is gone when the update ends.", { state: [UPDATE_NOTICE_FILE_NAME, HOST_UPDATE_HOLD_FILE_NAME] }),
  ...leftAlone("It tells the operator why this host does not start.", { state: ["host-fault.json", "host-fault-reported.json"] }),
  ...leftAlone("It keeps this machine's gateways closed.", { state: ["gateway-fault.json"] }),
  ...leftAlone("The corpus is the person's own content, with its keys and its backup.", {
    state: ["corpus*", "authoring", "deploy-keys.json", "keys", "backup", ".corpus-auth-*", `${CORPUS_STAGING_FOLDER_PREFIX}*`], publisher: ["id_ed25519*", "bin"],
  }),
  ...leftAlone("Setup's own progress.", { state: ["setup-lock.db*", "setup-parts.json", "setup-known-hosts.json"], config: ["final-check", "macos-screen-recording"] }),
  ...leftAlone("Only setup writes it: the tunnel's key, and the WSL holder with its task.", { state: ["setup-cloudflare"], launcher: ["setup"] }),
  ...leftAlone("The next install points Cairn's entry there at its own release. A restore names an entry that is gone, because no install adds it again.", { home: [".claude.json", ".codex/config.toml"] }),
  ...leftAlone("It names what other programs hold.", { state: ["mcp-registration.json"], launcher: ["git-credential-helpers.json", "bootstrap-installs.json", "install-receipt.jsonl"] }),
  ...leftAlone("Logs only grow.", { state: ["logs"], config: ["logs"], notify: ["notifications.log*"], launcher: ["logs"] }),
  ...leftAlone("The gateways keep their own sign-ins.", { state: ["model-gateway"], config: ["codex-lb-*.json"] }),
  ...leftAlone("A program goes on or goes back from it after a break.", { state: ["program-runs"] }),
  ...leftAlone("Only a gateway move writes it, to undo itself.", { state: [`${GATEWAY_ROLE_SAVED_FILE}*`, `${GATEWAY_MOVE_STATE_FILE}*`] }),
  ...leftAlone("A followed move, finished at the next start.", { connector: ["fleet-gateway-change.json"] }),
  ...leftAlone("Review runs go on during an update.", {
    state: ["review-runs", "review-unsent", REVIEW_NO_CHECKOUT_DIRECTORY, `${APPROACH_RUN_STAGING_PREFIX}*`],
    account: [
      "review-runs", "review-adapter-*", `.${REVIEW_ADMISSION_DIRECTORY}-*`,
      `${REVIEW_ADMISSION_DIRECTORY}/installation.json`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_SEAT_CREDENTIALS_PREFIX}*.json`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_SEAT_CREDENTIALS_PREFIX}*.json.*.tmp`,
      REVIEW_SCRATCH_DIRECTORY,
      REVIEW_CREDENTIALS_DIRECTORY,
    ],
    connector: ["judge-handoff"],
  }),
  // atomic-sessions is owned by packages/host-service/src/windows-atomic-directory.ts.
  ...leftAlone("Running Windows atomic sessions, for setup and reviews.", { launcher: ["atomic-sessions"] }),
  ...leftAlone("Temporary inbox initialization files.", { state: [`${DIRECTOR_INBOX_STAGING_PREFIX}*`] }),
  ...leftAlone("Commands that agents still run.", { state: ["run-and-notify"] }),
  ...leftAlone("Uninstall reads it, and it only grows.", { state: ["narrowed-folders"] }),
  ...leftAlone("Agents' own commands write it.", { state: ["ask-receipts"], connector: ["lane-starts.sqlite*"] }),
  ...leftAlone("The agents' own hooks and tools write it.", {
    account: ["agent-auth*", "agent-usage.json", "agent-start-hits.jsonl", "ask-gate", "codex-compaction", "context-usage", "heavy-*", "herdr-state-*"],
  }),
  ...leftAlone("Programs and releases beside the link.", { launcher: ["tools/*-*", "tools/gh", "tools/pnpm", "tools/cloudflared", "tools/bootstrap.lock", "tools/releases"], commands: ["herdr.pre-sign"], account: ["herdr-signing"] }),
  ...leftAlone("Herdr's own, except its config.", { herdr: ["*"] }),
  ...leftAlone("A host update runs only on Windows.", { state: ["services"], home: ["Library/LaunchAgents", ".codex/hooks.json", `.codex/${CODEX_PROFILE_FOLDER_NAME}`] }),
  ...leftAlone("Another program's, or a cache that fills again.", { home: [".cm/*", `.cache/${CONFIG_DIRECTORY_NAME}`, SETUP_PROBE_DIRECTORY, ".gemini/*"],
    state: [`${LANE_MODEL_SETTINGS_CACHE_PREFIX}*.json`, `${REVIEW_MODEL_SETTINGS_CACHE_PREFIX}*.json`] }),
  ...leftAlone("A lock.", {
    state: ["install-lock*", "notification-lock.db*", `${LANE_MODEL_SETTINGS_CACHE_PREFIX}*.json.lock*`, `${REVIEW_MODEL_SETTINGS_CACHE_PREFIX}*.json.lock*`],
    account: [
      "*-lock.db*",
      `${REVIEW_ADMISSION_DIRECTORY}/launch.lock`,
      `${REVIEW_ADMISSION_DIRECTORY}/launch.lock-journal`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_RESERVATION_LOCK_PREFIX}*.lock`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_RESERVATION_LOCK_PREFIX}*.lock-journal`,
    ],
    launcher: ["tools/launcher.lock.db*"], fleet: [".run-lock*", ".lock*", ".tracked-work.hold*", ".reclaim"],
    connector: ["node-*", "herdr-upgrade-lock.db*"], config: ["*.lock*"],
  }),
  ...leftAlone("Left by a write that stopped.", { state: ["*.tmp"], connector: ["*.tmp"], publisher: ["*.tmp"], fleet: ["*.tmp", ".next", "*.restore*", "*.original*"], config: ["*.tmp", "*.installing", "*.stale", "*.member-backup"] }),
  ...leftAlone("Pictures that a restore kept with a changed store.", { fleet: ["*.changed-*.sent-images"] }),
  ...leftAlone("Made at each start.", { connector: ["*.sock", "*-ingress-port", "env-probe.json", "pane-harness-*", "agy-settings*.json", "lane-bin"] }),
  ...leftAlone("Running agents read it.", { connector: ["claude-settings", "gemini-windows"] }),
  ...leftAlone("Nothing reads it any more.", { state: ["gemini-gateway-capabilities.json"] }),
  ...leftAlone("The corpus publisher makes it again.", { connector: ["corpus-publication.json"] }),
  // The rest is known from the code only: no machine has shown it yet.
  ...leftAlone("Running agents read it.", { connector: ["claude-agent-profiles", "*-profile-*", "launchers-*", "attachments"] }),
  ...leftAlone("Measurements made on demand.", {
    connector: ["lane-calibration"],
    account: [
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_CALIBRATION_RESULTS_DIRECTORY}`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_CALIBRATION_RECOVERY_PREFIX}*.json`,
      `${REVIEW_ADMISSION_DIRECTORY}/${REVIEW_CALIBRATION_RECOVERY_PREFIX}*.json.*.tmp`,
    ],
  }),
  ...leftAlone("Only a member's move to another host writes it.", { state: ["member-handoff.json", "retained-member-ownership.json"] }),
  // review/adapter.json is owned by packages/connector/src/yo-adapter/paths.ts.
  ...leftAlone("The operator puts it there; Cairn only reads it.", {
    config: ["grafana-cloud.env", "review/adapter.json"],
    account: [`${REVIEW_ADMISSION_DIRECTORY}/${FLEET_REVIEW_TOKEN_FILE_NAME}`],
  }),
  ...leftAlone("Muse account limit readings and refusals.", { connector: [MUSE_LIMITS_FILE] }),
  ...leftAlone("Google account limit readings and refusals; deleting it lifts a refusal.", { connector: ["google-limits.json"] }),
  ...leftAlone("Host LAN TLS certs and keys stay outside state/credentials; member WAN-confirmed pin and local lane proxy socket belong to the connector.", {
    state: [HOST_LAN_STATE_DIRECTORY],
    connector: [MEMBER_HOST_IDENTITY_FILE_NAME, LANE_PROXY_SOCKET_NAME],
  }),
];

/** Cairn's own folders. The others are Herdr's or a person's, so an unknown name there says nothing. */
const OWN_FOLDERS: readonly PlaceRoot[] = ["state", "account", "connector", "config", "publisher", "notify", "launcher", "commands", "home"];

type FolderReader = (folder: string) => readonly Readonly<{ name: string; folder: boolean; file?: boolean }>[];

const readFolder: FolderReader = (folder) => {
  try { return readdirSync(folder, { withFileTypes: true }).map((entry) => ({ name: entry.name, folder: entry.isDirectory(), file: entry.isFile() })); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

const plain = (path: string): string => path.replaceAll("\\", "/");
const matcher = (path: string, end = ""): RegExp =>
  new RegExp(`^${path.split("*").map((part) => part.replace(/[.\\+?^${}()|[\]]/gu, "\\$&")).join("[^/]*")}${end}$`, "iu");

/** The end of a name that a restore gave: what a stop left beside a listed file, and what somebody changed since. */
export const LEFT_BY_A_RESTORE = "\\.(?:original|restore|changed-\\d+(?:-wal|-shm|-journal)?)";

/** What Cairn's folders hold that is on neither list. `home` is read only when it is given. A folder is opened only on the way to a listed path. */
export function unlistedHostState(roots: HostStateRoots, read: FolderReader = readFolder): string[] {
  const listed: RegExp[] = [], filesOnly: { at: string; check: (name: string) => boolean }[] = [], above = new Set<string>(), found: string[] = [], opened = new Set<string>();
  const add = (root: PlaceRoot, path: string, end?: string): void => {
    const at = roots[root];
    if (at === undefined) return;
    const names = plain(hostStatePath(root, at, path));
    listed.push(matcher(names, end));
    names.split("/").forEach((_name, index, all) => { above.add(all.slice(0, index).join("/")); });
  };
  for (const { root, path, also = [], kind } of HOST_STATE) for (const each of [path, ...also]) add(root, each, `${kind === "sqlite" ? "(?:-wal|-shm|-journal)?" : ""}(?:${LEFT_BY_A_RESTORE})?`);
  for (const { root, path, matchFile } of HOST_STATE_LEFT_ALONE) {
    const at = roots[root];
    if (matchFile === undefined) add(root, path);
    else if (at !== undefined) filesOnly.push({ at: plain(at), check: matchFile });
  }
  const leads = [...above].map((path) => matcher(path));
  const open = (folder: string, prefix = ""): void => {
    if (opened.has(folder.toLowerCase())) return;
    opened.add(folder.toLowerCase());
    for (const entry of read(folder)) {
      if (!entry.name.startsWith(prefix)) continue;
      const path = `${folder}/${entry.name}`;
      if (listed.some((expression) => expression.test(path))) continue;
      if ((entry.file ?? !entry.folder) && filesOnly.some(({ at, check }) => folder === at && check(entry.name))) continue;
      if (entry.folder && leads.some((expression) => expression.test(path))) open(path);
      else found.push(path);
    }
  };
  for (const root of OWN_FOLDERS) if (roots[root] !== undefined) open(plain(roots[root]));
  // The config can put the fleet file into a folder that is not Cairn's.
  const [, folder, name] = /^(.*)\/(.*)$/u.exec(plain(roots.fleet ?? "")) ?? [];
  if (folder !== undefined) open(folder, name);
  return found;
}
