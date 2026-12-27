/** Everything on a host that an update can change. A way back after a failed update puts back exactly these. */

/** `fleet`: the path follows the fleet state file's own name. The other roots are folders. */
export type HostStateRoot = "fleet" | "state" | "connector" | "config" | "publisher" | "notify" | "launcher" | "history";

export type HostStateEntry = Readonly<{
  /** Its name in a saved set and in what the way back says. */
  name: string;
  root: HostStateRoot;
  /** Path under the root; one `*` stands for part of a file name. */
  path: string;
  kind: "sqlite" | "file" | "folder";
  /** Who writes it. */
  owner: "sidecar" | "connector" | "notify" | "installer" | "review runs";
  /** A person's or an agent's words can be in it, so the way back refuses if it changed since the save. */
  refuseIfChanged?: true;
  /** Written into the same file, and only when the update changed its schema: its file identity is pinned. */
  inPlace?: true;
  /** Holds keys: written back for this account only. */
  keys?: true;
  /**
   * The live file stays and the saved one is used only if it is missing: the other side holds the new key, or a person
   * entered it. A build that changes the file's form takes this off, because the old release could not read it.
   */
  stays?: true;
  /** Its files never change once written and can reach gigabytes, so a save links them instead of copying. */
  linked?: true;
}>;

const beside = (name: string, path: string, kind: HostStateEntry["kind"], more: Partial<HostStateEntry> = {}): HostStateEntry =>
  ({ name, root: "fleet", path, kind, owner: "sidecar", ...more });

export const HOST_STATE: readonly HostStateEntry[] = [
  beside("fleet-registry", "", "file", { refuseIfChanged: true }),
  beside("tracked-work", ".tracked-work", "sqlite", { refuseIfChanged: true }),
  beside("operator-asks", ".operator-asks", "sqlite", { refuseIfChanged: true }),
  beside("operator-rulings", ".operator-rulings", "sqlite", { refuseIfChanged: true }),
  beside("director-inbox", ".director-inbox.sqlite", "sqlite", { refuseIfChanged: true }),
  beside("lane-attempts", ".lane-attempts.sqlite", "sqlite", { refuseIfChanged: true }),
  beside("ask-output", ".operator-ask-output", "sqlite"),
  beside("sender-identity", ".sender-identity.sqlite", "sqlite"),
  beside("session-tickets", ".session-tickets.sqlite", "sqlite"),
  beside("turn-completions", ".turn-completions.sqlite", "sqlite"),
  beside("terminals", ".terminals.sqlite", "sqlite"),
  beside("webhooks", ".webhooks", "sqlite"),
  beside("images", ".sent-images", "folder", { linked: true }),
  beside("review-line", ".review-line.json", "file"),
  beside("architecture", ".architecture.json", "file"),
  beside("machine-reports", ".machine-reports.json", "file"),
  beside("gateway-instance", ".gateway-instance.json", "file"),
  beside("gateway-key-state", ".gateway-keys.json", "file"),
  { name: "glossary", root: "state", path: "glossary-cache.json", kind: "file", owner: "sidecar" },
  { name: "github-access", root: "state", path: "github-access", kind: "folder", owner: "sidecar", keys: true, stays: true },
  { name: "linear-connections", root: "state", path: "linear-connections", kind: "folder", owner: "sidecar", keys: true, stays: true },
  { name: "linear-webhooks", root: "state", path: "linear-webhooks", kind: "folder", owner: "sidecar", keys: true, stays: true },
  { name: "install-admission", root: "state", path: "install-admission", kind: "folder", owner: "sidecar" },
  { name: "lane-templates", root: "config", path: "lane-templates.json", kind: "file", owner: "sidecar" },
  { name: "start-attempts", root: "connector", path: "start-attempts-*.sqlite", kind: "sqlite", owner: "connector" },
  { name: "corpus-operations", root: "connector", path: "corpus-operations.db", kind: "sqlite", owner: "connector" },
  { name: "fleet-mode", root: "connector", path: "fleet-mode.json", kind: "file", owner: "installer" },
  { name: "connector-gateway-keys", root: "connector", path: "gateway-keys", kind: "folder", owner: "connector", keys: true, stays: true },
  { name: "gateway-routes", root: "connector", path: "gateway-routes", kind: "folder", owner: "connector" },
  { name: "paid-sessions", root: "connector", path: "paid-sessions", kind: "folder", owner: "connector" },
  { name: "agent-profiles", root: "connector", path: "agent-profiles", kind: "folder", owner: "connector" },
  { name: "agent-identities", root: "config", path: "agent-identities.json", kind: "file", owner: "connector" },
  { name: "agent-parent-links", root: "config", path: "agent-parent-links.json", kind: "file", owner: "connector" },
  { name: "notifications", root: "notify", path: "notifications.db", kind: "sqlite", owner: "notify" },
  { name: "review-places", root: "state", path: "review-admission/admission.sqlite", kind: "sqlite", owner: "review runs", inPlace: true },
  { name: "review-history", root: "history", path: "", kind: "sqlite", owner: "review runs", inPlace: true },
  { name: "config", root: "config", path: "config.json", kind: "file", owner: "installer", keys: true },
  { name: "config-before-upgrade", root: "config", path: "config.json.pre-upgrade", kind: "file", owner: "installer", keys: true },
  { name: "tunnel-config", root: "config", path: "cloudflared.yml", kind: "file", owner: "installer" },
  { name: "publisher-config", root: "publisher", path: "config.json", kind: "file", owner: "installer", keys: true },
  { name: "install-record", root: "state", path: "install-record.json", kind: "file", owner: "installer" },
  { name: "credentials", root: "state", path: "credentials", kind: "folder", owner: "installer", keys: true },
  { name: "service-launchers", root: "state", path: "launchers", kind: "folder", owner: "installer" },
  { name: "command", root: "launcher", path: "bin/cairn.cmd", kind: "file", owner: "installer" },
  { name: "command-script", root: "launcher", path: "bin/cairn.mjs", kind: "file", owner: "installer" },
  { name: "command-record", root: "launcher", path: "tools/launcher.json", kind: "file", owner: "installer" },
];

/** What a way back leaves alone, and why. A test fails for a file that is on neither list. */
export const HOST_STATE_LEFT_ALONE: readonly Readonly<{ root: HostStateRoot; path: string; why: string }>[] = [
  { root: "state", path: "host-record.json", why: "It holds the operator's yes." },
  { root: "state", path: "host-fault.json", why: "It tells the operator why this host does not start." },
  { root: "state", path: "corpus*", why: "The corpus is the person's own content." },
  { root: "state", path: "authoring", why: "The corpus is the person's own content." },
  { root: "state", path: "keys", why: "Setup makes these keys once." },
  { root: "state", path: "setup*", why: "Setup's own progress." },
  { root: "state", path: "logs", why: "Logs only grow." },
  { root: "state", path: "model-gateway", why: "The gateways keep their own sign-ins." },
  { root: "state", path: "review-*", why: "Review runs go on during an update." },
  { root: "state", path: "run-and-notify", why: "Commands that agents still run." },
  { root: "state", path: "narrowed-folders", why: "Uninstall reads it, and it only grows." },
  { root: "state", path: "install-lock*", why: "A lock." },
  { root: "state", path: "notification-lock.db*", why: "A lock." },
  { root: "state", path: "lane-starts.sqlite*", why: "Agents' own commands write it." },
  { root: "state", path: "ask-receipts", why: "Agents' own commands write it." },
  { root: "fleet", path: ".run-lock*", why: "A lock." },
  { root: "fleet", path: ".lock", why: "A lock that older releases left." },
  { root: "fleet", path: ".tracked-work.hold*", why: "A lock." },
  { root: "connector", path: "node-*", why: "A lock." },
  { root: "connector", path: "herdr-upgrade-lock.db*", why: "A lock." },
  { root: "connector", path: "*.sock", why: "Made at each start." },
  { root: "connector", path: "*-ingress-port", why: "Made at each start." },
  { root: "connector", path: "env-probe.json", why: "Made at each start." },
  { root: "connector", path: "agy-settings.json", why: "Made at each start." },
  { root: "connector", path: "lane-bin", why: "Made at each start." },
  { root: "connector", path: "claude-settings", why: "Running agents read it." },
  { root: "connector", path: "*-profile-*", why: "Running agents read it." },
  { root: "connector", path: "gemini-windows", why: "Running agents read it." },
  { root: "connector", path: "launchers-*", why: "Running agents read it." },
  { root: "connector", path: "attachments", why: "Running agents read it." },
  { root: "connector", path: "lane-calibration", why: "Measurements made on demand." },
  { root: "notify", path: "notifications.log*", why: "Logs only grow." },
];

/** The names in a state folder that are on neither list. `fleetStateName` is the fleet state file's own name, when it is in that folder. */
export function unlistedHostState(names: readonly string[], root: HostStateRoot, fleetStateName?: string): string[] {
  const listed = (at: HostStateRoot, name: string): boolean => [...HOST_STATE, ...HOST_STATE_LEFT_ALONE].some((entry) => {
    if (entry.root !== at) return false;
    const [before = "", after] = entry.path.split("/")[0]!.split("*");
    if (after !== undefined) return name.startsWith(before) && name.replace(/-(?:wal|shm|journal)$/u, "").endsWith(after);
    return name === before || "kind" in entry && entry.kind === "sqlite" && ["-wal", "-shm", "-journal"].includes(name.slice(before.length)) && name.startsWith(before);
  });
  return names.filter((name) => fleetStateName !== undefined && name.startsWith(fleetStateName)
    ? !listed("fleet", name.slice(fleetStateName.length)) : !listed(root, name));
}
