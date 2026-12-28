import { execFile, type ChildProcess } from "node:child_process";

export type JourneyAgent = "claude" | "codex";
export type SignInOutput = Readonly<{ exitCode: number; stdout: string; stderr: string }>;
type SignInStatus = { status: "signed-in"; method: string | undefined } | { status: "signed-out" | "unknown" };

/** Cold-starting `claude.exe` on the Windows guest took over 30 s (CAI-6081); the check-signins step allows 120 s. */
export const SIGN_IN_PROBE_TIMEOUT_MS = 90_000;

export function captureSignInCommand(program: string, args: string[], env: NodeJS.ProcessEnv, input?: string, timeoutMs = SIGN_IN_PROBE_TIMEOUT_MS): Promise<SignInOutput> {
  return new Promise((settle, reject) => {
    const child = execFile(program, args, { env, maxBuffer: 262_144, windowsHide: true }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (error && (typeof error.code !== "number" || error.killed || error.signal)) reject(new Error("JOURNEY_SIGN_IN_PROBE_FAILED"));
      else settle({ exitCode: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
    const timer = setTimeout(() => {
      reject(new Error("JOURNEY_SIGN_IN_PROBE_FAILED"));
      stopProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    child.stdin?.on("error", () => reject(new Error("JOURNEY_SIGN_IN_PROBE_FAILED")));
    child.stdin?.end(input);
  });
}

/** Killing only `cmd.exe` left the `claude.exe` it started running (CAI-6081), so Windows stops the whole tree. */
export function stopProcessTree(child: ChildProcess): void {
  if (process.platform !== "win32" || child.pid === undefined) { child.kill(); return; }
  execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, error => { if (error) child.kill(); });
}

/** Mirrors the connector's status grammar, retaining the method for real sign-in qualification. */
export function journeySignInStatus(agent: JourneyAgent, output: SignInOutput): SignInStatus {
  return agent === "claude" ? claudeSignInStatus(output) : codexSignInStatus(output);
}

function claudeSignInStatus({ stdout, exitCode }: SignInOutput): SignInStatus {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { status: "unknown" }; }
  if (typeof value !== "object" || value === null || !("loggedIn" in value)) return { status: "unknown" };
  if (value.loggedIn === true && exitCode === 0) {
    return { status: "signed-in", method: "authMethod" in value && typeof value.authMethod === "string" ? value.authMethod : undefined };
  }
  return { status: value.loggedIn === false && exitCode === 1 ? "signed-out" : "unknown" };
}

function codexSignInStatus({ stderr, exitCode }: SignInOutput): SignInStatus {
  const lines = stderr.trim().split(/\r?\n/u);
  const apiKeyNote = lines.at(-1) === "Authentication is checked when you send a request." && /^API key configured - \S/u.test(lines.at(-2) ?? "");
  if (apiKeyNote) lines.pop();
  if (lines.slice(0, -1).some(line => !line.startsWith("WARNING:"))) return { status: "unknown" };
  const status = lines.at(-1) ?? "";
  if (exitCode === 1 && status === "Not logged in") return { status: "signed-out" };
  if (exitCode === 0 && status === "Logged in using ChatGPT") return { status: "signed-in", method: "chatgpt" };
  if (exitCode === 0 && (apiKeyNote || /^Logged in using an API key(?:\s+-\s+[^\r\n]+)?$/u.test(status))) return { status: "signed-in", method: "api-key" };
  return { status: "unknown" };
}
