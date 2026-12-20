import { isAbsolute, win32 } from "node:path";

const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function required(variable: string): string {
  const value = process.env[variable];
  if (!value?.trim()) throw new Error(`Infrastructure skip: missing ${variable}`);
  return value;
}

export type WindowsIdentity = { account: string; runnerId: number; computer: string; session: number; accountSid: string };

export type WindowsInputs = WindowsIdentity & { answersFile: string; cloudflareTokenFile: string; browserOrigin?: string };

export function parseWindowsReplicaInputs(value: unknown, problems?: string[]): WindowsInputs {
  const errors: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Windows replica inputs must be an object");
  const input = value as Partial<WindowsInputs>;
  for (const name of ["answersFile", "cloudflareTokenFile"] as const) {
    if (typeof input[name] !== "string" || !win32.isAbsolute(input[name])) errors.push(`Windows replica ${name} must be absolute`);
  }
  for (const name of ["account", "computer"] as const) {
    if (typeof input[name] !== "string" || !input[name].trim()) errors.push(`Windows replica ${name} is required`);
  }
  for (const name of ["runnerId", "session"] as const) {
    const configured = input[name];
    if (typeof configured !== "number" || !Number.isInteger(configured) || configured <= 0) errors.push(`Windows replica ${name} must be a positive integer`);
  }
  if (typeof input.accountSid !== "string" || !/^S-\d+(?:-\d+)+$/u.test(input.accountSid)) errors.push("Windows replica accountSid must be a SID");
  if (input.browserOrigin !== undefined && (typeof input.browserOrigin !== "string" || !URL.canParse(input.browserOrigin) || new URL(input.browserOrigin).origin !== input.browserOrigin || !input.browserOrigin.startsWith("https://"))) {
    errors.push("Windows replica browser origin must be an HTTPS origin");
  }
  if (problems) problems.push(...errors);
  else if (errors.length) throw new Error(errors[0]);
  return input as WindowsInputs;
}

type Agent = "claude" | "codex";

export type WindowsMemberInputs = { account: string; computer: string; session: number; runnerId: number; accountSid: string; machineName: string;
  nodeId: string; agents: Agent[] };

function memberNames(input: Partial<WindowsMemberInputs>, machine: string, errors: string[]): void {
  for (const field of ["machineName", "nodeId"] as const) {
    if (typeof input[field] !== "string" || !name.test(input[field])) errors.push(`Invalid Windows member ${field}`);
  }
  if (typeof input.computer === "string") {
    try { requireJoinName(input.computer.toLowerCase(), machine); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  if (typeof input.machineName === "string" && input.machineName !== machine) errors.push("Windows member machineName must match CAIRN_MEMBER_MACHINE");
}

export function parseWindowsMemberInputs(value: unknown, machine = required("CAIRN_MEMBER_MACHINE"), problems?: string[]): WindowsMemberInputs {
  const errors: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Windows member inputs must be an object");
  // Approval and setup must use the same workflow-selected node.
  const input = { ...value, nodeId: machine } as Partial<WindowsMemberInputs>;
  for (const field of ["account", "computer"] as const) if (typeof input[field] !== "string" || !input[field].trim()) errors.push(`Windows member ${field} is required`);
  for (const field of ["session", "runnerId"] as const) if (!Number.isInteger(input[field]) || Number(input[field]) <= 0) errors.push(`Windows member ${field} must be a positive integer`);
  if (typeof input.accountSid !== "string" || !/^S-\d+(?:-\d+)+$/u.test(input.accountSid)) errors.push("Windows member accountSid must be a SID");
  memberNames(input, machine, errors);
  if (!Array.isArray(input.agents) || input.agents.length !== 1 || input.agents[0] !== "codex") errors.push("Windows member agents must be codex alone");
  if (problems) problems.push(...errors);
  else if (errors.length) throw new Error(errors[0]);
  return input as WindowsMemberInputs;
}

export type MacInputs = { answersFile: string; cloudflareTokenFile?: string; spawnDirectory: string; agent?: "claude" | "codex" };

export function parseReplicaInputs(value: unknown, problems?: string[]): MacInputs {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Replica inputs must be an object");
  const input = value as Partial<MacInputs>;
  const errors: string[] = [];
  for (const field of ["answersFile", "spawnDirectory"] as const) if (typeof input[field] !== "string" || !isAbsolute(input[field])) errors.push(`Replica ${field} must be absolute`);
  if (input.cloudflareTokenFile !== undefined && (typeof input.cloudflareTokenFile !== "string" || !isAbsolute(input.cloudflareTokenFile))) errors.push("Cloudflare token file must be absolute");
  if (input.agent !== undefined && input.agent !== "claude" && input.agent !== "codex") errors.push("Replica agent must be claude or codex");
  if (problems) problems.push(...errors);
  else if (errors.length) throw new Error(errors[0]);
  return input as MacInputs;
}

export function requireJoinName(osHostname: string, nodeId: string): void {
  const shortName = osHostname.split(".")[0]!.replace(/[^A-Za-z0-9 _-]/gu, "").trim();
  const shown = shortName.length > 0 && shortName.length <= 64 ? shortName : nodeId;
  if (shown !== nodeId) throw new Error(`The host will show this member as ${shown}, not its node ID ${nodeId}`);
}
