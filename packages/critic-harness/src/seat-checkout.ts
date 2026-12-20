import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { runReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";

interface CheckoutPin {
  readonly repo: string;
  readonly head: string;
  readonly baseRef: string;
}

export function checkoutGitEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, USERPROFILE, XDG_CONFIG_HOME, SystemRoot, SYSTEMROOT } = process.env;
  return { PATH, HOME, USERPROFILE, XDG_CONFIG_HOME, SystemRoot, SYSTEMROOT, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
}

export async function checkoutGit(
  repo: string, deadlineAt: number, argumentList: string[], env = checkoutGitEnvironment(), command = "git",
  supervised?: { signal: AbortSignal; gate: SeatProcessGate; unverifiedDrain?: () => void },
): Promise<string> {
  const timeout = Math.max(1, deadlineAt - Date.now());
  const output = supervised ? (await runReviewPreparation({ command, args: argumentList, cwd: repo, env, limit: 1_048_576,
    ...(supervised.gate.windowsPreparation && { windowsDeadline: deadlineAt }),
    unverifiedDrain: supervised.unverifiedDrain },
    AbortSignal.any([supervised.signal, AbortSignal.timeout(timeout)]), supervised.gate)).toString("utf8") : execFileSync(command, argumentList, {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env,
    timeout, windowsHide: true,
  });
  return argumentList.includes("--show-toplevel")
    ? output.replace(process.platform === "win32" ? /\r?\n$/u : /\n$/u, "") : output.trim();
}

export async function resolveCheckout(input: CheckoutPin, deadlineAt: number, env?: NodeJS.ProcessEnv, command?: string,
  supervised?: Parameters<typeof checkoutGit>[5]): Promise<string> {
  if (!isAbsolute(input.repo) || !/^(?:[\da-f]{40}|[\da-f]{64})$/u.test(input.head) || !input.baseRef.trim()) {
    throw new Error("Expected an absolute checkout, full head commit and resolved base");
  }
  const repo = realpathSync.native(input.repo);
  const root = realpathSync.native(await checkoutGit(repo, deadlineAt, ["rev-parse", "--show-toplevel"], env, command, supervised));
  if (root !== repo) throw new Error("Expected the review checkout root");
  const head = await checkoutGit(repo, deadlineAt, ["rev-parse", "--verify", "HEAD^{commit}"], env, command, supervised);
  if (head !== input.head) throw new Error("Checkout head differs from the review head");
  return repo;
}
