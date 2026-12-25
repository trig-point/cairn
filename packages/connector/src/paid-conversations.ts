import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isResumeSessionId, paidKeyName, RESUME_SESSION_ID_PATTERN } from "@cairn/contract";

export type LaunchAccount = string | null;

/** One file per paid session, named by its ID and holding the key's name. No folder means none is paid. */
export function paidConversationsPath(stateRoot: string): string {
  return join(stateRoot, "paid-sessions");
}

/** A record is there and cannot be trusted, so what it names must not be guessed. */
class PaidRecordUnreadable extends Error {}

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
 * The hook Claude runs on a paid port. The marker says that the session open in the pane is on record for this
 * key, and the port is open only while it is there. Lanes already running pass `folder name marker`: a new
 * argument goes at the end.
 */
const PAID_HOOK_PROGRAM = `import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [folder, name, marker] = process.argv.slice(2);
let input;
const stop = (line) => { process.stderr.write(line + "\\n"); process.exit(2); };
const failed = (cause) => {
  if (input === undefined || input.hook_event_name === "SessionStart") rmSync(marker, { force: true });
  stop("Cairn did not send this: the paid record cannot be used (" + cause + ").");
};
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, text, { mode: 0o600 }); };
setTimeout(() => failed("it took too long"), 10_000);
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
      write(file + "." + process.pid, name);
      renameSync(file + "." + process.pid, file);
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
