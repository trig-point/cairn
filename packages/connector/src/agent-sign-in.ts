export type AgentSignInStatus = Readonly<{ exitCode: number; stdout: string; stderr: string }>;
export type AgentSignIn = "signed-in" | "signed-out" | "unknown";

export function parseAgentSignIn(agent: "claude" | "codex" | "muse", result: AgentSignInStatus): AgentSignIn {
  if (agent === "codex") return parseCodexSignIn(result);
  let value: unknown;
  try { value = JSON.parse(result.stdout); } catch { return "unknown"; }
  if (typeof value !== "object" || value === null) return "unknown";
  if (agent === "muse") return parseMuseSignIn(value, result.exitCode);
  if (!("loggedIn" in value)) return "unknown";
  if (value.loggedIn === true && result.exitCode === 0) return "signed-in";
  return value.loggedIn === false && result.exitCode === 1 ? "signed-out" : "unknown";
}

function parseMuseSignIn(value: object, exitCode: number): AgentSignIn {
  if (exitCode !== 0 || !("schemaVersion" in value) || value.schemaVersion !== 1 || !("allowance" in value)) {
    return "unknown";
  }
  if (value.allowance === null && "reason" in value && typeof value.reason === "string"
    && /^not\s+logged\s+in$/iu.test(value.reason.trim())) return "signed-out";
  const allowance = value.allowance;
  return typeof allowance === "object" && allowance !== null && "tier" in allowance ? "signed-in" : "unknown";
}

function parseCodexSignIn(result: AgentSignInStatus): AgentSignIn {
  const lines = result.stderr.trim().split(/\r?\n/u);
  // Codex 0.167 follows its API-key status line with this note; the line counts only with it.
  const apiKeyStatus = lines.at(-1) === "Authentication is checked when you send a request." && /^API key configured - \S/u.test(lines.at(-2) ?? "");
  if (apiKeyStatus) lines.pop();
  if (lines.slice(0, -1).some((line) => !line.startsWith("WARNING:"))) return "unknown";
  const status = lines.at(-1) ?? "";
  if (result.exitCode === 1 && status === "Not logged in") return "signed-out";
  return result.exitCode === 0 && (apiKeyStatus || /^(?:Logged in using ChatGPT|Logged in using an API key(?:\s+-\s+[^\r\n]+)?)$/u.test(status)) ? "signed-in" : "unknown";
}
