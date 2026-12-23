import { GITHUB_WEB_ORIGIN, LINEAR_WEB_ORIGIN, normalizeRepositoryKey, type LinearTeamKeysResponse } from "@cairn/contract";

import type { Surroundings, TextPart, TextRule } from "./textRules.ts";

/** What the page knows that turns a ticket key, a number or a hash into a link; without a fact the text stays plain. */
export interface ReferenceFacts {
  /** The `owner/repo` the agent's current session was started in. */
  readonly githubRepo?: string | undefined;
  readonly teamKeys?: LinearTeamKeysResponse | undefined;
  /** The names that link to a live agent. */
  readonly agentNames?: readonly string[] | undefined;
}

const TOUCHES_BEFORE = /(?:[\p{L}\p{N}_\-/\\@#]|[\p{L}\p{N}]\.)$/u;
const TOUCHES_AFTER = /^(?:[\p{L}\p{N}_\-/\\@#]|\.[\p{L}\p{N}])/u;

/** True when the match stands on its own: nothing joins it to a longer name, and its token is not an address. */
function standsAlone(text: string, start: number, end: number): boolean {
  const after = text.slice(end);
  // Four code units hold the two characters either test reads, without scanning the whole run.
  if (TOUCHES_BEFORE.test(text.slice(Math.max(0, start - 4), start)) || TOUCHES_AFTER.test(after)) return false;
  let from = start;
  while (from > 0 && !/\s/u.test(text.charAt(from - 1))) from -= 1;
  const token = `${text.slice(from, end)}${/^\S*/u.exec(after)?.[0] ?? ""}`;
  return !token.includes("://");
}

/** What a link stands for; kept as node data, which neither Markdown nor HTML can write, so only these rules set it. */
export type Reference =
  | Readonly<{ kind: "ticket"; key: string }>
  | Readonly<{ kind: "pull-request"; repository: string; number: number }>
  | Readonly<{ kind: "commit"; repository: string; hash: string }>
  | Readonly<{ kind: "agent"; name: string }>;

/** A rule that links each standalone match `address` can name. */
function linkRule(pattern: RegExp, address: (match: RegExpExecArray, before: string) => string | undefined, reference: (match: RegExpExecArray) => Reference): TextRule {
  return {
    kind: "parts",
    in: "both",
    find: (run: string, _inCode: boolean, around: Surroundings): TextPart[] => {
      const text = `${around.before}${run}${around.after}`;
      const parts: TextPart[] = [];
      for (const match of run.matchAll(pattern)) {
        const end = match.index + match[0].length;
        const start = around.before.length + match.index;
        if (!standsAlone(text, start, around.before.length + end)) continue;
        const href = address(match, text.slice(0, start));
        if (href === undefined) continue;
        parts.push({ start: match.index, end, node: { type: "element", tagName: "a", properties: { href }, data: { reference: reference(match) }, children: [{ type: "text", value: match[0] }] } });
      }
      return parts;
    },
  };
}

function pullRequests(githubRepo: string | undefined): TextRule {
  return linkRule(/(?:(?<![A-Za-z0-9-])([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+))?#([1-9]\d*)/gu, ([, named, number], before) => {
    // A colon makes the name part of a port or an ssh address, and a `.git` ending is a clone address.
    if (named !== undefined && (before.endsWith(":") || normalizeRepositoryKey(named) !== named.toLowerCase())) return undefined;
    const repository = named ?? githubRepo;
    return repository === undefined ? undefined : `${GITHUB_WEB_ORIGIN}/${repository}/pull/${String(number)}`;
  }, ([, named, number]) => ({ kind: "pull-request", repository: named ?? githubRepo ?? "", number: Number(number) }));
}

// An unread connection could hold the same key, and a shared key has two answers: both stay plain.
function ticketKeys(list: LinearTeamKeysResponse | undefined): TextRule {
  const teams = list?.incomplete === null ? list.teams : [];
  const workspaces = new Map(teams.filter((team) => !team.shared).map((team) => [team.key, team.workspace]));
  return linkRule(/(?<![A-Z0-9])([A-Z][A-Z0-9]*)-[1-9]\d*/gu, ([ticket, key]) => {
    const workspace = workspaces.get(key ?? "");
    return workspace === undefined ? undefined : `${LINEAR_WEB_ORIGIN}/${workspace}/issue/${ticket}`;
  }, ([ticket]) => ({ kind: "ticket", key: ticket }));
}

// A short hash needs a digit and a letter, so words such as `defaced` and plain numbers stay plain.
function commits(githubRepo: string | undefined): TextRule {
  return linkRule(/[0-9a-f]{7,40}/gu, ([hash]) => {
    const hashLike = hash.length === 40 || (/\d/u.test(hash) && /[a-f]/u.test(hash));
    return githubRepo === undefined || !hashLike ? undefined : `${GITHUB_WEB_ORIGIN}/${githubRepo}/commit/${hash}`;
  }, ([hash]) => ({ kind: "commit", repository: githubRepo ?? "", hash }));
}

// Longest first, so a name that starts another never cuts it short. The link reads the agent's address itself.
function agents(names: readonly string[]): TextRule {
  const escaped = [...names].sort((left, right) => right.length - left.length).map((name) => name.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&"));
  return linkRule(new RegExp(escaped.join("|"), "gu"), () => "#", ([name]) => ({ kind: "agent", name }));
}

export function referenceRules({ githubRepo, teamKeys, agentNames = [] }: ReferenceFacts): readonly TextRule[] {
  return [pullRequests(githubRepo), ticketKeys(teamKeys), commits(githubRepo), ...(agentNames.length === 0 ? [] : [agents(agentNames)])];
}
