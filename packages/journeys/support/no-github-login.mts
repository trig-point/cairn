import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname } from "node:path";

/** gh counts each of these as a login, and some steps have the job's own. */
export const GITHUB_TOKEN_VARIABLES: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

export const LOGIN_CHECKS = ["at the start", "at the end"] as const;
type Moment = typeof LOGIN_CHECKS[number];
type Answer = { code: unknown; output: string };

function gitHubCliStatus(environment: NodeJS.ProcessEnv): Promise<Answer> {
  const [program, args] = process.platform === "win32" ? ["cmd.exe", ["/d", "/c", "gh", "auth", "status"]] as const : ["/bin/zsh", ["-lc", "gh auth status"]] as const;
  return new Promise(resolve => {
    execFile(program, args, { env: environment, timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => { resolve({ code: error ? error.code ?? "none" : 0, output: `${stdout}${stderr}` }); });
  });
}

/** "no" needs two facts: no saved sign-in file, and gh's own words. An error or a missing gh is never a "no". */
async function gitHubLogin(hostsFile: string, ask: typeof gitHubCliStatus): Promise<string> {
  if (existsSync(hostsFile)) return "yes";
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !GITHUB_TOKEN_VARIABLES.includes(name.toUpperCase())));
  const { code, output } = await ask({ ...environment, GH_CONFIG_DIR: dirname(hostsFile) });
  if (code === 0) return "yes";
  return /not logged into any GitHub hosts/iu.test(output) ? "no" : `not tested (gh auth status ended with ${String(code)})`;
}

/** Test guests must never hold a person's GitHub login. Says so in the log and the summary, and fails on any answer but "no". */
export async function requireNoGitHubLogin(moment: Moment, hostsFile: string, { ask = gitHubCliStatus, say = (line: string) => { console.log(line); } } = {}): Promise<void> {
  const line = `GitHub login ${moment}: ${await gitHubLogin(hostsFile, ask)}`;
  say(line);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (!line.endsWith(": no")) throw new Error(line);
}

/** Prints a guest's answers and returns each that isn't "no". A missing one counts only for a required check: a stage that failed may not have got to it. */
export function gitHubLoginProblems(lines: readonly string[], required: readonly Moment[] = LOGIN_CHECKS): string[] {
  const answers = LOGIN_CHECKS.flatMap(moment => lines.find(line => line.startsWith(`GitHub login ${moment}: `)) ?? (required.includes(moment) ? [`GitHub login ${moment}: not reported`] : []));
  for (const answer of answers) console.log(answer);
  return answers.filter(answer => !answer.endsWith(": no"));
}
