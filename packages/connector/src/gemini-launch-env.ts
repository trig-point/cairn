import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StartRefusalCause } from "@cairn/contract/fleet";
import type { ProcessReadBounds } from "./agent-process-reader.ts";

const run = promisify(execFile);
const ENVIRONMENT_READ_LIMIT_MS = 2_000;

export function geminiChildEnvironment(baseUrl: string) {
  return {
    set: {
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_API_KEY: "cairn-gateway-placeholder",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    },
    unset: [
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "GOOGLE_API_KEY",
      "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
    ],
  } as const;
}

export type GeminiChildEnvironment = ReturnType<typeof geminiChildEnvironment>;

/** Whether a process carries the key only a Cairn gateway start sets; undefined when it cannot be read. */
export function readGeminiGatewayMark(pid: number): Promise<boolean | undefined> {
  const { GEMINI_API_KEY } = geminiChildEnvironment("").set;
  return environmentMatches(pid, { set: { GEMINI_API_KEY }, unset: [] });
}

export class GeminiGatewayAcpRefusal extends Error {
  public readonly refusal: StartRefusalCause;

  public constructor(refusal: StartRefusalCause = "Gemini gateway ACP unavailable") {
    super(refusal);
    this.refusal = refusal;
  }
}

export async function hasGeminiChildEnvironment(pid: number, expected: GeminiChildEnvironment, bounds?: ProcessReadBounds): Promise<boolean> {
  return await readGeminiChildEnvironment(pid, expected, bounds) === true;
}

async function readDarwinEnvironment(pid: number, timeout: number, signal: AbortSignal | undefined): Promise<string> {
  const result = run("/bin/ps", ["eww", "-p", String(pid), "-o", "command="], {
    timeout, killSignal: "SIGKILL", maxBuffer: 131_072, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
  });
  const abort = () => { result.child.kill("SIGKILL"); };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try { return (await result).stdout; }
  finally { signal?.removeEventListener("abort", abort); }
}

/** A process's environment as entries. It can hold keys: never log it, and a failed read's error carries it too. */
export async function readProcessEnvironment(pid: number, timeout: number, signal?: AbortSignal): Promise<string[]> {
  const budget = Math.min(ENVIRONMENT_READ_LIMIT_MS, Math.floor(timeout));
  if (!Number.isFinite(budget) || budget < 1 || signal?.aborted) return [];
  const bounded = AbortSignal.timeout(budget);
  const readSignal = signal === undefined ? bounded : AbortSignal.any([signal, bounded]);
  return process.platform === "linux"
    ? (await readFile(`/proc/${pid}/environ`, { encoding: "utf8", signal: readSignal })).split("\0")
    : splitDarwinProcessEnvironment(await readDarwinEnvironment(pid, budget, readSignal));
}

export function splitDarwinProcessEnvironment(output: string): string[] {
  return output.trimEnd().split(/\s+(?=[A-Za-z_][A-Za-z_0-9]*=)/u);
}

export function readGeminiChildEnvironment(pid: number, expected: GeminiChildEnvironment, bounds?: ProcessReadBounds): Promise<boolean | undefined> {
  return environmentMatches(pid, expected, bounds);
}

async function environmentMatches(
  pid: number, expected: Readonly<{ set: Readonly<Record<string, string>>; unset: readonly string[] }>, bounds?: ProcessReadBounds,
): Promise<boolean | undefined> {
  const timeout = bounds?.timeoutMs ?? ENVIRONMENT_READ_LIMIT_MS;
  try {
    const entries = await readProcessEnvironment(pid, timeout, bounds?.signal);
    const environmentVisible = process.platform === "linux" ? entries.some(entry => entry.includes("="))
      : entries.some(entry => entry.startsWith("HERDR_PANE_ID=") || entry.startsWith("CAIRN_START_ATTEMPT="));
    if (!environmentVisible) return undefined;
    return Object.entries(expected.set).every(([name, value]) => {
      const matched = entries.filter(entry => entry.startsWith(`${name}=`));
      return matched.length === 1 && matched[0] === `${name}=${value}`;
    }) && expected.unset.every(name => !entries.some(entry => entry.startsWith(`${name}=`)));
  } catch {
    return undefined;
  }
}

export type AgyProblem = "unregistered" | "never-opened";

/** Read only: agy asks for Google's terms on its first run, and only a person answers them. */
export function agyProblem(registered: string | undefined, home: string, onDiagnostic: (message: string) => void): AgyProblem | undefined {
  if (registered === undefined) return "unregistered";
  try {
    const path = join(home, ".gemini", "antigravity-cli", "cache", "onboarding.json");
    return (JSON.parse(readFileSync(path, "utf8")) as { onboardingComplete?: unknown } | null)?.onboardingComplete === true
      ? undefined : "never-opened";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "never-opened";
    onDiagnostic(`agy's first-run file could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
