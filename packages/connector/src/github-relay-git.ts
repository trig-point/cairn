import { spawn } from "node:child_process";
import { once } from "node:events";
import { GITHUB_HOST } from "@cairn/contract/config";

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

/** For a fetch of one checked relay URL out of a checkout that is not trusted. */
export function relayFetchSettings(relay: string, destination: string): GitSetting[] {
  return [
    [`url.${relay}.insteadOf`, `https://${GITHUB_HOST}/`],
    [`url.${destination}.insteadOf`, destination],
    ["credential.helper", ""], ["credential.interactive", "false"],
    [`http.${destination}.proxy`, ""], [`http.${destination}.followRedirects`, "false"],
    [`http.${destination}.extraHeader`, ""],
    ["protocol.allow", "never"], ["protocol.http.allow", "always"],
    ["core.hooksPath", process.platform === "win32" ? "NUL" : "/dev/null"], ["core.fsmonitor", "false"],
  ];
}

export const RELAY_FETCH_ARGUMENTS = [
  "-c", "transfer.bundleURI=false", "-c", "fetch.bundleURI=",
  "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance",
] as const;
