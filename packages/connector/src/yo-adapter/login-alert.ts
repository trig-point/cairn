import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";

import { alertStatePath } from "./paths.ts";

const run = promisify(execFile);
const STATE_DIRECTORY = dirname(alertStatePath(homedir()));
const TITLE = "Yo sign-in expired";
const body = (machine: string) => `Yo's sign-in expired on ${machine}. Reconnect Cloudflare WARP on that Mac, then run:\n\n\`\`\`\nyo llm login\n\`\`\`\n`;
// The CLI gives up at its own deadline; the extra covers starting it.
export const ASK_CHILD_MILLISECONDS = ASK_COMMAND_DEADLINE_MILLISECONDS + 5_000;

type AlertFailure = "posting-pane-required" | "post-failed";

function askError(error: unknown, message: string): boolean {
  return error instanceof Error && "stderr" in error && typeof error.stderr === "string" &&
    error.stderr.split(/\r?\n/u).includes(`cairn ask: ${message}`);
}

type AskState = { id: string; posted: boolean };

type HostCopy = "open" | "closed" | "absent";

export function createLoginAlert({ statePath, post, check, withdraw, log }: {
  statePath: string;
  check: (id: string) => Promise<HostCopy>;
  post: (id: string) => Promise<void>;
  withdraw: (id: string) => Promise<void>;
  log: (message: string) => void;
}) {
  let queue = Promise.resolve();
  let attempted: string | undefined;
  let failure: AlertFailure | undefined;
  let lastAction: "post" | "withdraw" | undefined;
  let lastState: AskState | undefined;
  let loaded = false;

  async function load(): Promise<AskState | undefined> {
    if (loaded) return lastState;
    let text: string;
    try { text = await readFile(statePath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        loaded = true;
        return undefined;
      }
      throw error;
    }
    const state = JSON.parse(text) as Partial<AskState> | null;
    if (typeof state?.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(state.id) ||
        typeof state.posted !== "boolean") throw new Error("invalid yo alert state");
    loaded = true;
    return lastState = state as AskState;
  }

  async function save(state: AskState) {
    const pending = `${statePath}.${randomUUID()}`;
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(pending, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(pending, statePath);
      lastState = state;
    } finally { await rm(pending, { force: true }); }
  }

  function enqueue(action: "post" | "withdraw", update: () => Promise<void>): Promise<void> {
    if (lastAction === action) return queue;
    lastAction = action;
    queue = queue.then(update).catch((error: unknown) => {
      if (action === "post") {
        failure = askError(error, "Use --pane to name the posting pane") ? "posting-pane-required" : "post-failed";
        log(`review-adapter: yo-login-ask-post-failed (${failure})`);
      } else {
        log("review-adapter: yo-login-ask-withdraw-failed");
      }
    }).finally(() => {
      if (lastAction === action && queue === current) lastAction = undefined;
    });
    const current = queue;
    return queue;
  }

  async function markPosted(state: AskState) {
    failure = undefined;
    lastState = { ...state, posted: true };
    try { await save(lastState); }
    catch { log("review-adapter: yo-login-ask-state-save-failed"); }
  }

  /** The ask to post, or nothing when the host already holds it open. A saved, unconfirmed ID may have reached the host. */
  async function unposted(): Promise<AskState | undefined> {
    const saved = await load();
    if (saved?.posted) return undefined;
    const copy = saved ? await check(saved.id) : "absent";
    // Closed after this process tried it means it reached the host and was answered: one expiry gets one ask.
    if (saved && (copy === "open" || (copy === "closed" && attempted === saved.id))) {
      await markPosted(saved);
      return undefined;
    }
    if (saved && copy === "absent") return saved;
    const fresh = { id: randomUUID(), posted: false };
    await save(fresh);
    return fresh;
  }

  return {
    failure: () => failure,
    expired: () => enqueue("post", async () => {
      const state = await unposted();
      if (!state) return;
      attempted = state.id;
      await post(state.id);
      await markPosted(state);
    }),
    recovered: () => enqueue("withdraw", async () => {
      const state = await load();
      if (!state) return;
      await withdraw(state.id);
      await rm(statePath, { force: true });
      lastState = undefined;
      attempted = undefined;
      failure = undefined;
    }),
  };
}

function cairn(cliPath: string, args: string[], timeout: number) {
  const env = { ...process.env };
  delete env.HERDR_PANE_ID;
  return run(process.execPath, [cliPath, ...args], {
    env, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
  });
}

/** This release's own CLI, beside the connector package. */
const RELEASE_CLI = fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url));

export function serviceLoginAlert({
  cliPath = RELEASE_CLI, stateDirectory = STATE_DIRECTORY, machine = hostname(), invoke = cairn, log = console.error,
}: {
  cliPath?: string;
  stateDirectory?: string;
  machine?: string;
  invoke?: (cliPath: string, args: string[], timeout: number) => Promise<{ stdout: string }>;
  log?: (message: string) => void;
} = {}) {
  return createLoginAlert({
    statePath: join(stateDirectory, basename(alertStatePath(homedir()))),
    async post(id) {
      const directory = await mkdtemp(join(stateDirectory, "review-adapter-ask-"));
      try {
        const file = join(directory, "body.md");
        await writeFile(file, body(machine), { mode: 0o600 });
        const { stdout } = await invoke(cliPath, ["ask", "post", "--crew", "cairn", "--id", id, "--title", TITLE, "--body-file", file], ASK_CHILD_MILLISECONDS);
        if (!/^https?:\/\/\S+$/u.test(stdout.trim())) throw new Error("Operator ask link unavailable");
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
    async check(id) {
      try {
        const { stdout } = await invoke(cliPath, ["ask", "get", id], ASK_CHILD_MILLISECONDS);
        return (JSON.parse(stdout) as { status?: unknown }).status === "open" ? "open" : "closed";
      } catch (error) {
        if (askError(error, "Ask not found")) return "absent";
        throw error;
      }
    },
    async withdraw(id) {
      try {
        const { stdout } = await invoke(cliPath, ["ask", "withdraw", id], ASK_CHILD_MILLISECONDS);
        if ((JSON.parse(stdout) as { status?: unknown }).status !== "withdrawn") throw new Error("Operator ask withdrawal unconfirmed");
      } catch (error) {
        if (!askError(error, "Ask is closed") && !askError(error, "Ask not found")) throw error;
      }
    },
    log,
  });
}
