import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_SLASH_COMMANDS, slashTokenFromPrompt } from "../src/features/agent/slashCommands.ts";

void test("the per-kind slash command table is total and exact", () => {
  const expectedCommands = {
    claude: [
      "/help",
      "/clear",
      "/compact",
      "/model",
      "/cost",
      "/status",
      "/exit",
      "/add-dir",
      "/advisor",
      "/agents",
      "/artifacts",
      "/auto-mode-setup",
      "/autocompact",
      "/autofix-pr",
      "/background",
      "/branch",
      "/btw",
      "/bug",
      "/cd",
      "/chrome",
      "/deep-research",
      "/design-login",
      "/design-sync",
      "/desktop",
      "/diff",
      "/effort",
      "/export",
      "/fast",
      "/feedback",
      "/focus",
      "/fork",
      "/goal",
      "/heapdump",
      "/hooks",
      "/ide",
      "/import",
      "/init",
      "/insights",
      "/install-github-app",
      "/install-slack-app",
      "/keybindings",
      "/list-agents",
      "/login",
      "/logout",
      "/mcp",
      "/memory",
      "/mobile",
      "/output-style",
      "/passes",
      "/permissions",
      "/plan",
      "/plugin",
      "/powerup",
      "/privacy-settings",
      "/radio",
      "/rate-limit-options",
      "/recap",
      "/release-notes",
      "/reload-plugins",
      "/reload-skills",
      "/remote-control",
      "/remote-env",
      "/rename",
      "/resume",
      "/review",
      "/rewind",
      "/sandbox",
      "/schedule",
      "/scroll-speed",
      "/security-review",
      "/setup-bedrock",
      "/setup-vertex",
      "/skill-doctor",
      "/skills",
      "/stats",
      "/statusline",
      "/stickers",
      "/stop",
      "/subtask",
      "/tasks",
      "/team-onboarding",
      "/teleport",
      "/terminal-setup",
      "/theme",
      "/tui",
      "/ultraplan",
      "/ultrareview",
      "/upgrade",
      "/usage",
      "/usage-credits",
      "/vim",
      "/voice",
      "/web-setup",
      "/workflows",
    ],
    codex: [
      "/model",
      "/approvals",
      "/new",
      "/diff",
      "/compact",
      "/exit",
      "/status",
      "/mention",
      "/init",
      "/mcp",
      "/review",
    ],
    muse: [],
    gemini: [
      "/help",
      "/clear",
      "/new",
      "/compact",
      "/model",
      "/effort",
      "/exit",
      "/quit",
      "/add-dir",
      "/agents",
      "/agy-customizations",
      "/antigravity-guide",
      "/artifact",
      "/boost",
      "/branch",
      "/browser",
      "/btw",
      "/changelog",
      "/codesearch",
      "/config",
      "/context",
      "/conversation",
      "/copy",
      "/credits",
      "/cs",
      "/diff",
      "/feedback",
      "/fork",
      "/goal",
      "/grill-me",
      "/hooks",
      "/keybindings",
      "/learn",
      "/logout",
      "/mcp",
      "/open",
      "/permissions",
      "/plan",
      "/plugin",
      "/plugins",
      "/quota",
      "/record",
      "/remote-control",
      "/rename",
      "/resume",
      "/rewind",
      "/schedule",
      "/search",
      "/settings",
      "/skills",
      "/statusline",
      "/swarm",
      "/switch",
      "/tasks",
      "/teamwork",
      "/title",
      "/undo",
      "/usage",
      "/voice",
    ],
  } as const;

  assert.deepEqual(AGENT_SLASH_COMMANDS, expectedCommands);
  assert.deepEqual(Object.keys(AGENT_SLASH_COMMANDS).sort(), ["claude", "codex", "gemini", "muse"]);
});

void test("merging is idempotent and never duplicates a name for overlapping catalogs", async () => {
  const fc = await import("fast-check");
  const { mergeSlashCommands } = await import("../src/features/agent/slashCommands.ts");
  const entry = fc.record({ name: fc.constantFrom("/watch", "/ship", "/help", "/project:deploy"), description: fc.string({ maxLength: 30 }) });
  fc.assert(fc.property(fc.array(entry, { maxLength: 30 }), fc.array(entry, { maxLength: 30 }), (machine, project) => {
    const merged = mergeSlashCommands("claude", machine, project);
    assert.deepEqual(mergeSlashCommands("claude", merged, merged), merged);
    assert.equal(new Set(merged.map((command) => command.name)).size, merged.length);
    for (const name of ["/watch", "/ship", "/help", "/project:deploy"]) {
      const expected = [...project].reverse().find((command) => command.name === name)
        ?? [...machine].reverse().find((command) => command.name === name)
        ?? (name === "/help" ? { name: "/help", description: "" } : undefined);
      assert.deepEqual(merged.find((command) => command.name === name), expected);
    }
  }));
});

void test("the slash picker opens for a typed command and stays closed for a pasted path", () => {
  assert.equal(slashTokenFromPrompt("/review"), "/review");
  assert.equal(slashTokenFromPrompt("/model"), "/model");
  assert.equal(slashTokenFromPrompt("/"), "/");
  for (const pastedPath of ["/opt/cairn/x.txt", "/tmp/a b", "/opt/cairn/x.txt\nsecond line"]) {
    assert.equal(slashTokenFromPrompt(pastedPath), null, pastedPath);
  }
});
