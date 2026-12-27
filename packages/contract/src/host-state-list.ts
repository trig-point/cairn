/** Everything on a host that an update can change. A way back after a failed update decides about each of these. */

/** `fleet`: the path follows the fleet state file's own name. `history` is a file. The other roots are folders. */
export type HostStateRoot = "fleet" | "state" | "account" | "connector" | "config" | "publisher" | "notify" | "launcher" | "commands" | "herdr" | "history";
/** The account's own folder holds no host state, only things a way back leaves alone. */
type PlaceRoot = HostStateRoot | "home";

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
   * `refuses`: a person's or an agent's words can be in it, so nothing goes back.
   * `stays`: the live one stays; the saved one is used if it is missing, or if the update changed its form.
   * `goesBack`: why nothing a person entered is lost.
   */
  after: "refuses" | "stays" | Readonly<{ goesBack: string }>;
  /** Written into the same file, and only when the update changed its schema: its file identity is pinned. */
  inPlace?: true;
  /** Holds keys: written back for this account only. */
  keys?: true;
  /** Its files never change once written and can reach gigabytes, so a save links them instead of copying. */
  linked?: true;
}>;

const installer = { goesBack: "Only setup and the update write it." };
const again = { goesBack: "The host writes it again." };
const admission = { goesBack: "A new machine also changes the registry, which refuses." };
const published = { goesBack: "Each installed release writes its own." };
const tables = { goesBack: "Only when the update changed its tables." };

export const HOST_STATE: readonly HostStateEntry[] = [
  { name: "fleet-registry", root: "fleet", path: "", kind: "file", after: "refuses" },
  { name: "tracked-work", root: "fleet", path: ".tracked-work", kind: "sqlite", after: "refuses" },
  { name: "operator-asks", root: "fleet", path: ".operator-asks", kind: "sqlite", after: "refuses" },
  { name: "operator-rulings", root: "fleet", path: ".operator-rulings", kind: "sqlite", after: "refuses" },
  { name: "director-inbox", root: "fleet", path: ".director-inbox.sqlite", kind: "sqlite", after: "refuses" },
  { name: "lane-attempts", root: "fleet", path: ".lane-attempts.sqlite", kind: "sqlite", after: "refuses" },
  { name: "ask-output", root: "fleet", path: ".operator-ask-output", kind: "sqlite", after: "stays" },
  { name: "sender-identity", root: "fleet", path: ".sender-identity.sqlite", kind: "sqlite", after: "stays" },
  { name: "session-tickets", root: "fleet", path: ".session-tickets.sqlite", kind: "sqlite", after: "stays" },
  { name: "turn-completions", root: "fleet", path: ".turn-completions.sqlite", kind: "sqlite", after: "stays" },
  { name: "terminals", root: "fleet", path: ".terminals.sqlite", kind: "sqlite", after: "stays" },
  { name: "webhooks", root: "fleet", path: ".webhooks", kind: "sqlite", after: "stays" },
  { name: "images", root: "fleet", path: ".sent-images", kind: "folder", after: "stays", linked: true },
  { name: "review-line", root: "fleet", path: ".review-line.json", kind: "file", after: "stays" },
  { name: "architecture", root: "fleet", path: ".architecture.json", kind: "file", after: "stays" },
  { name: "machine-reports", root: "fleet", path: ".machine-reports.json", kind: "file", after: "stays" },
  { name: "gateway-instance", root: "fleet", path: ".gateway-instance.json", kind: "file", after: again },
  { name: "gateway-key-state", root: "fleet", path: ".gateway-keys.json", kind: "file", after: again },
  { name: "glossary", root: "state", path: "glossary-cache.json", kind: "file", after: again },
  { name: "github-access", root: "state", path: "github-access", kind: "folder", after: "stays", keys: true },
  { name: "linear-connections", root: "state", path: "linear-connections", kind: "folder", after: "stays", keys: true },
  { name: "linear-webhooks", root: "state", path: "linear-webhooks", kind: "folder", after: "stays", keys: true },
  { name: "install-admission", root: "state", path: "install-admission", kind: "folder", after: admission },
  { name: "lane-templates", root: "config", path: "lane-templates.json", kind: "file", after: "stays" },
  { name: "machine-name", root: "config", path: "machine-name.json", kind: "file", after: "stays" },
  { name: "dispatch-roster", root: "config", path: "dispatch-roster.json", kind: "file", after: "stays" },
  { name: "model-settings", root: "config", path: "models.env", also: ["models.env.installed.json"], kind: "file", after: "stays" },
  { name: "agent-identities", root: "config", path: "agent-identities.json", kind: "file", after: "stays" },
  { name: "agent-parent-links", root: "config", path: "agent-parent-links.json", kind: "file", after: "stays" },
  { name: "start-attempts", root: "connector", path: "start-attempts-*.sqlite", kind: "sqlite", after: "stays" },
  { name: "corpus-operations", root: "connector", path: "corpus-operations.db", kind: "sqlite", after: "stays" },
  { name: "connector-gateway-keys", root: "connector", path: "gateway-keys", kind: "folder", after: "stays", keys: true },
  { name: "gateway-routes", root: "connector", path: "gateway-routes", kind: "folder", after: "stays" },
  { name: "paid-sessions", root: "connector", path: "paid-sessions", kind: "folder", after: "stays" },
  { name: "agent-profiles", root: "connector", path: "agent-profiles", kind: "folder", after: "stays" },
  { name: "fleet-mode", root: "connector", path: "fleet-mode.json", kind: "file", after: installer },
  { name: "notifications", root: "notify", path: "notifications.db", kind: "sqlite", after: "stays" },
  { name: "review-places", root: "account", path: "review-admission/admission.sqlite", kind: "sqlite", after: tables, inPlace: true },
  { name: "review-history", root: "history", path: "", kind: "sqlite", after: tables, inPlace: true },
  { name: "herdr-config", root: "herdr", path: "config.toml", kind: "file", after: "stays" },
  { name: "config", root: "config", path: "config.json", kind: "file", after: admission, keys: true },
  { name: "config-before-upgrade", root: "config", path: "config.json.pre-upgrade", kind: "file", after: installer, keys: true },
  { name: "setup-answers", root: "config", path: "setup-answers.json", kind: "file", after: installer },
  { name: "tunnel-config", root: "config", path: "cloudflared.yml", kind: "file", after: installer },
  { name: "publisher-config", root: "publisher", path: "config.json", kind: "file", after: installer, keys: true },
  { name: "install-record", root: "state", path: "install-record.json", kind: "file", after: installer },
  { name: "credentials", root: "state", path: "credentials", kind: "folder", after: admission, keys: true },
  { name: "service-launchers", root: "state", path: "launchers", kind: "folder", after: installer },
  { name: "command", root: "commands", path: "cairn.cmd", also: ["cairn", "cairn.mjs"], kind: "file", after: published },
  { name: "other-commands", root: "commands", path: "cairn-connector.cmd", also: ["cairn-connector", "cairn-connector.mjs",
    "cairn-review-credential-owner.cmd", "cairn-review-credential-owner", "cairn-review-credential-owner.mjs"], kind: "file", after: published },
  { name: "command-record", root: "launcher", path: "tools/launcher.json", also: ["tools/checkout.json"], kind: "file", after: published },
];

const leftAlone = (why: string, places: Readonly<Partial<Record<PlaceRoot, readonly string[]>>>) =>
  Object.entries(places).flatMap(([root, paths]) => paths.map((path) => ({ root: root as PlaceRoot, path, why })));

/** What a way back leaves alone, with everything under it, and why. A test fails for a path that is on neither list. */
export const HOST_STATE_LEFT_ALONE: readonly Readonly<{ root: PlaceRoot; path: string; why: string }>[] = [
  ...leftAlone("It holds the operator's yes.", { state: ["host-record.json"] }),
  ...leftAlone("It tells the operator why this host does not start.", { state: ["host-fault.json"] }),
  ...leftAlone("The corpus is the person's own content, with its keys and its backup.", {
    state: ["corpus*", "authoring", "deploy-keys.json", "keys", "backup", ".corpus-auth-*", ".cairn-corpus-sync-*"], publisher: ["id_ed25519*", "bin"],
  }),
  ...leftAlone("Setup's own progress.", { state: ["setup*"], config: ["final-check", "macos-screen-recording"], launcher: ["setup"] }),
  ...leftAlone("It names what other programs hold.", { state: ["mcp-registration.json"], launcher: ["git-credential-helpers.json", "bootstrap-installs.json", "install-receipt.jsonl"] }),
  ...leftAlone("Logs only grow.", { state: ["logs"], config: ["logs"], notify: ["notifications.log*"], launcher: ["logs"] }),
  ...leftAlone("The gateways keep their own sign-ins.", { state: ["model-gateway"] }),
  ...leftAlone("Review runs go on during an update.", { state: ["review-*"], account: ["review-*", ".review-admission-*"] }),
  ...leftAlone("Commands that agents still run.", { state: ["run-and-notify"] }),
  ...leftAlone("Uninstall reads it, and it only grows.", { state: ["narrowed-folders"] }),
  ...leftAlone("Agents' own commands write it.", { state: ["lane-starts.sqlite*", "ask-receipts"] }),
  ...leftAlone("Programs and releases beside the link.", { launcher: ["tools/*-*", "tools/gh", "tools/pnpm", "tools/bootstrap.lock", "tools/releases"], commands: ["herdr.pre-sign"], account: ["herdr-signing"] }),
  ...leftAlone("Herdr's own.", { herdr: ["*"] }),
  ...leftAlone("A host update runs only on Windows.", { home: ["Library/LaunchAgents"] }),
  ...leftAlone("Another program's, or a cache that fills again.", { home: [".cm/*", ".cache/cairn", ".cairn/setup-check", ".gemini/*"] }),
  ...leftAlone("A lock.", {
    state: ["install-lock*", "notification-lock.db*"], account: ["*-lock.db*"], fleet: [".run-lock*", ".lock*", ".tracked-work.hold*", ".reclaim"],
    connector: ["node-*", "herdr-upgrade-lock.db*"], config: ["*.lock*"],
  }),
  ...leftAlone("Left by a write that stopped.", { fleet: ["*.tmp", ".next"], config: ["*.tmp", "*.installing", "*.stale", "*.member-backup"] }),
  ...leftAlone("Made at each start.", { connector: ["*.sock", "*-ingress-port", "env-probe.json", "agy-settings.json", "lane-bin"] }),
  ...leftAlone("Running agents read it.", { connector: ["claude-settings", "*-profile-*", "gemini-windows", "launchers-*", "attachments"] }),
  ...leftAlone("Measurements made on demand.", { connector: ["lane-calibration"] }),
  ...leftAlone("The corpus publisher makes it again.", { connector: ["corpus-publication.json"] }),
];

const pattern = (path: string, end: string): RegExp =>
  new RegExp(`^${path.split("*").map((part) => part.replace(/[.\\+?^${}()|[\]]/gu, "\\$&")).join("[^/]*")}${end}$`, "u");

/** The paths under a root, with `/` between names, that are on neither list. */
export function unlistedHostState(paths: readonly string[], root: PlaceRoot): string[] {
  const listed = [
    ...HOST_STATE.filter((entry) => entry.root === root).flatMap(({ path, also = [], kind }) =>
      [path, ...also].map((each) => pattern(each, kind === "folder" ? "(?:/.*)?" : kind === "sqlite" ? "(?:-wal|-shm|-journal)?" : ""))),
    ...HOST_STATE_LEFT_ALONE.filter((entry) => entry.root === root).map(({ path }) => pattern(path, "(?:/.*)?")),
  ];
  return paths.filter((path) => !listed.some((expression) => expression.test(path)));
}
