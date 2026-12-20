#!/usr/bin/env node
import { SigningRefusal } from "../src/herdr-signing/refusal.ts";
import { reportHerdrSigningTesterOutcome, runHerdrSigningTester } from "./herdr-signing-tester.mts";

// Keeping execution here lets the library be imported without running the probe.
try {
  const args = process.argv.slice(2);
  process.exitCode = await runHerdrSigningTester(args);
  await reportHerdrSigningTesterOutcome(args, process.exitCode);
}
catch (error) { process.stderr.write(`${error instanceof SigningRefusal ? error.message : "probe-usage-invalid; run with --output <absolute new results file> from a disposable macOS account"}\n`); process.exitCode = 1; }
