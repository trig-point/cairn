import { GITHUB_HOST } from "@cairn/contract/config";
import { githubRepositoryOwner } from "./github-git-relay.ts";

/** gh flags whose next argument is their value, so it is never read as the command's target. */
const valueFlags = new Set([...["add-assignee", "add-label", "add-project", "add-reviewer", "add-blocked-by", "add-blocking", "add-sub-issue",
  "remove-assignee", "remove-label", "remove-project", "remove-reviewer", "remove-blocked-by", "remove-blocking", "remove-sub-issue",
  "app", "assignee", "attach", "author", "author-email", "base", "blocked-by", "blocking", "body", "body-file", "branch", "color",
  "comment", "duplicate-of", "exclude", "head", "interval", "jq", "json", "label", "limit", "mention", "milestone", "name", "notes",
  "notes-file", "parent", "project", "reason", "recover", "reviewer", "search", "state", "subject", "template", "title", "type",
  "upstream-remote-name", "worktree"].map(name => "--" + name),
  ..."abcelmnpqrstuABFHLST".split("").map(letter => "-" + letter), "-i"]);
/** The subcommands where one of those is a switch instead. */
const switchFlags = new Map<string, readonly string[]>([
  ["pr view", ["-c"]], ["pr status", ["-c"]], ["pr review", ["-c", "--comment", "-a", "-r"]], ["pr merge", ["-s", "-m", "-r"]],
  ["pr comment", ["-e"]], ["pr create", ["-e"]], ["issue view", ["-c"]], ["issue develop", ["-c", "-l"]], ["issue comment", ["-e"]],
  ["issue create", ["-e"]], ["run list", ["-a"]], ["workflow list", ["-a"]], ["release create", ["-p"]],
]);
const apiValueFlags = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template",
  "-p", "--preview", "--input", "--cache", "--hostname"]);
export const repoFlag = /^(?:--(?:repo|branch-repo)(?:=|$)|-[a-zA-Z]*?R=?)(.*)$/u;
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
  const switches = switchFlags.get(`${command} ${parameters[0] ?? ""}`) ?? [];
  for (let index = 0; index < parameters.length; index++) {
    const argument = parameters[index]!;
    if (argument === "--") break;
    if (!argument.startsWith("-")) { positional.push(argument); continue; }
    const repo = command === "api" ? null : repoFlag.exec(argument);
    if (repo !== null) flagged.push(repo[1] || (parameters[++index] ?? ""));
    else if (takesValue.has(argument) && !switches.includes(argument)) index++;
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
