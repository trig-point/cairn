/*
 * The product's own guides for agents, served by `guide_read` and `cairn guide`.
 * A release holds the product's guides; a person's own rules belong in their profile, not here.
 */

import { z } from "zod";
import type { AgentRole } from "./agent-role.ts";
import { LINEAR_WEB_ORIGIN } from "./linear-team-keys.ts";

export type Guide = Readonly<{
  name: string;
  /** When an agent should read it; one line, shown in the list. */
  when: string;
  text: string;
}>;

const ASK_GUIDE = `# Ask the person a question

## When
- Only the person can decide, and the choice changes what you do next, or you cannot undo it.
- Do not ask what you can find out yourself, or what their rules already answer.
- If another agent gave you this work, ask that agent instead.

## How
1. Ask one question, with two to four buttons. Put the one you recommend first.
2. Make a new UUID for this question.
3. With your file tool, not a shell command, write a JSON file:

       {"id": "<uuid>", "crew": "<crew>", "title": "<the question>",
        "options": ["<choice>", "<choice>"], "body": "<what you found and what each choice means>"}

   <crew> is the name of your crew. If you have none, use the name of the project.
   crew, title and each choice are one line of at most 120 characters.
4. Run this, and put no text of the question on the command line:

       cairn ask post --file "<path of that file>"

   It prints a link: give it to the person. In Git Bash on Windows, type cairn.cmd for cairn.

If the post is not confirmed, run the same line again with the same file.
If your sandbox stops the command from connecting, ask to run it outside the sandbox.

## After posting
Finish the work that does not depend on the answer. The answer may or may not be typed into your
session, so check once before you need it, or before you end your turn:

    cairn ask get <uuid>

Never check in a loop.
If it is still open, stop that part, say what is waiting, and do not choose for the person.
`;

const PLAN_GUIDE = `# From a wish to tickets

For something new that the person wants built. If there is a ticket already, if it is a small change,
or if they want no tickets, do the work without this guide.

## Before you write
1. Read the code that is there. If you have a Linear tool, search for tickets that already cover the
   wish and show what you find. If you have none, say so now: ${LINEAR_WEB_ORIGIN}/docs/mcp shows how
   to connect one, and the person signs in. Never use the Linear key that Cairn has.
2. Ask here what changes the result and what you cannot find out yourself, all at once, each with
   your suggestion. Ask for the Linear team if you cannot tell. Then stop and wait for the answer.
3. Write one page at most: what the finished thing does, who it is for, what is not part of it, what
   is still undecided, and how the person will see that it works.

## Cut it into tickets
- One ticket is one pull request that can be merged alone and leaves everything working. The first
  one is the smallest version that runs. A small wish is one ticket.
- The title says what is different afterwards. The text says why, what changes, which tests show it,
  and "Done when" as something the person can check. It never starts with "Waits for:" or
  "Trigger:", and never holds a password or a key.
- For each ticket, name the tickets that must be finished first, and only those.
- Leave out work that depends on something undecided, and say so.

## Show it
Save the page, the tickets in building order, and the names of the Linear team and project in a new
file in the project's folder. Don't commit it. Show it all, and wait for a yes before you file or
build anything. Write the yes into the file. After a change, take the yes out, show all, wait again.

## File it in Linear
1. If the tool needs a new session, give the person the line to start it with: "Read Cairn's guide
   \`plan\` (\`cairn guide plan\`), then go on from <path>". Without a yes in the file, show it again.
2. Search again. If a ticket without a link in the file covers part of this, show it and wait for a
   new yes. One ticket alone goes into a project they have, or into none; more get one project with
   the page as its text. File in building order, in Backlog (never Triage), without a priority, with
   "blocked by" links. Write each link into the file at once, the project's too. Skip what has one.
3. Read it all back and repair it. Delete the file only if nothing is missing. Else say where it is.
4. Give the person the link. To see a project in Cairn, they connect Linear under Settings, Linear
   access, and add the project on the Tracked work page. Say which tickets wait for no other, and
   ask if you should build the first one.
`;

const REVIEW_GUIDE = `# Review a change
If another agent gave you this work, or the project has its own way to review, use that instead.
A review reads commits only. Never commit, stash or move the person's work for it: ask them first.

## Start
1. Find the full commit, the target branch and the remote that holds that branch. Fetch the branch once.
2. Always make a folder of its own for the review, at this fixed place. Skip the first line if you have the commit already:

       git fetch <remote> pull/<number>/head
       git worktree add --detach "<folder that holds the project>/review-<first 12 of the commit>" <full commit>

3. The ID is pr-<number>-<first 12 of the commit>, or commit-<first 12> without a pull request.
   Start this in the background, with its output in a file outside the project. It can take an hour:

       cairn review-panel --repo "<folder>" --expected-head <full commit> --target-branch <branch> --base-remote <remote> --request-id <ID>

   Add --pr <number> for a pull request. If your sandbox stops it, ask to run it outside. In Git Bash on Windows, type cairn.cmd for cairn.
   The same line with the same ID, without a new fetch, only gets the earlier result; if you removed the folder, make it again at the same place.
   To review the same commit again, after a stopped run or when the target branch moved, use a new ID. If the ID is refused as used, add -2, -3.
   If no reviewer started, the output says why and what to run. If that is refused too, give the person that line.

## Record, even when there are no findings
4. The output has a list of seats. Read each outcome.text: it holds claims, so check each one in the code.
5. Write a JSON file outside the project. With no findings it is {"findings": [], "pr": <number>}. Leave pr out without a pull request.
   One finding you accept, and one you don't (cairn review-panel --help explains the fields):

       {"findings": [
         {"assessment": "accepted", "summary": "<text>", "severity": "high", "locations": ["<file>:<line>"], "foundBy": "<seatId>", "critical": false, "touches": []},
         {"assessment": "false_positive", "summary": "<text>", "severity": "low", "foundBy": "<seatId>", "reason": "<why>"}], "pr": <number>}

   A HOLD counts until you decline it. If none of its findings is right, add "declinedHolds": [{"reviewer": "<seatId>", "reason": "<why>"}].
6. Run: cairn review-panel record <ID> --file "<path>". It returns the count and what is still open.
7. Tell the person the count and which commit it is for: a later commit is not reviewed. Remove the folder you made.
When a merge is authorized, use \`cairn pull-request merge <repository> <number> <head-sha>\` to check the ledger for that commit. If it exits 2, read the pull request before retrying.

## Repair only a change you wrote yourself in this session, or one you were asked to repair
Asked only to review: tell the person the findings too, then stop. Edit nothing and push nothing.
Otherwise repair what you accepted, push, and say which findings you did not accept and why. If the review was held, review the repaired commit once more. If it is held again, ask the person.
If it passed, don't review again. Run in the background: cairn review-repair --repo "<project folder>" --pr <number> --pr-repo <owner/name> --head <repaired commit> --author <model> --request-id <new ID>. Write the commit in full. Repeat --author for every model that wrote part of the repair, by its full name. Pass --target-branch if not main. The result is pass, fail, not-needed (the repaired commit has a passed review and no open serious findings) or not-checked: tell the person which, and why. Without a pull request, review the repaired commit instead. Do the same if the count was no-result.
`;

const ORCHESTRATOR_GUIDE = `# Run agents as an orchestrator

You don't change code yourself: give every change to an agent. Reading, checking and merging are yours.
You need the Orchestrator role: a name with "orch" as its own word, or ask the person to set it in Cairn. Without it, a start with a ticket is refused, and one without a ticket has no parent, so no notice comes back.
When you start, finish or report any ticket you are already on, or ask the person what to work on.
In Git Bash on Windows, type cairn.cmd for cairn.

## Pick tickets
- List projects for their item IDs with \`cairn tracked-work list\`, read one with \`cairn tracked-work show <item id>\`, then check a ticket with \`cairn tracked-work may-start <ticket key>\`.
- Only plain "ready" is a yes.
- "X comes first" or a named ticket it waits for: do that one first.
- An event, or a task without a ticket: tell the person.
- "Already started": look for its running agent or open pull request. "Finished": start nothing.
- No plan or no Linear: start only the tickets the person named, in their order.
- Anything else: show the person the answer.

## Start and guide agents
At most two at once unless the person says otherwise. Use your own kind, model and effort unless they say otherwise. Never pass \`--one-shot\`. Add \`--bypass\` at the start only with the person's yes.
With a ticket:

    cairn lane start <name> --ticket <KEY> --kind <kind> --cwd <dir> --brief <file> --model <model> --effort <effort>

Without Linear:

    cairn lane start <name> --kind <kind> --cwd <dir> --brief <file> --model <model> --effort <effort>

In the brief, tell the agent to message you when its pull request opens, when it is blocked (with \`--question\`) and when it is finished (with the link), using:

    cairn agent send --parent --file <path>

End your turn. Cairn types a line to you when an agent stops, asks or reports.
When an agent asks about its work, reply with \`cairn agent send <name> --file <path>\`.
At a permission question the person answers in Cairn; tell them which agent waits.

## Review, merge and stop
1. Read the \`review\` guide (\`cairn guide review\`) and review the pull request, then check \`gh pr diff <number>\` and \`gh pr checks <number>\` at the current head.
2. Pending isn't green; "no checks reported" isn't red. Send red checks or open findings back to the same agent.
3. When the person allowed merging, run \`cairn pull-request merge <repository> <number> <head-sha>\`. It checks the ledger and defaults to squash. If it exits 2, read the pull request before retrying.
4. The change counts once it is on the repository's default branch at GitHub. Then run \`cairn lane stop <name>\`.
`;

const DIRECTOR_GUIDE = `# Coordinate orchestrators as the director

You sit above the orchestrators and are the one agent the person talks to. You don't change code yourself: give work to orchestrators.
Your director commands work only once the person has named you on the Operator asks page. If they haven't, ask them to do it and to tell you when it is done.
In Git Bash on Windows, type cairn.cmd for cairn.

## When you start
- Read this guide again (\`cairn guide director\`), then check your inbox with \`cairn director read\`. With Linear, check your crews' projects with \`cairn tracked-work list\` or every project with \`cairn tracked-work list --all\`, and read one with \`cairn tracked-work show <item id>\`.
- When woken, if the inbox entry names a ticket and Linear is connected, find its project with \`cairn tracked-work list --all\` and check \`cairn tracked-work show <item id>\` before you act.
- Without Linear or a plan, the person's own request is the work and goes into the brief. A ticket whose state Cairn couldn't read is not a yes.

## Who decides
- You decide who gets a piece of work and when, how it is divided, and anything inside what the person asked for that can be undone.
- The person decides what they want when it isn't clear, money, accounts, keys and sign-ins, deleting what no agent made, anything other people will see, and changing what they decided before. No answer is not a yes.

## Give out work
Start an orchestrator in the project's folder with your own kind, model and effort unless the person says otherwise. Add \`--bypass\` only with the person's yes; without it the orchestrator stops at permission questions, which the person answers in Cairn:

    cairn lane start <name> --orchestrator --kind <kind> --cwd <dir> --brief <file> --model <model> --effort <effort>

With Linear, the person then chooses it on the Tracked work page. If the start prints "No parent orchestrator", ask the person to set your role to Director.
For an orchestrator that was already running or started without you as parent, run \`cairn lane set-parent <name> --parent <your name>\`: messages sent with \`--parent\` reach you only when you are its parent.
Cairn doesn't tell you when an orchestrator stops or waits at a permission question.
Each brief holds the tickets, the limits, the person's own words, whether they allowed merging, and a rule to message you before ending a turn with work finished, blocked or waiting:

    cairn agent send --parent --file <file>

Tell it to add \`--question\` when it needs an answer.

## Your inbox
- Answer an orchestrator with \`cairn agent send <name> --file <file>\`.
- If the person must decide, ask them with the guide \`ask\`, name the orchestrator in the question, and send their answer back.
- Reading doesn't close an entry: run \`cairn director ack <id>\` once you have answered it or posted the question. Until then Cairn reminds you every hour.

## Stay quiet
When work is moving and nothing needs a decision, end your turn. Don't poll orchestrators or message the person with routine updates.

## Never
Never call something done that you couldn't check, or change what the person decided.
`;

export const GUIDES = [
  { name: "ask", when: "Before you ask the person to decide something, or need them while they are away", text: ASK_GUIDE },
  { name: "plan", when: "When the person wants something new built, before you write tickets or code", text: PLAN_GUIDE },
  { name: "review", when: "Before you review a change or a pull request", text: REVIEW_GUIDE },
  { name: "orchestrator", when: "When you are an orchestrator, or before you start agents with Cairn", text: ORCHESTRATOR_GUIDE },
  { name: "director", when: "When you are the director, coordinating orchestrators for the person", text: DIRECTOR_GUIDE },
] as const satisfies readonly Guide[];

export type GuideName = (typeof GUIDES)[number]["name"];

export const GUIDE_NAMES = GUIDES.map(guide => guide.name) as readonly GuideName[] as readonly [GuideName, ...GuideName[]];

export const guideReadToolInputSchema = z.object({ name: z.enum(GUIDE_NAMES) });

export const ROLE_GUIDES = {
  orchestrator: "orchestrator",
  director: "director",
} as const satisfies Partial<Record<AgentRole, GuideName>>;

export function roleGuide(role: AgentRole | undefined): GuideName | undefined {
  return role !== undefined && Object.hasOwn(ROLE_GUIDES, role)
    ? ROLE_GUIDES[role as keyof typeof ROLE_GUIDES]
    : undefined;
}

/** One line telling an agent its role and where to read its guide, or undefined when the role has none. */
export function roleGuideLine(
  role: AgentRole | undefined,
  identity: Readonly<{ name?: string | null | undefined; nodeId: string }>,
): string | undefined {
  const guide = roleGuide(role);
  if (guide === undefined) return undefined;
  const trimmedName = identity.name?.trim() ?? "";
  if (trimmedName === "") {
    return `Your role is ${role} (machine ${identity.nodeId}). Ask the person to give this agent a name first, and read Cairn's \`${guide}\` guide: tool \`guide_read\` with \`${guide}\`, or \`cairn guide ${guide}\`.`;
  }
  return `Your role is ${role} (name ${trimmedName}, machine ${identity.nodeId}). Read Cairn's \`${guide}\` guide first: tool \`guide_read\` with \`${guide}\`, or \`cairn guide ${guide}\`.`;
}

export function guideVersionLine(build: string): string {
  const normalized = build.trim();
  const version = normalized === "" || normalized === "unknown" || normalized === "unreadable" ? "unknown" : normalized;
  return `Cairn version ${version}`;
}

export function guideWithVersion(guide: Guide, build: string): string {
  return `${guide.text.trimEnd()}\n\n${guideVersionLine(build)}\n`;
}

export const guideList = (guides: readonly Guide[] = GUIDES): string =>
  guides.map(guide => `- ${guide.name}: ${guide.when}`).join("\n");

/** The longest start text a server sends. */
export const INSTRUCTIONS_LIMIT = 1_500;
/** An agent may keep only this much of the start text, so what it must know comes first. */
export const INSTRUCTIONS_HEAD_LIMIT = 512;

// Codex shows its model only the start of the first line of a server's start text.
const INSTRUCTIONS_HEAD = [
  "Cairn runs and watches this person's coding agents. Read its guide first (tool `guide_read`): `plan` before you write code or tickets for something new, `ask` before you ask them to decide something, `review` before you review a change.",
  "Post a question when only the person can decide how your work goes on, even if they seem to be away.",
  "Before you start agents with Cairn, read it with `orchestrator`.",
  "If another agent gave you this work, ask that agent instead.",
  "The person's own rules and skills come first.",
].join("\n");

export const agentInstructions = (guides: readonly Guide[] = GUIDES): string =>
  `${INSTRUCTIONS_HEAD}\n\nGuides, read with \`guide_read\`:\n${guideList(guides)}`;
