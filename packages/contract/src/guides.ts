/*
 * The product's own guides for agents, served by `guide_read` and `cairn guide`.
 * A release holds the product's guides; a person's own rules belong in their profile, not here.
 */

import { z } from "zod";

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

const REVIEW_GUIDE = `# Review a change

If another agent gave you this work, or the project has its own way to review, use that instead.
A review reads commits only. Never commit, stash or move the person's work for it: ask them first.

## Start
1. Find the full commit, the target branch and the remote that holds that branch. Fetch the branch once.
2. If the commit is checked out here with nothing uncommitted, <folder> is this one. If not, make one:

       git fetch <remote> pull/<number>/head
       git worktree add --detach <folder outside the project> <full commit>

3. The ID is pr-<number>-<first 12 of the commit>, or commit-<first 12> without a pull request.
   Start this in the background, with its output in a file. It can take an hour:

       cairn review-panel --repo <folder> --expected-head <full commit> --target-branch <branch> --base-remote <remote> --request-id <ID>

   If your sandbox stops it, ask to run it outside. To get a lost result, run the same line from the same
   folder, without a new fetch. After a run that was stopped, add -2 to the ID. In Git Bash on Windows, type cairn.cmd for cairn.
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
7. Tell the person the count and which commit it is for: a later commit is not reviewed. Remove a folder you made.

## Repair
Someone else's pull request: stop here, unless you were asked to repair it.
Your own change, or you were asked: repair what you accepted, push, and say which findings you did not accept and
why. If the review was held, review the repaired commit once more. If it is held again, ask the person.
`;

export const GUIDES = [
  { name: "ask", when: "Before you ask the person to decide something, or need them while they are away", text: ASK_GUIDE },
  { name: "review", when: "Before you review a change or a pull request", text: REVIEW_GUIDE },
] as const satisfies readonly Guide[];

export type GuideName = (typeof GUIDES)[number]["name"];

export const GUIDE_NAMES = GUIDES.map(guide => guide.name) as readonly GuideName[] as readonly [GuideName, ...GuideName[]];

export const guideReadToolInputSchema = z.object({ name: z.enum(GUIDE_NAMES) });

export const guideList = (guides: readonly Guide[] = GUIDES): string =>
  guides.map(guide => `- ${guide.name}: ${guide.when}`).join("\n");

/** The longest start text a server sends. */
export const INSTRUCTIONS_LIMIT = 1_500;
/** An agent may keep only this much of the start text, so what it must know comes first. */
export const INSTRUCTIONS_HEAD_LIMIT = 512;

const INSTRUCTIONS_HEAD = [
  "Cairn is the tool this person uses to run and watch their coding agents. It can put a question from you in front of them.",
  "Post a question when only the person can decide how your work goes on, even if they seem to be away.",
  "Read `guide_read` with `ask` first.",
  "If another agent gave you this work, ask that agent instead.",
  "Asked to review a change, read `guide_read` with `review` first.",
  "The person's own rules and skills come first.",
].join("\n");

export const agentInstructions = (guides: readonly Guide[] = GUIDES): string =>
  `${INSTRUCTIONS_HEAD}\n\nGuides, read with \`guide_read\`:\n${guideList(guides)}`;
