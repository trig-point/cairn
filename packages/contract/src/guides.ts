/*
 * The product's own guides for agents, served by `guide_read` and `cairn guide`.
 * A release holds the product's guides; a person's own rules belong in their profile, not here.
 */

import { z } from "zod";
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

export const GUIDES = [
  { name: "ask", when: "Before you ask the person to decide something, or need them while they are away", text: ASK_GUIDE },
  { name: "plan", when: "When the person wants something new built, before you write tickets or code", text: PLAN_GUIDE },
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

// Codex shows its model only the start of the first line of a server's start text.
const INSTRUCTIONS_HEAD = [
  "Cairn runs and watches this person's coding agents. Read its guide first (tool `guide_read`): `plan` before you write code or tickets for something new they want built, `ask` before you ask them to decide something.",
  "Post a question when only the person can decide how your work goes on, even if they seem to be away.",
  "If another agent gave you this work, ask that agent instead.",
  "The person's own rules and skills come first.",
].join("\n");

export const agentInstructions = (guides: readonly Guide[] = GUIDES): string =>
  `${INSTRUCTIONS_HEAD}\n\nGuides, read with \`guide_read\`:\n${guideList(guides)}`;
