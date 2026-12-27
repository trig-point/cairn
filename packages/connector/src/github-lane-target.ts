import { GITHUB_HOST } from "@cairn/contract/config";
import { githubRepositoryOwner } from "./github-git-relay.ts";

/** gh flags whose next argument is their value, so it is never read as the command's target. */
const valueFlags = new Set(["-b", "--body", "--body-file", "-t", "--title", "--subject", "-n", "--notes", "--notes-file", "-q", "--jq",
  "--template", "--json", "-B", "--base", "-H", "--head", "-S", "--search", "-L", "--limit", "-c", "--comment", "--branch"]);
const apiValueFlags = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template",
  "-p", "--preview", "--input", "--cache", "--hostname"]);
const repoFlag = /^(?:--repo(?:=|$)|-[a-zA-Z]*?R=?)(.*)$/u;
const itemAddress = new RegExp(`^https://${GITHUB_HOST}/([^/?#]+/[^/?#]+)/(?:pull|issues)/[0-9]+(?:[/?#]|$)`, "iu");
const apiPath = new RegExp(`^(?:https://api[.]${GITHUB_HOST})?/?repos/([^/?#{}]+/[^/?#{}]+)`, "iu");

function repositoryName(value: string): string | undefined {
  const name = value.replace(new RegExp(`^(?:https://)?${GITHUB_HOST}/`, "iu"), "").replace(/\/$/u, "").replace(/([^/])\.git$/iu, "$1");
  return githubRepositoryOwner(name) === undefined ? undefined : name;
}

/**
 * The repositories a gh command names itself, the one gh will act on first. gh puts an address ahead of `-R`.
 */
export function commandRepositories(command: string, parameters: readonly string[]): string[] {
  const flagged: string[] = [];
  const positional: string[] = [];
  const takesValue = command === "api" ? apiValueFlags : valueFlags;
  // `pr review --comment` is a switch, not a flag with a value.
  const isSwitch = (flag: string) => parameters[0] === "review" && (flag === "-c" || flag === "--comment");
  for (let index = 0; index < parameters.length; index++) {
    const argument = parameters[index]!;
    if (argument === "--") break;
    if (!argument.startsWith("-")) { positional.push(argument); continue; }
    const repo = command === "api" ? null : repoFlag.exec(argument);
    if (repo !== null) flagged.push(repo[1] || (parameters[++index] ?? ""));
    else if (takesValue.has(argument) && !isSwitch(argument)) index++;
  }
  let named: (string | undefined)[] = [];
  if (command === "api") named = [apiPath.exec(positional[0] ?? "")?.[1]];
  else if (command === "pr" || command === "issue") named = positional.map(value => itemAddress.exec(value)?.[1]);
  else if (command === "repo" && (positional[0] === "view" || positional[0] === "clone")) named = [positional[1]];
  return [...named, ...flagged].flatMap(value => {
    const name = value === undefined ? undefined : repositoryName(value);
    return name === undefined ? [] : [name];
  });
}
