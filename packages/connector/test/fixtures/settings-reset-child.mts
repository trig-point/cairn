#!/usr/bin/env node
import { startSettingsResetServer } from "../../src/settings-reset.ts";

const socketPath = process.argv[2];
if (socketPath === undefined || socketPath.length === 0) throw new Error("reset-fixture-socket-path-missing");
if (typeof process.send !== "function") throw new Error("reset-fixture-ipc-missing");

await startSettingsResetServer({ socketPath, reset: () => Promise.resolve({ ready: true }) });
process.send("listening");
