## Context

Facts below were read from the code at 386624378 on Dec 21.

- `AgentMarkdown.tsx` runs separate passes for local paths, web addresses in code, inline links and glossary terms. The Asks and Answers pages use the same renderer.
- The host cannot look up one item. Tracked Work answers with whole pages, slices or summaries. It holds tickets of tracked projects only, up to an hour old by default, without an assignee. It reads a pull request only when a completed ticket links to it. `readPrStatuses` can read draft, head and checks, but nothing calls it. Reviews and a commit's message, author and date are not read.
- The connector saves a verified `owner/repo` for each agent it starts with GitHub set up. No frame carries it. The page does get each agent's folder.
- No workspace package holds React. Storybook's story paths, the ESLint rules for TSX, the web boundary rules and the changed-line coverage exception all name `apps/web`.

## Decisions

1. **A package, not a service.** This code only renders in the browser. A service would add a process to deploy and a new way to fail, and nothing outside the browser would use it.
2. **The package holds what turns a message into what the operator sees:** the Markdown renderer, the ordered list, the links, the definition popover and the live hovers. The transcript store and its polling stay in the app, because the fleet rail uses them too. The chat panel moves last, in its own task, once the renderer has proved the setup.
3. **The package takes its data from the page.** The page passes it a source for definitions, a source for live facts, and the agent's repository. The package opens no connection and reads no settings.
4. **The ordered list comes first.** Moving four passes and then merging them would change the same lines twice.
5. **A repository is stated or absent.** The connector sends the one it verified at the start. Guessing from a folder name is not allowed, because a wrong link is worse than plain text. A message can talk about another repository, so `owner/repo#157` always wins.
6. **A lookup is one request for one item, and only the operator pointing at the link, or reaching it with the keyboard, sends it.** Showing a message never sends one. An agent writes the text, so without this an agent could make the host spend the operator's quota or read an item of its choosing just by naming it.
7. **What the host will look up is limited by what the operator connected.** A ticket: a key whose team belongs to a connected Linear workspace. A pull request or commit: a repository Cairn already knows, either because an agent was started in it or because a tracked project links to it. Anything else answers "not available" without a call.
8. **Answers are short and dated.** The host returns a fixed set of fields, never a description or a comment, because those can be long and private. It keeps an answer for a short time, shares one read between identical requests, and stays inside the quota shares Tracked Work already uses. The hover shows how old its facts are.
9. **The link always works.** A hover that is slow, refused or offline still leaves a link that opens. A tap on a phone follows the link; the facts are a pointer and keyboard extra.

## Risks

- Styles: Tailwind finds class names by scanning source files, so classes that move out of `apps/web` may not be generated, and the build and type check would stay green while the page loses its styling. The first package task proves a moved component is styled in a browser before anything else moves.
- Rules that name `apps/web` stop covering moved code without an error. The first package task lists each one and shows it catching a bad case in the package.
- Quota: hovers read with the same keys as Tracked Work. Its reads keep priority.

## Open questions

- What each hover looks like. The operator picks from mockups in task 4.1.
- How long the host keeps an answer. Task 3.1 sets it from the providers' limits.
