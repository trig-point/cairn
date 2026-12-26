import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PAID_MODEL_PREFIX, paidKeyName } from "@cairn/contract";
import { PAID_CODEX_PROVIDER } from "./model-gateway/codex-default.ts";
import { codexRolloutSettings } from "./session-settings.ts";
import { codexSessionFile } from "./sessions/tokens.ts";

/** A first line holds the session's instructions, some tens of kilobytes. */
const FIRST_LINE_LIMIT_BYTES = 1024 * 1024;

/** Whether a session with no paid record ran on a paid key; "unreadable" when its file can't say. */
/** "paid" is a file that names only one of the paid provider and a key's model; with both, it names the key. */
export type CodexSessionRoute = "paid" | "ordinary" | "unreadable" | Readonly<{ paidKey: string }>;

async function archivedSessionFile(codexHome: string, sessionId: string): Promise<string | undefined> {
  const folder = join(codexHome, "archived_sessions");
  const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const name = names.find(candidate => candidate.startsWith("rollout-") && candidate.endsWith(`-${sessionId}.jsonl`));
  return name === undefined ? undefined : join(folder, name);
}

async function sessionProvider(path: string): Promise<unknown> {
  const file = await open(path, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let line = Buffer.alloc(0);
    while (line.length < FIRST_LINE_LIMIT_BYTES) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, line.length);
      if (bytesRead === 0) break;
      line = Buffer.concat([line, chunk.subarray(0, bytesRead)]);
      const end = line.indexOf("\n");
      if (end < 0) continue;
      const first = JSON.parse(line.subarray(0, end).toString("utf8")) as { type?: unknown; payload?: { model_provider?: unknown } };
      if (first.type !== "session_meta") break;
      return first.payload?.model_provider;
    }
    throw new Error("the Codex session file starts with no session line");
  } finally { await file.close(); }
}

export async function codexSessionRoute(codexHome: string, sessionId: string, signal: AbortSignal,
  onDiagnostic: (message: string) => void): Promise<CodexSessionRoute> {
  let paidProvider = false;
  try {
    const path = await codexSessionFile(codexHome, sessionId) ?? await archivedSessionFile(codexHome, sessionId);
    if (path === undefined) {
      onDiagnostic(`no Codex session file for ${sessionId}`);
      return "unreadable";
    }
    paidProvider = await sessionProvider(path) === PAID_CODEX_PROVIDER;
    const { model } = await codexRolloutSettings(path, codexHome, { sessionId, signal });
    if (model === undefined || !PAID_MODEL_PREFIX.test(model)) return paidProvider ? "paid" : "ordinary";
    const named = paidKeyName.safeParse(model.slice("paid-".length, model.indexOf("/")));
    return paidProvider && named.success ? { paidKey: named.data } : "paid";
  } catch (error: unknown) {
    // The code alone: a parse error quotes the file.
    onDiagnostic(`the Codex session file of ${sessionId} could not be read (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`);
    // A first line that named the paid provider stands, so that no resume takes it to the subscription.
    return paidProvider ? "paid" : "unreadable";
  }
}
