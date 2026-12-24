import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { SERVICE_HOME } from "./yo-credential.ts";

const run = promisify(execFile);
const STATE_DIRECTORY = join(SERVICE_HOME, ".local/state/cairn");
const TITLE = "Yo sign-in expired";
const BODY = "Yo's sign-in expired on this-Mac (the host Mac). Reconnect Cloudflare WARP on that Mac, then run:\n\n```\nyo llm login\n```\n";

type AlertFailure = "posting-pane-required" | "post-failed";

function askError(error: unknown, message: string): boolean {
  return error instanceof Error && "stderr" in error && typeof error.stderr === "string" &&
    error.stderr.split(/\r?\n/u).includes(`cairn ask: ${message}`);
}

type AskState = { id: string; posted: boolean };

export function createLoginAlert({ statePath, post, withdraw, log }: {
  statePath: string;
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
    const state = JSON.parse(text);
    if (typeof state?.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(state.id) ||
        typeof state.posted !== "boolean") throw new Error("invalid yo alert state");
    loaded = true;
    return lastState = state;
  }

  async function save(state: AskState) {
    const pending = `${statePath}.${randomUUID()}`;
    try {
      await writeFile(pending, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(pending, statePath);
      lastState = state;
    } finally { await rm(pending, { force: true }); }
  }

  function enqueue(action: "post" | "withdraw", update: () => Promise<void>) {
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

  return {
    failure: () => failure,
    expired: () => enqueue("post", async () => {
      let state = await load();
      if (!state) {
        state = { id: randomUUID(), posted: false };
        await save(state);
      }
      if (state.posted || attempted === state.id) return;
      attempted = state.id;
      await post(state.id);
      failure = undefined;
      lastState = { ...state, posted: true };
      try { await save(lastState); }
      catch { log("review-adapter: yo-login-ask-state-save-failed"); }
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

function cairn(cliPath: string, args: string[]) {
  const env = { ...process.env };
  delete env.HERDR_PANE_ID;
  return run(cliPath, args, {
    env, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  });
}

export function serviceLoginAlert({
  cliPath, stateDirectory = STATE_DIRECTORY, invoke = cairn, log = console.error,
}: {
  cliPath: string;
  stateDirectory?: string;
  invoke?: (cliPath: string, args: string[]) => Promise<{ stdout: string }>;
  log?: (message: string) => void;
}) {
  return createLoginAlert({
    statePath: join(stateDirectory, "review-adapter-yo-login.json"),
    async post(id) {
      const directory = await mkdtemp(join(stateDirectory, "review-adapter-ask-"));
      try {
        const body = join(directory, "body.md");
        await writeFile(body, BODY, { mode: 0o600 });
        const { stdout } = await invoke(cliPath, ["ask", "post", "--crew", "cairn", "--id", id, "--title", TITLE, "--body-file", body]);
        if (!/^https?:\/\/\S+$/u.test(stdout.trim())) throw new Error("Operator ask link unavailable");
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
    async withdraw(id) {
      try {
        const { stdout } = await invoke(cliPath, ["ask", "withdraw", id]);
        if (JSON.parse(stdout).status !== "withdrawn") throw new Error("Operator ask withdrawal unconfirmed");
      } catch (error) {
        if (!askError(error, "Ask is closed") && !askError(error, "Ask not found")) throw error;
      }
    },
    log,
  });
}
