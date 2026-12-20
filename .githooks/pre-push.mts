#!/usr/bin/env node
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { enforcePinnedNode } from "../scripts/pre-push-node-pin.mts";

// The gate loads only after the Node check, so nothing in it runs under an unpinned Node.
const exitCode = enforcePinnedNode({
  repositoryRoot: fileURLToPath(new URL("../", import.meta.url)),
  scriptPath: fileURLToPath(import.meta.url),
  argumentsList: process.argv.slice(2),
  environment: process.env,
  homeDirectory: homedir(),
});
if (exitCode === undefined) {
  await import("./pre-push-gate.mts");
} else {
  process.exitCode = exitCode;
}
