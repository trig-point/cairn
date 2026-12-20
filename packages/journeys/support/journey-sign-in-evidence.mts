import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import type { JourneyAgent } from "./journey-sign-in-status.mts";

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isToken = (value: unknown): value is string => typeof value === "string" && /^\S+$/u.test(value);
const refuse = (): never => { throw new Error("JOURNEY_SIGN_IN_EVIDENCE_REFUSED"); };

export function signInSecrets(agent: JourneyAgent, text: string): string[] {
  const raw = text.trim();
  if (agent === "claude" && /^[a-z\d._~+/=-]+$/iu.test(raw)) return [raw];
  let document: unknown;
  try { document = JSON.parse(raw); } catch { return refuse(); }
  if (!record(document)) return refuse();
  const tokens = agent === "claude" ? document.claudeAiOauth : document.tokens;
  const apiKey = agent === "codex" ? document.OPENAI_API_KEY : undefined;
  const names = agent === "claude" ? ["accessToken", "refreshToken"] : ["access_token", "refresh_token", "id_token"];
  const values: unknown[] = [];
  if (tokens !== null && tokens !== undefined) {
    if (!record(tokens)) return refuse();
    values.push(...names.map(name => tokens[name]));
  }
  if (apiKey !== undefined && apiKey !== null) values.push(apiKey);
  if (values.length === 0 || !values.every(isToken)) return refuse();
  return values;
}

function requiredEvidenceSecrets(...groups: readonly (readonly string[])[]): string[] {
  const values = groups.flat();
  if (values.length === 0 || values.some(value => value.trim().length === 0)) return refuse();
  return [...new Set(values)];
}

export const signInHistoryDirectory = (runDirectory: string) => join(runDirectory, "agent-sign-in", "evidence-private");

export function deployedSignInEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = environment.CAIRN_DEPLOYED_JOURNEY_SIGN_IN;
  return enabled === undefined ? false : enabled === "1" ? true : refuse();
}

export function parseSignInEvidenceBatch(bytes: Uint8Array): string[] {
  try {
    const batch: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(batch) || batch.length === 0 || !batch.every(isToken)) return refuse();
    return batch;
  } catch { return refuse(); }
}

export async function signInPublicationSecrets(legacy: readonly string[], history?: () => Promise<readonly string[]>): Promise<string[]> {
  if (!history) return [...legacy];
  const tokens = await history().catch(refuse);
  if (!tokens.length || !tokens.every(isToken)) return refuse();
  return requiredEvidenceSecrets(legacy, tokens);
}

export function inspectJourneyOutput(chunks: readonly Uint8Array[], secrets: readonly string[]): string {
  const bytes = Buffer.concat(chunks);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { return refuse(); }
  if (text.includes("\0")) return refuse();
  const unwrapped = stripVTControlCharacters(text).replace(/\s/gu, "");
  for (const secret of requiredEvidenceSecrets(secrets)) {
    const encoded = Buffer.from(secret);
    const forms = [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), encoded.toString("base64"), encoded.toString("base64url")];
    if (forms.some(form => text.includes(form) || unwrapped.includes(form.replace(/\s/gu, "")))) return refuse();
  }
  return text;
}

/** Keep prior values when a provider rotates credentials during the deployed stage. */
export function journeySignInEvidence(harvest: () => Promise<readonly string[]>, mask: (command: string) => void,
  history?: { read: () => Promise<readonly string[]>; save: (tokens: readonly string[]) => Promise<void> }) {
  const values = new Set<string>();
  const refresh = async () => {
    const current = requiredEvidenceSecrets(await harvest().catch(refuse));
    const previous = await history?.read().catch(refuse) ?? [];
    for (const value of requiredEvidenceSecrets(previous, current)) {
      if (!isToken(value)) return refuse();
      if (!values.has(value)) mask(`::add-mask::${value.replaceAll("%", "%25")}`);
      values.add(value);
    }
    if (history && current.some(value => !previous.includes(value))) await history.save(current).catch(refuse);
    return [...values];
  };
  return {
    refresh,
    async publish(bytes: Uint8Array, sink: (checked: Uint8Array) => Promise<void>, other: readonly string[] = []): Promise<void> {
      const checked = Buffer.from(bytes);
      inspectJourneyOutput([checked], requiredEvidenceSecrets(await refresh(), other));
      await sink(checked);
    },
  };
}
