# Tasks

Estimates include hand-written tests. Each checkbox maps to one implementation PR. Sections 2 and 3 can run at the same time; section 4 needs both.

## 1. What a message's text becomes

- [x] 1.1 Show definitions only on terms, and make web addresses in code text links
  Landed in #157.
- [ ] 1.2 Decide in one ordered list what each piece of agent text becomes
  The passes for paths, web addresses, inline links and definitions become entries in one list with one walker and one skip for links and code blocks. Nothing changes for readers. Tests: one table with a row for each kind of text; text two entries match goes to the first; the existing chat link and glossary cases stay green.
- [ ] 1.3 Send each agent's verified repository to the page
  The connector adds the `owner/repo` it saved at the start to the agent's state, and leaves it out when it verified none. Contract, connector and sidecar only. Tests: a verified agent's state carries it, an unverified one's does not; an older peer on either side keeps working.
- [ ] 1.4 Link ticket keys, pull request numbers and commit hashes
  Three entries in the list from 1.2, using the repository from 1.3 and the Linear workspaces the host already has configured. Tests: each kind links to the right address in running text and in code text; a named repository wins; an unknown repository or workspace leaves plain text; a number or word that only looks like a hash is not linked.

## 2. The package

- [ ] 2.1 Let a workspace package hold React components, and prove it with one
  A new package with one small component moved from chat. Every rule that names `apps/web` (TypeScript, ESLint, the dependency and boundary checks, Storybook, style scanning, coverage, knip, the config guard and test selection) either covers the package or is listed with the reason it need not. Tests: a style class used only in the package shows in the built page; an import from `apps/web` fails the dependency check; the moved component's story and test run in CI.
- [ ] 2.2 Move message rendering into the package
  The Markdown renderer, the list, the links and the definition popover. The page passes in the definition source and the agent's repository. Chat View and the Operator Asks and Answers pages import it from the package. No change for readers. Tests: the existing chat, glossary, asks and answers cases stay green from their new place.
- [ ] 2.3 Move the chat panel into the package
  The panel, footer and full output view. The transcript store and its polling stay in the app and are passed in; so are the refresh interval and the send receipt. No change for readers. Tests: the existing panel cases and stories stay green; the fleet rail's last output still reads the app's store.

## 3. Looking up one item

- [ ] 3.1 Look up one ticket on the host
  One request and reply for one item, live operator only, with the limits, the kept answers, the shared reads and the named refusals the spec states. Fields: key, title, status, project, updated time. Tests: a ticket in a connected workspace answers with its age; a team in no connected workspace is refused with no call; two identical requests make one read; a spent quota share is a named refusal; a lane asking is refused.
- [ ] 3.2 Look up one pull request
  Title, state, checks and review decision, for repositories Cairn knows. Reuses the checks reader that has no caller today. Tests: an open, a merged and a closed pull request; a repository Cairn does not know is refused with no call; a repository whose owner has no saved key says so.
- [ ] 3.3 Look up one commit
  Message headline, author and date, for the same repositories. Tests: a full and a short hash find the commit; an ambiguous or missing hash is a named refusal.

## 4. Live hovers

- [ ] 4.1 SPIKE (no PR): Design round for the hovers, for the operator to pick
  Two mockups of the ticket, pull request, commit and agent hovers, with loading, stale, refused and offline states, light and dark. Done when the operator has picked.
- [ ] 4.2 Show a ticket's live facts on its link
  Built in the package on the picked design, reusing the definition popover's timing, focus and escape behaviour. Tests: showing a message sends no lookup and a hover sends one; the hover shows the facts and their age; a refused or slow lookup says so and the link still opens; a tap follows the link.
- [ ] 4.3 Show a pull request's and a commit's live facts on their links
  Two more bodies on the hover from 4.2. Tests: checks and reviews show for an open pull request; a commit shows its message, author and date; the offline state leaves both links working.
- [ ] 4.4 Link an agent's name to its page, with what it is doing on hover
  One more entry in the list and one more hover body, from data the page already holds. Tests: one live match links and shows its machine and state; two matches or none stay plain text; an agent that has left stays plain text.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6476", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-6482", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6483", "noPr": null, "dependsOn": ["1.2", "1.3"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["1.4", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["1.3", "3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["2.2", "3.1", "4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": ["3.3", "4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" }
  ]
}
```
