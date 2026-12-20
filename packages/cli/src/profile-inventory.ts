type LineRange = readonly [first: number, last: number];

export type ProfileSource = {
  checkout: string;
  installed: string;
  destination: string;
  sourceDigest: string;
  outputDigest: string;
  lines?: readonly LineRange[];
};

export type ProfileImportInventory = {
  sources: readonly ProfileSource[];
  generated: readonly { path: string; content: string }[];
};

export const CLAUDE_HOME_DIRECTORY = ".claude";
export const SHARED_RULES_INSTALLED = "AGENTS.md";
const referenceBase = "skills/orchestrator/references";
/** Every digest and line slice below was read from this agent-config commit; re-pin them together. */
const AGENT_CONFIG_COMMIT = "88b7181460e788349b54251a68ee454dc70e6efb";

const sources: readonly ProfileSource[] = [
  {
    checkout: "shared/AGENTS.md",
    installed: SHARED_RULES_INSTALLED,
    destination: "AGENTS.md",
    lines: [[1,227],[229,232]],
    sourceDigest: "030c62ca2c81c13b6bb88581e218fe80ac3f208232125752efaea162331040ce",
    outputDigest: "6540348f9e20ecd223c51ea0f3ac26fd9b4bf06a4344c39b7fb681169ba3e482",
  },
  {
    checkout: "claude/skills/orchestrator/SKILL.md",
    installed: "skills/orchestrator/SKILL.md",
    destination: "skills/orchestrator/SKILL.md",
    lines: [[1,12],[33,38],[41,55],[94,104]],
    sourceDigest: "3fbb763134f8352dc884241e197d2f8866cb412bc54abfec71ad87ad3c6dc175",
    outputDigest: "16231c6a6f3c1da09ae26f65f69cc39642eb690fec8500229e89abc1092253fd",
  },
  {
    checkout: "claude/skills/_shared/prose-checks.md",
    installed: "skills/_shared/prose-checks.md",
    destination: "skills/orchestrator/references/prose-checks.md",
    sourceDigest: "d77d600af7aa5a6490028e57c59b5748651407fc0dafcba02afb2929e2dde566",
    outputDigest: "d77d600af7aa5a6490028e57c59b5748651407fc0dafcba02afb2929e2dde566",
  },
  {
    checkout: "claude/skills/_shared/worktree-mechanics.md",
    installed: "skills/_shared/worktree-mechanics.md",
    destination: "skills/orchestrator/references/worktree-mechanics.md",
    lines: [[1,27],[29,38]],
    sourceDigest: "72670d84a5974600fa63345abd8477a90a638631be43cd1ec03979931afe6bf5",
    outputDigest: "9c2d70c4ce81716cd2c668760ec393d43b31852881cc061e5639950d72459f9a",
  },
  {
    checkout: "claude/skills/_shared/merge-landing-check.md",
    installed: "skills/_shared/merge-landing-check.md",
    destination: "skills/orchestrator/references/merge-landing-check.md",
    sourceDigest: "eac361f1c16c00ebb69e2c360a84a6531d66ff5662f4a70281328911c0ddb78e",
    outputDigest: "eac361f1c16c00ebb69e2c360a84a6531d66ff5662f4a70281328911c0ddb78e",
  },
  {
    checkout: "claude/skills/_shared/testing-rules.md",
    installed: "skills/_shared/testing-rules.md",
    destination: "skills/orchestrator/references/testing-rules.md",
    lines: [[1,86]],
    sourceDigest: "a44435b6843e388aaaf5ae5cb1356ea6827b567c8e9451f6da686b070c442523",
    outputDigest: "dd709a9951f9a351157f7d811acc278925adb2faec44398a1dad646c1d697a79",
  },
  {
    checkout: "claude/skills/_shared/claude-config-settings-churn.md",
    installed: "skills/_shared/claude-config-settings-churn.md",
    destination: "skills/orchestrator/references/claude-config-settings-churn.md",
    lines: [[1,20],[22,94]],
    sourceDigest: "42f794140b8ff33c7f66ed06826c13b39c3286a674ef4506f73297a673165eaf",
    outputDigest: "7f101bdeefd44b5ecbadd0f872bbec4e389b8bcd8eafd538b6e47c5834465516",
  },
  {
    checkout: "claude/skills/_shared/telemetry-emission-contract.md",
    installed: "skills/_shared/telemetry-emission-contract.md",
    destination: "skills/orchestrator/references/telemetry-emission-contract.md",
    sourceDigest: "49d380e200e25abdfc63034a97a564de41a2271d7223fd259d30e5123c331d59",
    outputDigest: "49d380e200e25abdfc63034a97a564de41a2271d7223fd259d30e5123c331d59",
  },
  {
    checkout: "claude/skills/_shared/agent-dispatch-invariants.md",
    installed: "skills/_shared/agent-dispatch-invariants.md",
    destination: "skills/orchestrator/references/agent-dispatch-invariants.md",
    sourceDigest: "f1e2f251091773203a8d74401a213cb622ce1ad37f6eec6584244e2a0dbfdbf5",
    outputDigest: "f1e2f251091773203a8d74401a213cb622ce1ad37f6eec6584244e2a0dbfdbf5",
  },
];

const catalog = [
  {
    owner: "Cairn release",
    disposition: "Installed command",
    entries: ["cairn lane start", "Cairn spawn relay and observed brief delivery"],
  },
  {
    owner: "agent-config",
    disposition: "Keep in the owning repository",
    entries: [
      "codex/cairn-tooling/run.mts", "codex/cairn-tooling/lane-start.mts", "codex/cairn-tooling/lane-ticket.mts",
      "codex/cairn-tooling/lane-remote.mts", "codex/cairn-tooling/dispatch-roster.mts", "codex/cairn-tooling/cairn-report.mts",
      "Claude bridge, harness installers and vendor adapters",
      "Grok compatibility reference",
    ],
  },
  {
    owner: "Cairn, AIDB and the target repository",
    disposition: "Keep in the owning repository or document store",
    entries: [
      "OpenSpec, repository AGENTS.md, CI workflows, build and test config, lane allowlist",
      "Cairn PR checks, mutation tools, Windows command checks and allowances",
      "AIDB conventions and work-unit contract, handoff conventions, tracker guidance and incident guides",
    ],
  },
  {
    owner: "operator and installed tools",
    disposition: "Keep local",
    entries: [
      "Herdr linked-worktree and existing-pane launch, machine reachability and pane monitoring",
      "Linear, logbook, flotilla, muster, keel, watch, ship and review skills",
      "Override, ladder, autopilot, burn-window, model registry and account selection",
      "Gemini prose, auth check, key loading, telemetry emitter and comment-health hook",
      "Wave book, lane amend/watch, PR ledger, report and review-pane helpers",
      "Live lane briefs, worktrees, reports, panel runner, run records and locks",
      "Credentials, trust, account state, environment values, sessions and private/work inventories (excluded)",
    ],
  },
];

const workflow = [
  "# Managed lane launch",
  "",
  "Use the target repository's preflight and lane brief. Retain the running record and owning orchestrator.",
  "",
  "For a start that creates a workspace, keep the reviewed approval tool in `Developer/agent-config` under your home directory.",
  "Set `CAIRN_CHECKOUT` to the absolute path of the built Cairn checkout. Use a TLS uplink or a loopback IP for local testing.",
  "",
  "```sh",
  "cairn lane start <name> --managed --ticket CAI-NNN --parent <orchestrator> --machine <node> --kind <kind> --cwd <target-dir> --model <model> --effort <effort> --brief <brief-file>",
  "```",
  "",
  "Pass the approved model and effort pins with `--model` and `--effort`; the command refuses a start without both. Add `--bypass` when approved.",
  "The command checks ticket approval before requesting a start. Save its Cairn agent ID and observed grouping and brief delivery in the running record.",
  "If delivery or grouping is unconfirmed, inspect the reported pane before retrying.",
  "Linked worktrees use the separate existing-pane launch.",
  "",
  "[Source inventory and dependencies](../skills/orchestrator/references/import-inventory.md)",
  "",
].join("\n");

const sourceCatalog = [
  "# First-slice inventory",
  "",
  `The agent-config owner supplies these reviewed files, pinned at commit \`${AGENT_CONFIG_COMMIT}\`. Paths are relative to the checkout.`,
  "",
  ...sources.flatMap(entry => [
    `- \`${entry.checkout}\` → \`${entry.destination}\` (${entry.lines === undefined ? "copy" : "excerpt or edit"})`,
    `  - Claude path \`${entry.installed}\``,
    `  - Source SHA-256 \`${entry.sourceDigest}\``,
    `  - Output SHA-256 \`${entry.outputDigest}\``,
  ]),
  "",
  ...catalog.flatMap(group => [
    `## ${group.owner}`, "", group.disposition, "", ...group.entries.map(entry => `- ${entry}`), "",
  ]),
].join("\n");

export const firstProfileInventory: ProfileImportInventory = {
  sources,
  generated: [
    { path: "skills/orchestrator/references/import-inventory.md", content: sourceCatalog },
    { path: "workflows/managed-lane-launch.md", content: workflow },
  ],
};

export function readInventoryText(entry: ProfileSource, source: string): string {
  const lines = source.split("\n");
  let text = entry.lines === undefined ? source
    : entry.lines.map(([first, last]) => lines.slice(first - 1, last).join("\n")).join("\n") + "\n";
  if (entry.destination === "AGENTS.md") {
    for (const reference of sources) {
      if (!reference.destination.startsWith(referenceBase + "/")) continue;
      const label = reference.destination.slice(referenceBase.length + 1, -".md".length);
      const pointer = ["~", CLAUDE_HOME_DIRECTORY, reference.installed].join("/");
      text = text.replaceAll(`\`${pointer}\``, `[${label}](${reference.destination})`);
    }
  }
  if (entry.destination === "skills/orchestrator/SKILL.md") {
    text = text.replaceAll("../_shared/agent-dispatch-invariants.md", "references/agent-dispatch-invariants.md")
      .replaceAll("skills/_shared/agent-dispatch-invariants.md", "agent-dispatch-invariants.md");
    text += "\n[First-slice dependencies](references/import-inventory.md)\n\n[Managed lane launch](../../workflows/managed-lane-launch.md)\n";
  }
  return text;
}
