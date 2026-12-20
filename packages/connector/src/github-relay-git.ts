import { spawn } from "node:child_process";
import { once } from "node:events";

type GitSetting = readonly [key: string, value: string];

export function relayGitEnvironment(environment: NodeJS.ProcessEnv, settings: readonly GitSetting[]): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(environment).filter(([name]) =>
    !/^(?:GIT_CONFIG(?:_(?!GLOBAL$|SYSTEM$|NOSYSTEM$).*)?|GIT_TRACE.*|GIT_CURL_VERBOSE|GIT_ASKPASS|SSH_ASKPASS(?:_REQUIRE)?|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/iu.test(name)));
  return {
    ...clean, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C",
    GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value],
    ])),
  };
}

export function invokeRelayGit(program: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd?: string, stdin: "inherit" | "ignore" = "inherit") {
  const child = spawn(program, args, { cwd, env, stdio: [stdin, "pipe", "pipe"], windowsHide: true });
  const closed = once(child, "close").then(([status]) => typeof status === "number" ? status : 1);
  return { stdout: child.stdout, stderr: child.stderr, closed };
}
