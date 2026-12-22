## Context

Facts below were read from the code at 386624378 on Dec 21; the team key and shared code facts at 9bdca081d.

- `AgentMarkdown.tsx` runs separate passes for local paths, web addresses in code, inline links and glossary terms. The Asks and Answers pages use the same renderer.
- The host cannot look up one item. Tracked Work answers with whole pages, slices or summaries. It holds tickets of tracked projects only, without an assignee, and refreshes them every hour by default, so they are older after a failed read. It reads a pull request only when a completed ticket links to it. `readPrStatuses` can read draft, head and checks, but not a title or reviews, and nothing calls it. Reviews and a commit's message, author and date are not read.
- Nothing reads a Linear team's key, such as `CAI`. A connection has a name and sometimes a workspace, and Tracked Work reads team IDs only. The check Settings makes on a new key already reads the workspace's address name (`urlKey`) from Linear.
- The connector saves a verified `owner/repo` for each agent it starts with GitHub set up. No frame carries it. The page does get each agent's folder.
- The renderer imports Markdown helpers the corpus reader also uses, the app's shared popover, which the agent page and the corpus tabs use too, and the definition source's types from the app's transport code. The panel also uses settings, the send code, the transcript transport, fleet text and a number formatter from the app.
- The host's GitHub reader exists only when the Tracked Work store is open. It may spend a tenth of a key's hourly points, and pull request status reads a fifth of that. Linear's quota can keep back one follow-up read when it admits a request.
- No workspace package holds React. Storybook's story paths, the ESLint rules for TSX, the web boundary rules and the changed-line coverage exception all name `apps/web`.

## Decisions

1. **A package, not a service.** This code only renders in the browser. A service would add a process to deploy and a new way to fail, and nothing outside the browser would use it.
2. **The package holds what turns a message into what the operator sees:** the Markdown renderer, the ordered list, the links, the definition popover and the live hovers. The transcript store and its polling stay in the app, because the fleet rail uses them too. The chat panel's view moves last, after the hovers, so no other task changes the panel while it moves.
3. **The package takes its data from the page.** The page passes in a source for definitions, a source for live facts, the agent's repository, the team keys, the live agents and the element popovers open in. The package opens no connection and reads no settings. The Asks and Answers pages pass the team keys only, so ticket keys link there, a bare number stays plain, and there are no hovers, as there are no definitions today. The Markdown helpers move into the package and the corpus reader imports them from it. The app's shared popover stays where it is; the package gets a small one of its own.
4. **The ordered list comes first.** Moving four passes and then merging them would change the same lines twice.
5. **A repository is stated or absent.** The connector sends the one it verified at the start. Guessing from a folder name is not allowed, because a wrong link is worse than plain text. A message can talk about another repository, so `owner/repo#157` always wins. A commit hash is 7 to 40 hex characters, and one shorter than 40 has to hold both a digit and a letter, so words such as `defaced` and plain numbers stay plain. Some other text fits that rule, such as the first part of a session ID. It gets a link that GitHub answers with a missing page, because telling them apart would take a call for every message.
6. **A ticket key belongs to the workspace whose team has it.** The host reads each connection's team keys and the workspace's `urlKey`, and sends the page a list of key and workspace. A key two workspaces share stays plain text and is refused, because either choice could be wrong. A failed read keeps the last list. Until every connection has been read once, no ticket key links, because an unread one could share the key.
7. **A lookup is one request for one item, and only the operator pointing at the link, or resting on it with the keyboard, sends it.** Showing a message never sends one, and neither does a link scrolling under a still mouse or tabbing past it. An agent writes the text, so without this an agent could make the host spend the operator's quota or read an item of its choosing just by naming it.
8. **What the host will look up is limited by what the operator connected.** A ticket: a team in exactly one connected workspace, read with that connection's key. A pull request or commit: a repository a live agent was started in, or one Tracked Work already stores as a project's Keel source or as a pull request link of a completed ticket, read with the key saved for that repository's owner and no other. The host decides this at each request, before it uses a kept answer, so access ends when a connection is removed or the agent leaves. Nothing new is stored. Anything else answers "not available" without a call.
9. **An agent can choose what a hover shows, and that is accepted.** It can name any ticket in a connected workspace, private teams included. The facts go only to the operator, who could open the same link. The agent gets no reply and cannot see that a lookup happened.
10. **Answers are short and dated.** The host returns a fixed set of fields, never a description, a comment or more than the first line of a commit's message, because those can be long and private. It keeps an answer for a short time and shares one read between identical requests. Lookups come out of the shares Tracked Work already has. On Linear, a lookup is refused when it would leave less than the one follow-up read the quota can already keep back. On GitHub, lookups count in the fifth that status reads may use, so the rest stays for Tracked Work. The hover shows how old its facts are.
11. **The link always works.** A hover that is slow, refused or offline still leaves a link that opens. A tap on a phone follows the link; the facts are a pointer and keyboard extra.

## Risks

- Styles: Tailwind finds class names by scanning source files, so classes that move out of `apps/web` may not be generated, and the build and type check would stay green while the page loses its styling. The first package task proves a moved component is styled in a browser before anything else moves.
- Rules that name `apps/web` stop covering moved code without an error. The first package task lists each one and shows it catching a bad case in the package.
- Quota: hovers read with the same keys as Tracked Work. Decision 10 says what is held back for it.

## Open questions

- What each hover looks like. The operator picks from mockups in task 4.1.
- How long the host keeps an answer. Task 3.1 sets it as one named value from the providers' limits.
