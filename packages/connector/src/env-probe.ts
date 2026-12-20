#!/usr/bin/env node
// Typed into a fresh herdr pane by the connector's environment probe (CAI-2048).
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { join } from "node:path";
import { DEFAULT_CLAUDE_HOME_RELATIVE_PATH, DEFAULT_CODEX_HOME_RELATIVE_PATH } from "@cairn/contract/config";

import { envProbeCodexFrame, envProbeFrame } from "./env-probe-frame.ts";

import { writePaneHarness } from "./pane-harness.ts";

const [nonce = "", executable, claudeExecutable, harnessDirectory] = process.argv.slice(2);
const frame = envProbeFrame(nonce, inspectAgentEnvironment({ environment: process.env }).anthropicApiKey);
const { HOME: home, PATH: path, SHELL: shell, CODEX_HOME: codexHome } = process.env;
const codex = !executable || !home || !path || !shell ? undefined : envProbeCodexFrame(nonce, {
  cwd: process.cwd(), executable, home, path, shell, codexHome: codexHome ?? join(home, DEFAULT_CODEX_HOME_RELATIVE_PATH),
  ...(claudeExecutable ? { claudeExecutable } : {}),
  claudeHome: process.env.CLAUDE_CONFIG_DIR || join(home, DEFAULT_CLAUDE_HOME_RELATIVE_PATH),
  codexKeyAbsent: !process.env.OPENAI_API_KEY && !process.env.CODEX_API_KEY,
  claudeTokenAbsent: !process.env.ANTHROPIC_AUTH_TOKEN && !process.env.CLAUDE_CODE_OAUTH_TOKEN,
});
let printed = false;
const printFrames = (): void => {
  if (printed) return;
  printed = true;
  if (frame === undefined) {
    process.exitCode = 1;
  } else {
    process.stdout.write(codex === undefined ? `${frame}\n` : `${codex}\n${frame}\n`);
  }
};
// The frames print once the primary CLI readings are written, so the connector waits for alternates only after them.
if (harnessDirectory && path) await writePaneHarness(harnessDirectory, path, printFrames).catch(() => undefined);
printFrames();
