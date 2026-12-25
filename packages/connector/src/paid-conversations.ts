import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isResumeSessionId, paidKeyName, RESUME_SESSION_ID_PATTERN } from "@cairn/contract";

export type LaunchAccount = string | null;

/** One file per paid session, named by its ID and holding the key's name. No folder means none is paid. */
export function paidConversationsPath(stateRoot: string): string {
  return join(stateRoot, "paid-sessions");
}

/** A record is there and cannot be trusted, so what it names must not be guessed. */
export class PaidRecordUnreadable extends Error {}

export function paidAccount(folder: string | undefined, sessionId: string): LaunchAccount {
  if (folder === undefined || !isResumeSessionId(sessionId)) return null;
  const path = join(folder, sessionId);
  let name: string;
  try {
    name = readFileSync(path, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new PaidRecordUnreadable(`${path} could not be read`, { cause: error });
  }
  if (!paidKeyName.safeParse(name).success) throw new PaidRecordUnreadable(`${path} holds no paid key name`);
  return name;
}

/**
 * The hook Claude runs on a paid port. It writes the session down before the prompt is sent and then leaves
 * the marker the port waits for. A session opened by /resume is written at its first prompt, not before.
 */
export const PAID_HOOK_PROGRAM = `import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [folder, name, marker] = process.argv.slice(2);
const stop = (cause) => { process.stderr.write("Cairn did not send this: the paid key could not be recorded (" + cause + ").\\n"); process.exit(2); };
setTimeout(() => stop("it took too long"), 10_000);
try {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const input = JSON.parse(text);
  if (input.hook_event_name !== "SessionStart" || input.source === "startup" || input.source === "clear") {
    if (!${String(RESUME_SESSION_ID_PATTERN)}.test(input.session_id)) throw new Error("no session ID");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, input.session_id);
    writeFileSync(file + "." + process.pid, name, { mode: 0o600 });
    renameSync(file + "." + process.pid, file);
  }
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
  writeFileSync(marker, "");
  process.exit(0);
} catch (error) {
  stop(error.code ?? error.message);
}
`;

/** Beside the folder, where an update of Cairn leaves it in place for the lanes already running. */
export function writePaidHook(folder: string): string {
  const path = `${folder}-hook.mjs`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${String(process.pid)}`, PAID_HOOK_PROGRAM, { mode: 0o600 });
  renameSync(`${path}.${String(process.pid)}`, path);
  return path;
}
