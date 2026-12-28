import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { museReadingSchema, type MuseReading } from "@cairn/contract/fleet";
import { createAgentCliResolver, readWindowsCliVersion, type AgentCliResolution } from "@cairn/host-service";

const TIMEOUT_MS = 20_000;
const META_KEYS = new Set(["META_API_KEY", "META_AI_KEY"]);
type Failure = Extract<MuseReading, { status: "unavailable" }>["reason"];
const unavailable = (reason: Failure): MuseReading => ({ status: "unavailable", reason });
const signedOut = (text: string) => /not logged in/iu.test(text);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function time(value: unknown): string | undefined {
  return typeof value === "number" && value >= 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
}

function window(value: unknown) {
  const { usedPercent, resetsAtMs } = record(value);
  if (typeof usedPercent !== "number" || !Number.isInteger(usedPercent) || usedPercent < 0) return undefined;
  return { percentUsed: Math.min(usedPercent, 100), resetAt: time(resetsAtMs) };
}

/** Judges one `muse usage --json` reply. Nothing the program wrote leaves but the tier. */
export function parseMuseUsage(text: string): MuseReading {
  let reply: Record<string, unknown>;
  try { reply = record(JSON.parse(text)); }
  catch { return unavailable(signedOut(text) ? "signed-out" : "failed"); }
  if (reply.schemaVersion !== 1) return unavailable("failed");
  if (reply.allowance === null) return unavailable(signedOut(String(reply.reason)) ? "signed-out" : "failed");
  const allowance = record(reply.allowance);
  const reading = museReadingSchema.safeParse({
    status: "read", tier: allowance.tier, measuredAt: time(allowance.asOfMs),
    fiveHour: window(allowance.window), weekly: window(allowance.weekly),
  });
  return reading.success ? reading.data : unavailable("failed");
}

type Options = Readonly<{
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  /** Where the program is, found as a person's shell would find it. */
  resolve?: () => Promise<AgentCliResolution>;
}>;

export async function readMuseUsage({ environment, platform, signal, resolve }: Options): Promise<MuseReading> {
  const clean = (from: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(from).filter(([name]) => !META_KEYS.has(name.toUpperCase())));
  try {
    const found = await (resolve ?? (() => createAgentCliResolver(platform, undefined, clean(environment))("muse")))();
    if (!found.found) return unavailable(found.absent === true ? "not-installed" : "failed");
    const env = clean(found.environment);
    if (platform === "win32") {
      const path = env.PATH ?? env.Path ?? "";
      const run = await readWindowsCliVersion(found.executable, { command: "usage", path, budgetMs: TIMEOUT_MS, signal }, env, (text) => text);
      return run.status === "read" ? parseMuseUsage(run.value.version) : unavailable(run.reason === "not-installed" ? "not-installed" : "failed");
    }
    return await new Promise((settle) => {
      execFile(found.executable, ["usage", "--json"],
        { env, cwd: tmpdir(), timeout: TIMEOUT_MS, killSignal: "SIGKILL", signal, maxBuffer: 64 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          settle(error === null ? parseMuseUsage(stdout) : unavailable(signedOut(stdout + stderr) ? "signed-out" : "failed"));
        });
    });
  } catch {
    return unavailable("failed");
  }
}
