#!/usr/bin/env node

import { importSession } from "../src/movement.ts";

const [bundlePath, targetClaudeHome, targetProjectCwd, transcriptPath] = process.argv.slice(2);
if (
  bundlePath === undefined ||
  targetClaudeHome === undefined ||
  targetProjectCwd === undefined ||
  transcriptPath === undefined
) {
  throw new Error("publish crash helper requires four paths");
}

await importSession({
  bundle: bundlePath,
  claudeHome: targetClaudeHome,
  projectCwd: targetProjectCwd,
  beforePublishFile: (targetPath) => {
    if (targetPath === transcriptPath) {
      process.exit(42);
    }
    return Promise.resolve();
  },
});
