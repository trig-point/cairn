import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import test, { after } from "node:test";
import { encodeFrame } from "../src/windows-atomic-frame.ts";
import { decodeStaged, directoryAbsent, verifyStaged } from "../src/windows-atomic-staged.ts";
import { authenticate, buildGuardian, feedSecret, sendBudget, startGuardian, within, type BuiltGuardian } from "./support/atomic-session-harness.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

const native = { skip: process.platform === "win32" ? false : "requires Windows session controllers", timeout: ceiling };
const builds = new Map<boolean, BuiltGuardian>();
after(async () => { for (const built of builds.values()) await built.dispose(); });

async function build(legacy: boolean): Promise<BuiltGuardian> {
  const existing = builds.get(legacy); if (existing !== undefined) return existing;
  const controls = await readFile(new URL("./fixtures/atomic-relay-review-controls.cs", import.meta.url), "utf8");
  const edits: (readonly [string, string])[] = [
    ["public static class CairnFrame {", controls + "\npublic static class CairnFrame {"],
    ["public static class CairnAtomicSession {", "public static class CairnAtomicSession { internal static void LaunchReadChanged() { changed.Set(); }"],
    ["if (now >= until) Die(1);", "if (AtomicRelayReviewControls.LaunchPending && until <= AtomicRelayReviewControls.Bootstrap) Die(1); if (now >= until) Die(1);"],
    ["cleanupOnOwnerLoss = true;", "cleanupOnOwnerLoss = true; AtomicRelayReviewControls.Bootstrap = bootstrapUntil; AtomicRelayReviewControls.StepLaunch = true;"],
    ["public static int GuardianMain(string[] arguments) {", `public static int GuardianMain(string[] arguments) { if(arguments.Length == 7 && arguments[4] == "0") { AtomicRelayReviewControls.Ceiling = ${String(ceiling)}; return AtomicRelayReviewControls.Main(arguments[6]); }`],
    ["CairnAtomicSession.ReadBefore(reader, launchBy - Math.Min(250, Math.Max(0, launchBy - now) / 4))", "AtomicRelayReviewControls.Launch(reader, true, launchBy - Math.Min(250, Math.Max(0, launchBy - now) / 4))"],
  ];
  if (legacy) edits.push(
    ["      arm(checked(launchBy + grace));\n", ""],
    ["AtomicRelayReviewControls.Launch(reader, true, launchBy - Math.Min(250, Math.Max(0, launchBy - now) / 4))", "AtomicRelayReviewControls.Launch(reader, false, 0)"],
    ["checked(Math.Min(ready ? long.MaxValue : bootstrapUntil, state.Cutoff) + grace)", "Math.Min(ready ? long.MaxValue : bootstrapUntil, checked(state.Cutoff + grace))"],
    ["          lock (timing) closing = 1;\n", ""],
  );
  const built = await buildGuardian(edits); builds.set(legacy, built); return built;
}
for (const partial of [false, true]) {
  void test("C1 relay review: " + (partial ? "partial" : "missing") + " launch unwinds before the watchdog; RED old controller leaves its staged directory", native, async (context) => {
    for (const legacy of [true, false]) {
      const guardian = startGuardian((await build(legacy)).executable); context.after(async () => { if (guardian.child.exitCode === null) guardian.child.kill(); await guardian.exit; });
      const secret = randomBytes(32);
      feedSecret(guardian, secret);
      const owner = await authenticate(guardian, secret, context.signal);
      context.diagnostic("guardian=" + String(guardian.child.pid) + ";birth=" + String(owner.hello.guardianBirth) + ";parent=" + String(process.pid));
      await sendBudget(owner.link, { runMs: 180000, callerRemainingMs: 180000, graceMs: 10000 }, Math.floor(performance.now()), context.signal, { accept: false });
      const frame = await owner.link.receive(context.signal); assert.equal(frame.kind, "staged");
      const staged = decodeStaged(frame.payload); await verifyStaged(staged);
      context.after(async () => { await guardian.exit; if (!(await directoryAbsent(staged.path))) await rm(staged.path, { recursive: true, force: true }); });
      const ack = Buffer.alloc(8); ack.writeBigUInt64LE(frame.sequence);
      const packet = Buffer.concat([encodeFrame({ kind: "staged-ack", runId: guardian.run, sequence: owner.link.nextSequence, payload: ack }), partial ? encodeFrame({ kind: "launch", runId: guardian.run, sequence: owner.link.nextSequence + 1n, payload: Buffer.alloc(5) }).subarray(0, 5) : Buffer.alloc(0)]);
      await new Promise<void>((resolve, reject) => owner.link.socket.write(packet, (error) => error ? reject(error) : resolve()));
      assert.equal(await within(context.signal, guardian.exit), 1); assert.equal(await directoryAbsent(staged.path), !legacy);
      context.diagnostic("legacy=" + String(legacy) + ";guardian=" + String(guardian.child.pid) + ";staged=" + staged.path + ";absent=" + String(!legacy));
    }
  });
}
