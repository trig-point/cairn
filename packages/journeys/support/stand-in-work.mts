// The fixed words of the work the stand-in model lets Claude do. No imports, so any script can load them.

/** The checkout's folder inside the folder the agent starts in. */
export const CHECKOUT = "repository";
export const CHANGED_FILE = "one-computer.txt";
export const CHANGED_CONTENT = "Changed by the one-computer test.\n";
export const COMMIT_MESSAGE = "One-computer test change";
export const PULL_REQUEST_TITLE = "One-computer test pull request";
export const PULL_REQUEST_BODY = "Opened by the one-computer test. It can be closed.";
/** The run makes this branch and switches to it before the agent starts. */
export const branchName = (number: number): string => `one-computer-${number}`;

export type Step = Readonly<{ ask: string; prompt: (number: number) => string; command: string; mark: string; done: string; failed: string }>;

/** `mark` is the command's last output line, so its absence means that the command failed or never ran. */
function step(number: 1 | 2, work: string, command: string): Step {
  const ask = `One-computer test, step ${number}:`, mark = `one-computer-step-${number}-done`;
  return { ask, prompt: branch => `${ask} ${work.replace("BRANCH", branchName(branch))}`, command: `${command} && echo ${mark}`, mark, done: `Step ${number} done.`, failed: `Step ${number} failed.` };
}

/** Claude's shell keeps its folder between commands, so none of them may change it. */
export const COMMIT_STEP = step(1, "commit on branch BRANCH.",
  `printf '%s\\n' '${CHANGED_CONTENT.trimEnd()}' > ${CHECKOUT}/${CHANGED_FILE} && git -C ${CHECKOUT} add ${CHANGED_FILE} && git -C ${CHECKOUT} commit -m '${COMMIT_MESSAGE}' -- ${CHANGED_FILE}`);
export const PULL_REQUEST_STEP = step(2, "push branch BRANCH and open the pull request.",
  `git -C ${CHECKOUT} push -u origin HEAD && (cd ${CHECKOUT} && gh pr create --title '${PULL_REQUEST_TITLE}' --body '${PULL_REQUEST_BODY}')`);
