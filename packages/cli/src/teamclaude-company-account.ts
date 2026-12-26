import { DOCKER_DESKTOP_HOST } from "@cairn/contract/config";
import { TEAMCLAUDE_PLACEHOLDER_ACCOUNT } from "@cairn/contract/fleet";

type Account = { id?: string; name: string; upstream?: string; type: string; apiKey?: string; priority?: number; modelMap?: Record<string, string> | undefined };
type TeamClaudeConfig = { accounts: Account[]; proxy: { port: number; apiKey?: string } };
export type CompanyAccount = { name: string; upstream: string; modelMap: Record<string, string> | null; order: "first" | "last" | number };

export const companyAccountFailures = {
  invalid: "Company account input is invalid.",
  conflict: "Choose a different account name.",
  save: "Could not save the company account.",
  reload: "Account saved. Reload failed.",
};

export function companyApiKey(value: string): string | undefined {
  return /[\p{Cc}]/u.test(value) ? undefined : value.trim() || undefined;
}

export function companyName(value: string): string | undefined {
  return /[\p{Cc}]/u.test(value) || value.length > 128 || value === TEAMCLAUDE_PLACEHOLDER_ACCOUNT ? undefined : value || "company";
}

export function companyUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || url.username || url.password || /[?#]/u.test(url.href)) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const privateHost = host === "localhost" || host === DOCKER_DESKTOP_HOST || host === "[::1]"
    || /^\[(?:fc|fd)[\da-f]{2}:/u.test(host)
    || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d/u.test(host) && /^(?:\d+\.){3}\d+$/u.test(host);
  if (url.protocol !== "https:" && (url.protocol !== "http:" || !privateHost)) return undefined;
  return url.href.replace(/\/+$/u, "");
}

function validModelMap(value: unknown): value is Record<string, string> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([model, target]) => model.trim() && typeof target === "string" && target.trim());
}

export function companyModelMap(value: string): CompanyAccount["modelMap"] | undefined {
  if (!value) return null;
  try { const map: unknown = JSON.parse(value); return validModelMap(map) ? map : undefined; }
  catch { return undefined; }
}

export function companyOrder(value: string): CompanyAccount["order"] | undefined {
  const order = value.toLowerCase() || "last";
  if (order === "first" || order === "last") return order;
  return /^-?\d+$/u.test(order) && Number.isSafeInteger(Number(order)) ? Number(order) : undefined;
}

async function configureCompanyAccount(messages: typeof companyAccountFailures): Promise<string | undefined> {
  let input: CompanyAccount & { apiKey: string };
  try {
    const { text } = await import("node:stream/consumers");
    input = JSON.parse(await text(process.stdin)) as typeof input;
    if (typeof input.name !== "string" || companyName(input.name.trim()) !== input.name
      || typeof input.upstream !== "string" || companyUrl(input.upstream) !== input.upstream
      || input.modelMap !== null && !validModelMap(input.modelMap)
      || input.order !== "first" && input.order !== "last" && !Number.isSafeInteger(input.order)
      || typeof input.apiKey !== "string" || companyApiKey(input.apiKey) !== input.apiKey) return messages.invalid;
  } catch { return messages.invalid; }

  let write: (update: (config: TeamClaudeConfig) => void) => Promise<TeamClaudeConfig>;
  let mintId: () => string;
  try {
    const { createRequire } = await import("node:module");
    const load = createRequire("/app/package.json");
    ({ atomicConfigUpdate: write } = load("./src/config.js") as { atomicConfigUpdate: typeof write });
    ({ mintAccountId: mintId } = load("./src/account-id.js") as { mintAccountId: typeof mintId });
    if (typeof write !== "function" || typeof mintId !== "function") return messages.save;
  } catch { return messages.save; }

  let config: TeamClaudeConfig;
  const conflict = new Error();
  try {
    config = await write(disk => {
      const { name, upstream, apiKey, modelMap, order } = input;
      const index = disk.accounts.findIndex(account => account.name === name);
      const existing = disk.accounts[index];
      if (existing && (existing.type !== "apikey" || existing.upstream !== upstream
        || disk.accounts.some((account, position) => position !== index && account.name === name))) throw conflict;
      const priorities = disk.accounts.filter(account => account !== existing).map(account => account.priority ?? 0);
      const priority = order === "first" ? Math.min(0, ...priorities) - 1 : order === "last" ? Math.max(0, ...priorities) + 1 : order;
      if (!Number.isSafeInteger(priority)) throw new Error();
      const entry = { ...existing, id: existing?.id ?? mintId(), name, upstream, type: "apikey", apiKey, modelMap: modelMap ?? undefined, priority };
      if (existing) disk.accounts[index] = entry;
      else disk.accounts.push(entry);
    });
  } catch (error) { return error === conflict ? messages.conflict : messages.save; }

  if (process.argv[1] !== "reload") return undefined;
  try {
    const response = await fetch("http://127.0.0.1:" + config.proxy.port + "/teamclaude/reload", {
      method: "POST",
      headers: { "x-api-key": config.proxy.apiKey ?? "" },
      signal: AbortSignal.timeout(Number(process.argv[2])),
    });
    const body: unknown = await response.json();
    return response.ok && !!body && typeof body === "object" && "ok" in body && body.ok === true ? undefined : messages.reload;
  } catch { return messages.reload; }
}

export const TEAMCLAUDE_COMPANY_ACCOUNT_SCRIPT = [
  `const DOCKER_DESKTOP_HOST = ${JSON.stringify(DOCKER_DESKTOP_HOST)};`,
  `const TEAMCLAUDE_PLACEHOLDER_ACCOUNT = ${JSON.stringify(TEAMCLAUDE_PLACEHOLDER_ACCOUNT)};`,
  companyApiKey.toString(), companyName.toString(), companyUrl.toString(), validModelMap.toString(),
  `const problem = await (${configureCompanyAccount.toString()})(${JSON.stringify(companyAccountFailures)});`,
  'if (problem) { process.stdout.write(problem + "\\n"); process.exitCode = 1; }',
].join("\n");
