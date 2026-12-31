/** GitHub's web origin, for links the browser opens. */
export const GITHUB_WEB_ORIGIN = "https://github.com";
export const GITHUB_API_ORIGIN = "https://api.github.com";
/**
 * Every name people have seen the product under, oldest first. Append a new name and keep the others:
 * setup finds its Cloudflare application by them, and writes the first.
 */
export const PRODUCT_NAMES = ["Cairn", "Tidewaiter", "Harborwall"] as const;
/** The name people see. No "a", plural or new capitals around it: a later name may not take them. */
export const PRODUCT_NAME: string = PRODUCT_NAMES.at(-1)!;
/** The repository Cairn's own source lives in. */
export const CAIRN_SOURCE_REPOSITORY = "trig-point/cairn";
/** The private repository Install runs are dispatched in and read from. */
export const INSTALL_REPOSITORY = "trig-point/cairn-install-ops";
/** The names Cairn's commands are typed with. */
export const CAIRN_PROGRAMS: readonly string[] = ["cairn"];
export const HOST_INSTALL_MODES = ["local", "web-address"] as const;
export const NEEDS_WEB_ADDRESS = "Needs a web address";
export const SETUP_CONNECT_COMMAND = "cairn setup connect";
const PROFILE_MODE_FLAGS = ["--host", "--lane", "--member", "--codex"];

/**
 * The program of a Cairn command line and the words behind it that can name a command.
 * Nothing else of the line, which may hold a credential, may leave the page.
 */
export function cairnCommandWords(line: string): readonly string[] | undefined {
  const [program, ...rest] = line.trim().split(/\s+/u);
  if (program === undefined || !CAIRN_PROGRAMS.includes(program)) return undefined;
  const end = rest.findIndex((word, at) => !/^[a-z][a-z-]*$/u.test(word)
    && !(at === 1 && rest[0] === "profile" && PROFILE_MODE_FLAGS.includes(word)));
  return [program, ...(end === -1 ? rest : rest.slice(0, end))];
}
/** The agent rules and tools every machine installs. Its default branch is master. */
export const AGENT_CONFIG_REPOSITORY = "trig-point/agent-config";
// Our repositories are moving: a comparison takes the present address and the next one, in lower case.
export const CAIRN_SOURCE_REPOSITORIES: readonly string[] = [CAIRN_SOURCE_REPOSITORY, "tidewaiter/harborwall"];
export const AGENT_CONFIG_REPOSITORIES: readonly string[] = [AGENT_CONFIG_REPOSITORY, "tidewaiter/agent-config"];
export const INSTALL_REPOSITORIES: readonly string[] = [INSTALL_REPOSITORY, "tidewaiter/cairn-install-ops"];
/** GitHub answers with a repository's new name even when asked by its old one. */
export function isSameRepository(asked: string, answered: string): boolean {
  const names = [asked.toLowerCase(), answered.toLowerCase()] as const;
  return names[0] === names[1]
    || [CAIRN_SOURCE_REPOSITORIES, AGENT_CONFIG_REPOSITORIES, INSTALL_REPOSITORIES].some(ours => names.every(name => ours.includes(name)));
}
export const isCairnSourceRepository = (name: string): boolean => CAIRN_SOURCE_REPOSITORIES.includes(name.toLowerCase());
export const SOURCE_REVISION_INPUT_FILE_NAME = "SOURCE_SHA.txt";
/** Beside SOURCE_SHA.txt in a release: the address its installer bundle is downloaded from. */
export const BOOTSTRAP_URL_FILE_NAME = "BOOTSTRAP_URL.txt";
export const BUILD_CAPABILITIES_FILE = "BUILD_CAPABILITIES.json";
/** The one GitHub pre-release that holds every build's files. */
export const BUILDS_TAG = "builds";
/** Who the build job uploads as. A file anyone else put there counts for nothing. */
export const BUILD_UPLOADER = "github-actions[bot]";
export function archiveName(commit: string): string {
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error(`Not a full commit SHA: ${commit}`);
  return `cairn-${commit}.tar.gz`;
}
export function bootstrapName(commit: string): string {
  return archiveName(commit).replace("cairn-", "cairn-bootstrap-");
}
export const BOOTSTRAP_DEFER_LAUNCHER = "CAIRN_BOOTSTRAP_DEFER_LAUNCHER";
export const BOOTSTRAP_LAUNCHER_CAPABILITY = "cairn-bootstrap-deferred-launcher-v1";
export const CONFIRM_SAVED_ANSWERS_OPTION = "confirm-saved-answers";
export const CONFIRM_SAVED_ANSWERS_FLAG = `--${CONFIRM_SAVED_ANSWERS_OPTION}`;
// Run 44674916462 spent about 21 ms per file reading 5,595 files. Allow 32 in flight to overlap those waits.
export const RELEASE_IO_CONCURRENCY = 32;
export const HERDR_SIGNING_IDENTITY_NAME = "herdr local code signing";
export const HERDR_SIGNING_IDENTIFIER = "herdr";
export const HERDR_SIGNING_DIRECTORY_NAME = "herdr-signing";
export const HERDR_SIGNING_LOCK_NAME = "sign.lock";
export const HERDR_SIGNING_CREATION_MARKER_NAME = "creation-pending.json";
export const HERDR_SIGNING_SWAP_MARKER_NAME = "swap-pending.json";
export const HERDR_SIGNING_ROLLBACK_SUFFIX = ".pre-sign";
export const HERDR_SIGNING_ROLLBACK_RECORD_PREFIX = "rollback-";
export const HERDR_SIGNING_TOOL_CEILING_MS = 60_000;
export const HERDR_SIGNING_KEYCHAIN_DUMP_CEILING_MS = 300_000;
export const HERDR_SIGNING_KEYCHAIN_DUMP_OUTPUT_LIMIT_BYTES = 16_777_216;
export const HERDR_SIGNING_SECURITY_PROGRAM = "/usr/bin/security";
export const HERDR_SIGNING_CODESIGN_PROGRAM = "/usr/bin/codesign";
export const HERDR_SIGNING_OPENSSL_PROGRAM = "/usr/bin/openssl";
export const HERDR_SIGNING_OSASCRIPT_PROGRAM = "/usr/bin/osascript";
export const HERDR_SIGNING_PLUTIL_PROGRAM = "/usr/bin/plutil";
export const HERDR_SIGNING_TOOL_PATH = "/usr/bin:/bin";
export const SOURCE_REVISION_FILE_NAME = "source-sha.txt";
export const SOURCE_REVISION_URL_PATH = "/" + SOURCE_REVISION_FILE_NAME;
export const CONNECTOR_RESTART_COMMAND = "cairn-connector restart";
export const CONNECTOR_UPLINK_PATH = "/connector";
/** The config key a host sets to connect Linear; `not-configured` refusals name it in `configKey`. */
export const LINEAR_CONFIG_KEY = "sidecar.linear";
/** Days without progress before a project of each importance tier reads as stale; the one place to change them. */
export const DEFAULT_NEGLECT_DAYS: Readonly<Record<string, number>> = { now: 3, next: 7, later: 14 };
export const SPAWN_ACTION_CAPABILITIES = [
  "workspace.create",
  "agent.start",
  "pane.occupancy",
  "pane.readiness",
  "pane.close",
] as const;
export const DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS = 15_000;
/** How long a working agent has to finish its step; the operator's switch waits, never interrupts. */
export const RESTART_WRAP_UP_WAIT_MS = 600_000;
/** How long an agent has to leave the feed after its exit command, session-end hooks included. */
export const RESTART_STOP_WAIT_MS = 60_000;
/** Used when a config has no `connector.supervisor`; each is the name install gives the connector job. */
export const DEFAULT_CONNECTOR_SUPERVISOR_TARGETS = {
  darwin: { kind: "launchd", label: "cairn.connector" },
  win32: { kind: "windows-task", taskName: "cairn-connector" },
} as const;
/** Legacy recognition only: before CAI-2830 the Mac connector job was `<reverse domain>.cairn-connector`; the current label never matches. */
export const LEGACY_CONNECTOR_LAUNCHD_LABEL = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\.cairn-connector$/u;
export const CONNECTOR_SUPERVISOR_EXECUTABLES = {
  launchd: "launchctl",
  windowsTask: "powershell.exe",
  systemdUser: "systemctl",
} as const;
/** A systemd user unit's name as config and install records hold it: no `.service`, which the supervisor adds. */
export const SYSTEMD_USER_UNIT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
export const SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN = /\.(?:service|socket|device|mount|automount|swap|target|path|timer|slice|scope)$/iu;
// systemd's UNIT_NAME_MAX is 256 bytes including the terminator, and ".service" is appended.
export const SYSTEMD_USER_UNIT_NAME_MAX_LENGTH = 255 - ".service".length;
export const SETUP_GITHUB_ED25519_PIN = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";
/** Bounds shared by every loopback webhook listener; each listener sets its own body limit. */
export const WEBHOOK_LISTENER_LIMITS = Object.freeze({
  headerBytes: 8192,
  connections: 16,
  requestMilliseconds: 5_000,
});

/** `cairn install` and `cairn setup` installed everything but left agents to resume by hand; the bootstrap counts it as installed. */
export const HERDR_MANUAL_RESUME_EXIT_CODE = 5;
/** `cairn install --role host` saw a host input change after `--check` or could not complete the comparison, and stopped before changing Cairn's files or tasks. */
export const HOST_STATE_CHANGED_EXIT_CODE = 6;

export const HOST_STATE_RESTORE_WAIT_EXIT_CODE = 7;
export const HOST_STATE_RESTORE_READY = "Host-state restore can begin";
