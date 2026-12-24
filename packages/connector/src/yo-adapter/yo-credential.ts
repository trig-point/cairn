import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { homedir, userInfo } from "node:os";

import { GATEWAY_UNAVAILABLE, YO_LOGIN_REQUIRED, type Clock } from "./request-policy.ts";
import { yoProgramPath } from "./paths.ts";

export const YO_SECRET_MILLISECONDS = 5_000;
export const YO_COMMAND = { file: yoProgramPath(homedir()), args: ["llm", "proxy", "secret"] };
const MAX_SECRET_BYTES = 4_096;

type Credential = Readonly<{ secret: string; generation: number }>;

function yoEnvironment() {
  const { username } = userInfo();
  return { HOME: homedir(), USER: username, LOGNAME: username, PATH: "/usr/bin:/bin" };
}

export function createYoCredential(clock: Clock, command = YO_COMMAND) {
  let current: Credential | undefined;
  let generation = 0;
  let successfulGeneration = 0;
  let unavailableReason = GATEWAY_UNAVAILABLE;
  let pending: Promise<void> | undefined;
  let killChild: (() => void) | undefined;
  let stopped = false;

  function acquire() {
    if (stopped || pending !== undefined) return pending;
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn(command.file, command.args, { detached: true, env: yoEnvironment(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      return;
    }
    const output = Buffer.alloc(MAX_SECRET_BYTES);
    let length = 0;
    let killed = false;
    // An escaped descendant can hold the pipe open even after the command is reaped.
    const kill = () => {
      if (killed) return;
      killed = true;
      child.stdout.destroy();
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    killChild = kill;
    const cancel = clock.after(YO_SECRET_MILLISECONDS, kill);
    child.stdout.on("data", (chunk: Buffer) => {
      if (killed) return;
      if (length + chunk.length > output.length) return kill();
      length += chunk.copy(output, length);
    });
    child.on("error", kill);
    pending = new Promise<void>((resolve) => {
      child.once("close", (code) => {
        cancel();
        const secret = output.toString("latin1", 0, length).replace(/\r?\n$/, "");
        output.fill(0);
        if (!stopped && !killed && code === 0 && /^[A-Za-z0-9._~+/-]+=*$/u.test(secret)) {
          current = { secret, generation: ++generation };
        }
        killChild = undefined;
        pending = undefined;
        resolve();
      });
    });
    return pending;
  }

  return {
    async warm() {
      await acquire();
      if (current === undefined) throw GATEWAY_UNAVAILABLE;
    },
    get() {
      if (current !== undefined) return current;
      void acquire();
      throw unavailableReason;
    },
    async reject(used: Credential, loginRequired: Promise<boolean>, onExpiry?: () => Promise<void>) {
      if (current === used) {
        current = undefined;
        void acquire();
      }
      const expired = await loginRequired;
      // A newer credential can succeed while this 401's body is still arriving.
      if (used.generation < successfulGeneration) return GATEWAY_UNAVAILABLE;
      if (expired) {
        unavailableReason = YO_LOGIN_REQUIRED;
        void onExpiry?.();
      }
      return unavailableReason;
    },
    accept(used: Credential) {
      if (current !== used) return false;
      successfulGeneration = used.generation;
      unavailableReason = GATEWAY_UNAVAILABLE;
      return true;
    },
    async stop() {
      stopped = true;
      current = undefined;
      killChild?.();
      await pending;
    },
  };
}
