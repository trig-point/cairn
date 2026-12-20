#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyAtomicPackage, withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import { directoryAbsent } from "../src/windows-atomic-staged.ts";
import { verifiedAtomicReceipt } from "../src/windows-atomic-supervisor.ts";
import { acknowledge, authenticate, feedSecret, sendBudget, startGuardian, within } from "../test/support/atomic-session-harness.mts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

if (process.platform !== "win32") throw new Error("Packaged session proof requires native Windows");
const signal = AbortSignal.timeout(HOST_SERVICE_SMOKE_HANG_CEILING_MS);
const BUDGET = { runMs: 20_000, callerRemainingMs: 20_000, graceMs: 10_000 };

await withAtomicPackage(async (fixture) => {
  await verifyAtomicPackage(fixture);
  const image = join(fixture.packageRoot, "dist", "windows-atomic", "cairn-atomic-launcher.exe");
  const bytes = await readFile(image);

  const refused = startGuardian(image);
  feedSecret(refused, randomBytes(32));
  await authenticate(refused, randomBytes(32), signal).then(
    () => { throw new Error("a proof from the wrong secret was answered"); },
    (error: unknown) => { if (!(error instanceof Error) || !/closed/u.test(error.message)) throw error; },
  );
  const refusal = await within(signal, refused.exit);
  if (refusal !== 1) throw new Error(`the packaged image answered a wrong secret with exit ${String(refusal)}`);
  console.log(JSON.stringify({ control: "wrong secret refused", run: refused.run, exit: refusal }));

  const origin = Math.floor(performance.now());
  const guardian = startGuardian(image);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, signal);
  const { staged } = await sendBudget(run.link, BUDGET, origin, signal);
  if (staged === undefined) throw new Error("no staged directory");
  const replaced = await writeFile(image, bytes, { flag: "r+" }).then(() => "replaced", (error: unknown) => (error as NodeJS.ErrnoException).code ?? "refused");
  if (replaced === "replaced") throw new Error("the image was replaced while a session ran");
  const terminal = await run.link.receive(signal);
  if (terminal.payload.byteLength !== 14 || terminal.payload[0] !== 0 || terminal.payload[13] !== 1 || terminal.payload.readUInt32LE(9) !== 0) throw new Error(`terminal frame is not a clean exit: ${terminal.payload.toString("hex")}`);
  const absent = await directoryAbsent(staged.path);
  if (!absent) throw new Error("the run directory is still there");
  await acknowledge(run.link, terminal);
  const exit = await within(signal, guardian.exit);
  if (exit !== 0) throw new Error(`guardian exit ${String(exit)}`);
  await writeFile(image, bytes, { flag: "r+" });
  console.log(JSON.stringify({ control: "packaged session", run: guardian.run, guardianPid: guardian.child.pid, staged: staged.path, directoryAbsent: absent, workerExit: terminal.payload.readUInt32LE(9), imageWhileRunning: replaced, imageAfterClose: "writable", guardianExit: exit }));

  const api = (await import(fixture.indexUrl.href)) as typeof import("../src/index.ts");
  const session = await within(signal, api.openAtomicSession({ budget: BUDGET, source: "[Console]::Write([Console]::In.ReadToEnd())" }));
  const echoed: Buffer[] = [];
  session.stdout.on("data", (chunk: Buffer) => echoed.push(chunk));
  await within(signal, session.request(Buffer.from("through the export"), 10_000));
  session.complete();
  const receipt = await within(signal, session.close());
  if (!verifiedAtomicReceipt(receipt) || Buffer.concat(echoed).toString() !== "through the export") throw new Error(`the exported session did not close clean: ${JSON.stringify(receipt)}`);
  console.log(JSON.stringify({ control: "exported session", worker: session.worker.pid, echoed: Buffer.concat(echoed).toString(), receipt }));

  const spent = await within(signal, api.openAtomicSession({ budget: BUDGET, source: "exit 0", openOrigin: Math.floor(performance.now()) - BUDGET.callerRemainingMs }).then(
    async (opened) => { await opened.close().catch(() => undefined); return "opened"; },
    (error: unknown) => (error instanceof api.AtomicOpenError ? error.reason : String(error)),
  ));
  if (spent !== "bounds") throw new Error(`a caller budget spent before the open was not refused: ${spent}`);
  console.log(JSON.stringify({ control: "spent caller budget refused", reason: spent }));
});
