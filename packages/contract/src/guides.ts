/*
 * The product's own guides for agents, served by `guide_read` and `cairn guide`.
 * A release holds the product's guides; a person's own rules belong in their profile, not here.
 */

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
2. Write the details to a real file: what you found and what each choice means.
3. Make a new UUID for this question and keep it.
4. Run:

       cairn ask post --crew <crew> --title "<the question>" --body-file <file> --option "<choice>" --option "<choice>" --id <uuid>

   <crew> is the name of your crew. If you have none, use the name of the project.
   The command prints a link, and says whether the answer will be typed into your session.

If the post is not confirmed, run it again with the same --id.
If your sandbox stops the command from connecting, ask to run it outside the sandbox.

## After posting
- If the answer will be typed in: finish what does not depend on it, then wait.
- If it will not be typed in: give the person the link, keep doing work that does not depend on
  the answer, and check once before you need it, or before you end your turn:

       cairn ask get <uuid>

  Never check in a loop.
- If it is still open, stop that part, say what is waiting, and do not choose for the person.
`;

export const GUIDES = [
  { name: "ask", when: "Before you ask the person to decide something, or need them while they are away", text: ASK_GUIDE },
] as const satisfies readonly Guide[];

export type GuideName = (typeof GUIDES)[number]["name"];

export const GUIDE_NAMES = GUIDES.map(guide => guide.name) as readonly GuideName[] as readonly [GuideName, ...GuideName[]];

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
  "The person's own rules and skills come first.",
].join("\n");

export const agentInstructions = (guides: readonly Guide[] = GUIDES): string =>
  `${INSTRUCTIONS_HEAD}\n\nGuides, read with \`guide_read\`:\n${guideList(guides)}`;
