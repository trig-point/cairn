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
  ["issue create", ["-e"]], ["run list", ["-a"]], ["workflow list", ["-a"]], ["workflow run", ["--json"]], ["release create", ["-p"]],
]);
const apiValueFlags = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "-t", "--template",
  "-p", "--preview", "--input", "--cache", "--hostname"]);
const repoFlags = new Set(["-R", "--repo", "--branch-repo"]);
export const repoFlag = /^(?:--(?:repo|branch-repo)(?:=|$)|-[a-zA-Z]*?R=?)(.*)$/u;
const itemAddress = new RegExp(`^https://${GITHUB_HOST}/([^/?#]+/[^/?#]+)/(?:pull|issues)/[0-9]+(?:[/?#]|$)`, "iu");
const apiPath = new RegExp(`^(?:https://api[.]${GITHUB_HOST})?/?repos/([^/?#{}]+/[^/?#{}]+)`, "iu");

function repositoryName(value: string): string | undefined {
  const name = value.replace(new RegExp(`^(?:https://)?${GITHUB_HOST}/`, "iu"), "").replace(/\/$/u, "").replace(/([^/])\.git$/iu, "$1");
  return githubRepositoryOwner(name) === undefined ? undefined : name;
}

const aliases = new Map([["ls", "list"], ["new", "create"]]);

/** Reads one flag the way gh does: joined short flags run until one takes a value. */
function readFlag(argument: string, takesValue: (flag: string) => boolean): Readonly<{ flag: string; value: string | undefined }> {
  if (argument.startsWith("--")) {
    const equals = argument.indexOf("=");
    return equals < 0 ? { flag: argument, value: undefined } : { flag: argument.slice(0, equals), value: argument.slice(equals + 1) };
  }
  for (let index = 1; index < argument.length; index++) {
    const flag = "-" + argument[index]!;
    if (takesValue(flag)) return { flag, value: argument.slice(index + 1).replace(/^=/u, "") || undefined };
  }
  return { flag: argument, value: undefined };
}

/**
 * The repositories a gh command names itself, the one gh will act on first. gh puts an address ahead of `-R`.
 * `branch` is where `gh issue develop` creates the branch, never what it acts on.
 */
export function commandRepositories(command: string, parameters: readonly string[]): Readonly<{ targets: string[]; branch: string[] }> {
  const flagged: string[] = [];
  const branch: string[] = [];
  const positional: string[] = [];
  const takesValue = (flag: string): boolean => {
    if (command === "api") return apiValueFlags.has(flag);
    const subcommand = positional[0] ?? "";
    const switches = switchFlags.get(`${command} ${aliases.get(subcommand) ?? subcommand}`) ?? [];
    return repoFlags.has(flag) || (valueFlags.has(flag) && !switches.includes(flag));
  };
  for (let index = 0; index < parameters.length; index++) {
    const argument = parameters[index]!;
    if (argument === "--") { positional.push(...parameters.slice(index + 1)); break; }
    if (!argument.startsWith("-")) { positional.push(argument); continue; }
    const { flag, value } = readFlag(argument, takesValue);
    if (!takesValue(flag)) continue;
    const given = value ?? parameters[++index] ?? "";
    if (flag === "--branch-repo") branch.push(given);
    else if (command !== "api" && repoFlags.has(flag)) flagged.push(given);
  }
  let named: (string | undefined)[] = [];
  if (command === "api") named = [apiPath.exec(positional[0] ?? "")?.[1]];
  else if (command === "pr" || command === "issue") named = positional.map(value => itemAddress.exec(value)?.[1]);
  else if (command === "repo" && (positional[0] === "view" || positional[0] === "clone")) named = [positional[1]];
  const names = (values: readonly (string | undefined)[]) => values.flatMap(value => {
    const name = value === undefined ? undefined : repositoryName(value);
    return name === undefined ? [] : [name];
  });
  return { targets: names([...named, ...flagged]), branch: names(branch) };
}
