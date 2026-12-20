#!/usr/bin/env node
import { authenticate, sendBudget, type Guardian } from "./atomic-session-harness.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./hang-ceiling.mts";

/**
 * A process that can be killed and is the guardian's real owner: it connects to the owner pipe, runs the honest
 * start of a session, prints the staged directory, and then waits to be killed.
 * Arguments: run id, bootstrap secret as hex.
 */
const [run, secretHex] = process.argv.slice(2);
if (run === undefined || secretHex === undefined) throw new Error("run id and secret are required");
const origin = Math.floor(performance.now());
const signal = AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS);
const session = await authenticate({ run } as Guardian, Buffer.from(secretHex, "hex"), signal);
const { staged } = await sendBudget(session.link, { runMs: 180_000, callerRemainingMs: 180_000, graceMs: 10_000 }, origin, signal);
if (staged === undefined) throw new Error("no staged directory");
process.stdout.write(`${staged.path}\n`);
process.stdin.resume();
