import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { securePrivateDirectory } from "@cairn/host-service";
import { readHiddenPassword } from "./herdr-signing/password.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { publicSetupFailureReason, type SetupCheck } from "./setup-types.ts";
import { overSsh, showBrowserPage, type DashboardBrowser } from "./dashboard-browser.ts";
import { discardTypedAhead } from "./terminal-typed-ahead.ts";

export interface SetupHandoffs {
  /** A run from saved answers, which asks a person nothing. */
  readonly unattended?: boolean;
  confirm?(instruction: string): Promise<boolean>;
  notice?(line: string): void;
  human(instruction: string, check: () => Promise<SetupCheck>, page?: string): Promise<void>;
  terminalTask?(instruction: string, operation: () => Promise<void>): Promise<void>;
  terminal(instruction: string, program: string, argumentsList: readonly string[]): Promise<void>;
  secret(instruction: string, use: (secret: Buffer) => Promise<void>, page?: string, value?: PastedValue, pageInstructions?: readonly string[]): Promise<void>;
  /** Waits for the person with the step deadline paused. */
  waitOnPerson?<Value>(operation: () => Promise<Value>): Promise<Value>;
}
export class HumanStepRequired extends Error {
  readonly page: string | undefined;
  readonly detailLines: readonly string[] | undefined;
  constructor(message: string, page?: string, detailLines?: readonly string[]) {
    super(message);
    this.page = page;
    this.detailLines = detailLines;
  }
}
interface HandoffOptions {
  readonly clock: ToolClock;
  readonly signal: AbortSignal;
  readonly print: (line: string) => void;
  readonly mode: "interactive" | "answers";
  readonly isTTY: boolean;
  readonly browser?: DashboardBrowser;
  readonly runProgram?: typeof runTerminalProgram;
  readonly readConfirmation?: (instruction: string, signal: AbortSignal) => Promise<string>;
  readonly readSecret?: (instruction: string, signal: AbortSignal) => Promise<Buffer>;
  readonly suspendQuestions?: () => () => void;
  readonly holdDeadline?: () => () => void;
  /** Without it, a secret is read from the hidden terminal prompt. */
  readonly pasteFiles?: PasteFiles;
}
/** What the person pastes, as named in setup's lines, and the file name it goes into. */
type PastedValue = Readonly<{ label: string; file: string }>;
export interface PasteFiles {
  readonly folder: string;
  readonly platform: NodeJS.Platform;
  /** Resolves to false when the editor does not start. */
  readonly openEditor: (path: string) => Promise<boolean>;
  readonly secure?: (directories: readonly string[]) => Promise<void>;
  readonly clock?: ToolClock;
}

/**
 * Undefined unless a person at a terminal can see an editor: not over SSH, not on another platform, and never in a test
 * or CI run, whose stdin and stdout are not terminals. The folder sits in the user's temp folder, outside Cairn's state.
 */
export function desktopPasteFiles(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): PasteFiles | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true || overSsh(environment)) return undefined;
  if (platform !== "darwin" && platform !== "win32") return undefined;
  return { folder: join(tmpdir(), `cairn-paste-${randomUUID()}`), platform, openEditor: (path) => openDesktopEditor(path, platform) };
}

function openDesktopEditor(path: string, platform: "darwin" | "win32"): Promise<boolean> {
  return new Promise((resolve) => {
    // Notepad is where the person pastes, so it starts visible.
    const child = platform === "darwin"
      ? spawn("/usr/bin/open", ["-e", path], { shell: false, stdio: "ignore", windowsHide: true })
      : spawn("notepad.exe", [path], { shell: false, stdio: "ignore", windowsHide: false });
    child.once("error", () => { resolve(false); });
    if (platform === "win32") child.once("spawn", () => { child.unref(); resolve(true); });
    else child.once("close", (code) => { resolve(code === 0); });
  });
}

type PastedValueRead = PasteFiles & PastedValue & Readonly<{
  signal: AbortSignal;
  print: (line: string) => void;
  waitOnPerson?: <Value>(operation: () => Promise<Value>) => Promise<Value>;
  normalize?: (saved: string) => string | undefined;
  onInvalid?: () => void;
}>;

/**
 * Creates a private file, opens it in the editor and hands each saved, trimmed value to `use` until it is accepted.
 * An empty save or a rejected value reopens the file. The file is deleted on every exit; false means no editor opened.
 */
export async function readPastedValue(options: PastedValueRead, use: (value: Buffer) => Promise<void>): Promise<boolean> {
  options.signal.throwIfAborted();
  await securePrivateDirectory(options.folder, { platform: options.platform, ...(options.secure === undefined ? {} : { secure: options.secure }) });
  const path = join(options.folder, options.file);
  const fileStamp = (): Promise<string> => stat(path, { bigint: true }).then(
    (entry) => `${entry.ino}:${entry.size}:${entry.mtimeNs}`,
    (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "missing"; throw error; });
  // The empty file's stamp is taken before the editor opens, so a quick save still reads as new.
  const reopen = async (line?: string): Promise<string | undefined> => {
    if (line !== undefined) options.print(line);
    await writeFile(path, "", { mode: 0o600 });
    const stamp = await fileStamp();
    if (!await options.openEditor(path)) return undefined;
    options.print(`Paste the ${options.label} into ${path}, then save.`);
    return stamp;
  };
  await rm(path, { force: true });
  try {
    let seen = await reopen();
    while (seen !== undefined) {
      await (options.waitOnPerson ?? ((operation) => operation()))(() => waitForPoll(options.clock ?? SYSTEM_TOOL_CLOCK, options.signal));
      const current = await fileStamp();
      if (current === seen) continue;
      const saved = current === "missing" ? Buffer.alloc(0) : await readFile(path);
      const contents = saved.toString("utf8");
      saved.fill(0);
      const text = options.normalize === undefined ? contents.trim() : options.normalize(contents);
      if (text === undefined || text === "") {
        options.onInvalid?.();
        seen = await reopen(contents.trim() === "" ? "The file is empty." : `The ${options.label} was not accepted.`);
        continue;
      }
      const value = Buffer.from(text);
      options.print(`Read the ${options.label} (${text.length} characters).`);
      try { await use(value); return true; }
      catch (error) {
        if (options.signal.aborted) throw error;
        seen = await reopen(publicSetupFailureReason(error, `The ${options.label} was not accepted.`));
      } finally { value.fill(0); }
    }
    return false;
  } finally {
    await rm(path, { force: true });
    // Each setup process has its own folder, so nothing else is in it.
    await rm(options.folder, { recursive: true, force: true });
  }
}

export function createSetupHandoffs(options: HandoffOptions): SetupHandoffs {
  const requireHuman = (instruction: string, page?: string, detailLines?: readonly string[]): void => {
    options.signal.throwIfAborted();
    if (options.mode === "answers" || !options.isTTY) throw new HumanStepRequired(instruction, page, detailLines);
    options.print(instruction);
  };
  const run = options.runProgram ?? ((program, argumentsList, signal) => runTerminalProgram(program, argumentsList, signal, { clock: options.clock }));
  const showPage = (page: string): Promise<void> => showBrowserPage({ address: page, open: true }, options.browser, options.print, options.signal);
  const waitOnPerson = async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const release = options.holdDeadline?.();
    try { return await operation(); } finally { release?.(); }
  };
  return {
    unattended: options.mode === "answers",
    notice(line) { options.print(line); },
    waitOnPerson,
    async confirm(instruction) {
      requireHuman(instruction);
      const restoreQuestions = options.suspendQuestions?.();
      try {
        const read = options.readConfirmation ?? (async (prompt, signal) => {
          await discardTypedAhead(process.stdin);
          const terminal = createInterface({ input: process.stdin, output: process.stdout });
          const closed = new Promise<never>((_resolve, reject) => {
            terminal.once("close", () => reject(new HumanStepRequired(prompt)));
            terminal.once("SIGINT", () => reject(new HumanStepRequired(prompt)));
          });
          try { return await Promise.race([terminal.question(`${prompt} [y/n] `, { signal }), closed]); }
          finally { terminal.close(); }
        });
        for (;;) {
          const answer = (await waitOnPerson(() => read(instruction, options.signal))).trim().toLowerCase();
          options.signal.throwIfAborted();
          if (answer === "y" || answer === "yes") { options.print("Confirmed by person"); return true; }
          if (answer === "n" || answer === "no") return false;
        }
      } finally { restoreQuestions?.(); }
    },
    async human(instruction, check, page) {
      const address = setupPage(page);
      requireHuman(instruction, address);
      if (address !== undefined) await showPage(address);
      for (;;) {
        options.signal.throwIfAborted();
        const reading = await check();
        options.signal.throwIfAborted();
        if (reading.state === "done-and-ours") return;
        if (reading.state !== "absent") throw new Error("Human step could not be checked.");
        await waitOnPerson(() => waitForPoll(options.clock, options.signal));
      }
    },
    async terminalTask(instruction, operation) {
      requireHuman(instruction);
      const restoreQuestions = options.suspendQuestions?.();
      try { await waitOnPerson(operation); options.signal.throwIfAborted(); }
      finally { restoreQuestions?.(); }
    },
    async terminal(instruction, program, argumentsList) {
      requireHuman(instruction);
      // A delegated program can prompt for a secret while it owns stdin.
      const restoreQuestions = options.suspendQuestions?.();
      try { await waitOnPerson(() => run(program, argumentsList, options.signal)); }
      finally { restoreQuestions?.(); }
    },
    async secret(instruction, use, page, value, pageInstructions) {
      const address = setupPage(page);
      requireHuman(instruction, address, pageInstructions);
      if (address !== undefined) await showPage(address);
      for (const line of pageInstructions ?? []) options.print(line);
      const restoreQuestions = options.suspendQuestions?.();
      try {
        if (options.pasteFiles !== undefined && value !== undefined
          && await readPastedValue({ clock: options.clock, ...options.pasteFiles, ...value, signal: options.signal, print: options.print, waitOnPerson }, use)) return;
        const read = options.readSecret ?? (async (prompt, signal) => {
          await discardTypedAhead(process.stdin);
          return readHiddenPassword(process.stdin, (text) => { process.stderr.write(text); }, options.clock, { prompt: `${prompt} (hidden): `, signal, ceilingMs: null });
        });
        const secret = await waitOnPerson(() => read(instruction, options.signal));
        try { options.signal.throwIfAborted(); await use(secret); }
        finally { secret.fill(0); }
      } finally { restoreQuestions?.(); }
    },
  };
}

function setupPage(page: string | undefined): string | undefined {
  if (page === undefined) return undefined;
  const url = new URL(page);
  if (!["https:", "http:"].includes(url.protocol) || url.username !== "" || url.password !== "") throw new Error("Unsupported setup page.");
  return url.href;
}

function waitForPoll(clock: ToolClock, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => { clock.clear(timer); signal.removeEventListener("abort", cancel); reject(new Error("Setup interrupted.")); };
    const timer = clock.set(() => { signal.removeEventListener("abort", cancel); resolve(); }, 1_000);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export async function runTerminalProgram(program: string, argumentsList: readonly string[], signal: AbortSignal, options: { readonly clock?: ToolClock; readonly start?: typeof spawn } = {}): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = (options.start ?? spawn)(program, [...argumentsList], { shell: false, stdio: "inherit", windowsHide: false });
    let failed = false;
    const clock = options.clock ?? SYSTEM_TOOL_CLOCK;
    let grace: unknown;
    const cancel = (): void => { child.kill("SIGTERM"); grace = clock.set(() => { child.kill("SIGKILL"); }, 1_000); };
    child.on("error", () => { failed = true; });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.once("close", (code) => {
      if (grace !== undefined) clock.clear(grace);
      signal.removeEventListener("abort", cancel);
      if (failed || signal.aborted || code !== 0) reject(new Error("Terminal step did not finish."));
      else resolve();
    });
  });
}
