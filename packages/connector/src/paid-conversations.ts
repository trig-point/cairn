import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isResumeSessionId, paidKeyName, RESUME_SESSION_ID_PATTERN } from "@cairn/contract";
import { writeFileDurably } from "./durable-write.ts";

export type LaunchAccount = string | null;

/** How long a paid port waits for its hook, and the hook for itself. */
export const PAID_HOOK_WAIT_MILLISECONDS = 10_000;

export function paidConversationsPath(stateRoot: string): string {
  return join(stateRoot, "paid-sessions");
}

export function paidAccount(folder: string | undefined, sessionId: string): LaunchAccount {
  if (folder === undefined || !isResumeSessionId(sessionId)) return null;
  const path = join(folder, sessionId);
  let name: string;
  try {
    name = readFileSync(path, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${path} could not be read`, { cause: error });
  }
  if (!paidKeyName.safeParse(name).success) throw new Error(`${path} holds no paid key name`);
  return name;
}

/** Codex has no hook: its session is put on the list before its pane starts. */
export function recordPaidSession(folder: string, sessionId: string, name: string): void {
  if (!isResumeSessionId(sessionId)) throw new Error("no session ID to record on a paid key");
  const written = writeFileDurably(join(folder, sessionId), name, 0o600);
  if (!written.written) throw new Error(written.error);
}

/**
 * The hook Claude runs on a paid port. The marker says that the session open in the pane is on record for this
 * key, and the port is open only while it is there. Lanes already running pass `folder name marker`: a new
 * argument goes at the end.
 */
const PAID_HOOK_PROGRAM = `import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
const [folder, name, marker] = process.argv.slice(2);
let input;
// A block answer shows the person the line alone; SessionStart takes none, so it exits 2.
const stop = (line) => {
  if (input === undefined || input.hook_event_name === "SessionStart") { writeSync(2, line + "\\n"); process.exit(2); }
  writeSync(1, JSON.stringify({ decision: "block", reason: line }));
  process.exit(0);
};
const failed = (cause) => {
  if (input === undefined || input.hook_event_name === "SessionStart") rmSync(marker, { force: true });
  stop("Cairn did not send this: the paid record cannot be used (" + cause + ").");
};
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, text, { mode: 0o600 }); };
// Node cannot fsync a directory on Windows, where NTFS journals the rename itself.
const flush = (directory) => {
  if (process.platform === "win32") return;
  const descriptor = openSync(directory, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
};
// On disk before the marker: a record lost to a power cut would resume on the subscriptions.
const record = (path) => {
  const made = mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temporary = path + "." + process.pid;
  const descriptor = openSync(temporary, "w", 0o600);
  try { writeFileSync(descriptor, name); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  renameSync(temporary, path);
  flush(folder);
  if (made !== undefined) flush(dirname(folder));
};
setTimeout(() => failed("it took too long"), ${String(PAID_HOOK_WAIT_MILLISECONDS)});
try {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  input = JSON.parse(text);
  if (!${String(RESUME_SESSION_ID_PATTERN)}.test(input.session_id)) throw new Error("no session ID");
  const file = join(folder, input.session_id);
  let recorded;
  try { recorded = readFileSync(file, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (input.hook_event_name === "SessionStart") {
    const { source } = input;
    if (recorded === undefined && source !== "resume" && source !== "compact" && (source !== "fork" || existsSync(marker))) {
      record(file);
      recorded = name;
    }
    if (recorded !== name) rmSync(marker, { force: true });
    else if (!existsSync(marker)) write(marker, "");
  } else if (recorded === undefined) {
    stop("Cairn: this conversation is not recorded on this paid key. Type /clear or start a new agent on it.");
  } else if (recorded !== name) {
    stop("Cairn: this conversation runs on another paid key. Start a new agent on it.");
  }
  process.exit(0);
} catch (error) {
  failed(error.code ?? error.message);
}
`;

export function writePaidHook(folder: string): string {
  const path = `${folder}-hook.mjs`;
  if (existsSync(path) && readFileSync(path, "utf8") === PAID_HOOK_PROGRAM) return path;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${String(process.pid)}`, PAID_HOOK_PROGRAM, { mode: 0o600 });
  renameSync(`${path}.${String(process.pid)}`, path);
  return path;
}
