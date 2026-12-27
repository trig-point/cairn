# Tasks

Each checkbox maps to one implementation PR. After 1.4, sections 2 and 3 can run at the same time: section 2 changes the web app and the package, and section 3 changes the contract and the host. Section 4 needs both. A task that adds a read from Linear or GitHub, or a message between programs, updates `apps/web/src/features/architecture/cairn-architecture.json` in its PR.

## 1. What a message's text becomes

- [x] 1.1 Show definitions only on terms, and make web addresses in code text links
  Landed in #157.
- [x] 1.2 Decide in one ordered list what each piece of agent text becomes
  Landed in #161.
  The passes for paths, web addresses, inline links and definitions become entries in one list with one walker and one skip for links and code blocks. Two steps match no text and stay outside the list: turning links to local files into text, and marking inline links for touch. Nothing changes for readers. Tests: one table with a row for each kind of text; text two entries match goes to the first; the existing chat link and glossary cases stay green.
- [x] 1.3 Send each agent's verified repository to the page
  Landed in #177, merged as `487cee5e0`.
  The connector adds the `owner/repo` it saved at the start to the agent's state, and leaves it out when it verified none or cannot match the agent to its start, as with Muse today. Contract, connector and sidecar only; 1.4 reads it on the page. Tests: a verified agent's state carries it, an unverified one's does not; an older peer on either side keeps working.
- [x] 1.3b Send each connected Linear workspace's team keys to the page
  Landed in #193, merged as `7c91b46b2`.
  The host reads the workspace's `urlKey` and every team key of each connection, at start, when a connection changes, and with Tracked Work's refresh. A live operator's page gets one list of key and workspace, without connection names. Tests: two connections give one list; more teams than one page of the answer all arrive; a key two workspaces share is marked shared; a connection with no workspace in the config uses the `urlKey` Linear gives; a failed read keeps the last list; while one connection has never been read, the list says it is incomplete; removing a connection drops its keys from the list.
- [x] 1.3c Send only the repository the current launch verified
  Landed in #195, merged as `b71eaecdc`.
  The review of 1.3 found that a saved record keeps its repository when a later launch replaces its launch fields, so an agent registered again in another folder sends the old one. The repository is sent only for the launch that verified it; the resume check still reads the saved one. Lands before 1.4 and 3.2 use the field. Tests: a conversation registered again in another terminal sends none until that launch verifies one; a resume that verifies sends the new one; the resume check still reads the saved one; a later process in the same terminal on the host sends none.
- [x] 1.4 Link ticket keys, pull request numbers and commit hashes
  Landed in #212, merged as `37a32af95`.
  Three entries in the list from 1.2, using the repository from 1.3 and the team keys from 1.3b. The page keeps both in its own state and passes them to the renderer: both on Chat View, the team keys only on the Asks and Answers pages. Tests: each kind links to the right address in running text and in code text; a named repository wins; an unknown repository or team, a shared team key and an incomplete list stay plain text; `defaced` and `1234567` stay plain, `f373c26` and a full 40-character hash are links.

## 2. The package

- [x] 2.1 Let a workspace package hold React components, and prove it with one
  Landed in #220, merged as `f7f6a6637`.
  A new package with the code block copy button (`CodeBlockCopy.tsx`) moved from chat. Every rule that names `apps/web` (TypeScript, ESLint, the dependency and boundary checks, the raw colour check, the touch target sweep, Storybook, style scanning, coverage, knip, the config guard and test selection) either covers the package or is listed with the reason it need not. Tests: a style class used only in the package shows in the built page; an import from `apps/web` fails the dependency check; the button has its own story and Node test in the package, because the existing ones render the whole message; its browser case runs with the web tests. While the story job is off, the story and the touch target sweep are run locally and recorded in the pull request.
- [x] 2.2 Move message rendering into the package
  Landed in #222, merged as `e3379b7e2`.
  The Markdown renderer, the list, the links and the definition popover. With them move `markdownImages.ts` and `markdownSanitize.ts`, which the corpus reader then imports from the package, and the definition source's types, which the app's transport then implements. The app's `popover.tsx`, `portal-container.tsx` and `cn.ts` stay, because the agent page and the corpus tabs use them. The package gets a small popover of its own on the same library, which takes the element it opens in from the page. The page also passes in the definition source, the repository and the team keys. Chat View and the Operator Asks and Answers pages import the renderer from the package. No change for readers. Tests: the existing chat, glossary, asks, answers and corpus reader cases stay green, with browser cases still run against the built app; the agent page's and corpus tabs' popovers are unchanged; a definition opens in the element the page passes.
- [x] 2.3 Move the chat panel's view into the package (merged: #386, #395)
  The panel, footer and full output view, after the hovers. `AgentChat`, which connects them to live data, stays in the app with the transcript store, its polling and its transport. So do the part of `FullOutput.tsx` that reads through the transport, the item cap in `controller.ts`, the text size store and `formatCount`. `sender.ts` and the text size style move with the view. The view takes the thread, whether it is at its cap, the full output state and its actions, the refresh interval, the text size, the send receipt, and counts and status as ready-made text. No change for readers. Tests: the existing panel cases and stories stay green; the fleet dashboard's and overview's last output still read the app's store.

## 3. Looking up one item

- [x] 3.1 Look up one ticket on the host
  Landed in #211, merged as `6e1f8b303`.
  One request and reply for one item, a POST from the page's own origin by a live operator only, with the limits, the kept answers, the shared reads and the named refusals the spec states. The team list from 1.3b picks the connection. Fields: key, title, status, project, updated time. Tests: a ticket in a connected workspace answers with its age; a team in no connected workspace, or in two, is refused with no call; two identical requests make one read; a kept answer is used until its time is up and never after its connection is removed; a failed read is not kept; with only one follow-up read left in the quota, a lookup is refused and the follow-up still runs; a lane and an automation asking are both refused; the reply carries no description.
- [x] 3.1b Send one GitHub call at a time per key
  Landed in #214, merged as `191669bfd`.
  Every read waits in one queue today, so a lookup would wait for a whole Tracked Work sweep. Each key owner gets one send slot, taken before the budget check and freed once the cost is booked. Merge, status and Keel sends take it for each call, and one entry point sends a single call between two of a sweep's calls. Tests: a single call asked for during a sweep goes after the call in progress; with the points window unknown, two calls for one owner go one after the other and both costs count; an aborted waiting call sends nothing and the next one goes; a failed send frees the slot; two owners send at the same time.
- [x] 3.2 Look up one pull request
  Landed in #268, merged as `f94e08c4f`.
  Title, state, checks and review decision, for the repositories the spec allows. Extends the checks reader nothing calls today, which reads neither titles nor reviews, and counts lookups in the share status reads may use (Tracked work task 3.22 later gave them a tenth of their own). A host with no GitHub reader answers with a named reason. Before any code, the query runs once with a saved key against a private pull request, because the key the guide asks for may not read check runs; checks that cannot be read are shown as unknown. Tests: an open, a merged and a closed pull request; a repository that is not allowed is refused with no call, and one is refused again once its last agent leaves; a repository stored only as a Keel source, and one stored only as a completed ticket's pull request link, are allowed; a repository whose owner has no saved key says so and no other owner's key is tried; with the status share spent, a lookup is refused and a merge read still runs.
- [x] 3.3 Look up one commit
  Landed in #276, merged as `9cb3ea1d8`.
  The first line of its message, author and date, for the same repositories and from the same quota. Tests: a full and a short hash find the commit; an ambiguous or missing hash is a named refusal; anything that is not 7 to 40 hex characters, such as a branch name, is refused with no call; a long message returns its first line only.

## 4. Live hovers

- [x] 4.1 SPIKE (no PR): Design round for the hovers, for the operator to pick
  Picked on Dec 22: the detailed design on desktop, the compact one on a touch screen (design.md, decision 12).
  Two mockups of the ticket, pull request, commit and agent hovers, with loading, stale, refused and offline states, light and dark. Done when the operator has picked.
- [x] 4.2 Show a ticket's live facts on its link
  Landed in #227, merged as `3e3ee0bf9`.
  Built in the package on the picked design, with the page's side of the request from 3.1. It shares the definition popover's timing, escape and leave behaviour. Focus differs: a definition opens on Enter, while here Enter follows the link and resting on it with the keyboard opens the hover. Tests: showing a message sends no lookup and a hover sends one; a link that scrolls under a still mouse sends none; keyboard focus that stays sends one, tabbing past sends none, and Enter follows the link; the hover shows the facts and their age; a refused or slow lookup says so and the link still opens; on a touch screen a tap opens the compact box, sends one lookup and leaves the page where it is, and the box's bottom row opens the link; neither box changes size when the facts arrive.
- [x] 4.3 Show a pull request's and a commit's live facts on their links
  Landed in #283, merged as `0f7d62211`.
  Two more bodies on the hover from 4.2, with the page's side of the requests from 3.2 and 3.3, in Chat View and on the Asks and Answers pages. Tests: checks and reviews show for an open pull request, in both boxes; a commit shows the first line of its message, its author and date; the offline state leaves both links working.
- [x] 4.4 Link an agent's name to its page, with what it is doing on hover (merged: #338)
  One more entry in the list and one more hover body, from the live agents the page already holds and passes in, in Chat View and on the Asks and Answers pages. Tests: one live match links and shows its machine and state; two matches or none stay plain text; an agent that has left stays plain text.
- [x] 4.5 Show the definition and ticket hovers on the Asks and Answers pages
  Landed in #239, merged as `889c89e13`.
  Added on Dec 22, when the operator asked for the Chat View work on both pages. The pages take both sources from the providers the app already mounts; nothing new is asked of the host, and decision 3 in design.md is corrected with it. Tests: a term in an ask shows its definition on hover; a ticket link in an open ask, an answered ask and an answer shows the ticket's facts; opening an ask or an answer sends no lookup.
- [x] 4.5b Open a definition on hover only after the mouse moves on its term
  Landed in #247, merged as `ab3875acb`.
  Found in the review of #239: a term that scrolls or renders under a still mouse opens its box and sends a lookup. Terms and ticket links share one movement check. Tests: a term that scrolls or renders under a still mouse sends no lookup; moving the mouse on it opens the box once; a ticket link behaves as before.
- [x] 4.6 Keep the repository an ask or an answer was posted from
  Landed in #246, merged as `64a0d5930`. An ask escalated from the director inbox keeps none, because its text is the sender's and the pane is the director's.
  The host saves the repository that the posting agent's current launch verified (1.3c), or none, and sends it along, so a bare pull request number and a commit hash link there as in Chat View. Stated or absent, never guessed; one stored before this has none. Tests: an ask and an answer from an agent with a checked repository link both; without one both stay plain text; an ask stored before the change opens; an agent that moves later does not change the ask's links; an agent relaunched without a verified repository posts none, not the earlier one.

## 5. What the chat shows and sends

Older tickets of the project, checked against the code on Dec 22 and placed in this order: first what loses a prompt or the reader's place, then what reads wrong, then what is new.

- [x] 5.1 Deliver a prompt that was sent while its machine was offline (CAI-3553) (merged: #350)
  The prompt names the lane's run from before the reconnect, and the lookup refuses the new one. The host follows the old run to the new one when both have the same terminal and same session. Tests: a prompt sent during the gap arrives once after the reconnect; a session in a new terminal, another session in the same terminal and a session in two panes still refuse it, and so does a lane restarted after the reconnect.
- [x] 5.2 Keep the reader's place when an older page of messages loads (CAI-2215) (merged: #452)
  The cause is proven in a real browser: a poll answered before the request for older messages goes out makes the panel forget the place. The fix is in the panel. That a second page loaded by itself, as first reported, was not reproduced. Tests: the message being read stays where it was; one scroll to the top loads one page.
- [x] 5.3 Hide a typed /compact like the other slash command records (CAI-2216)
  No change was needed: Claude Code 2.1.357 records the command with the tag that the chat hides.
  Tests: the record gives no message; a message that only mentions the command stays.
- [x] 5.4 Show who started a lane as the sender of its brief (CAI-5979) (merged: #697)
  It uses the check of the pane from tasks 6.34 and 6.36 of the tracked-work-items change, both merged. The approach review of Dec 23, 2026 approved it; the requirements are on the ticket. It comes after 5.22, which rewrites the records of who sent a message.
  Tests: the brief shows the starting orchestrator; an unproven sender stays "Unverified".
- [x] 5.5 Draw block characters in code without gaps (CAI-3497) (merged: #344)
  A QR code in a code block cannot be scanned today. Tests: rows of half blocks touch each other in a browser; ordinary code keeps its line height.
- [x] 5.6 Cut the chat footer's status details to one short clause (CAI-2504)
  After the footer has moved into the package. Tests: each status in its short form.
- [ ] 5.7 Send a code block's command to the pane's terminal with a button (CAI-6016)
  Not now: an agent can post its command as an ask, and the operator runs it there with one click. The approach review's requirements are on the ticket.
- [ ] 5.8 Run a code block's command on a named fleet machine after the operator confirms it (CAI-6017)
  Not now: an ask with a command covers most of it. Still open: output going back to the agent with one click, and the button in the chat itself.
- [x] 5.9 Show tool calls and step results of an agy lane (CAI-5687) (merged: #368)
  Tests: a recorded transcript gives the same kinds of rows as a Claude lane.
- [x] 5.10 Keep an image that was sent with a prompt viewable in the chat (CAI-3253) (merged: #499)
  The page part: a small picture in its message that opens in full size, and "Image not available" when it is gone. It follows 5.16, which keeps the images, and 5.2, which changes the same file. Tests: the picture is there after a reload and after switching agents; loading one does not shift the scroll position.
- [x] 5.11 Settle the echo model comparison that failed on a resent prompt (CAI-3443) (closed without a change: it does not fail any more)
  Replay the recorded seeds first; if the store is wrong, the case joins the property.
- [ ] 5.12 Open a Markdown file from an agent's machine in the reader (CAI-2444)
  Part of it was built and taken out again on Oct 26 (docs/archive/markdown-file-read.md).
- [x] 5.13 Keep the keyboard focus on an agent's name when that agent is cleared (CAI-6674) (merged: #510)
  Its box closes then, and the focus drops to the top of the page. Start it with the next change to the link or its box. Tests: the focus is on the name after its address changed.
- [ ] 5.14 Let the reader go on when an older page holds only hidden tool calls (CAI-6722)
  The log stays at the top then, so nothing asks for the next page. Tests: a second request at the top loads the next page.
- [x] 5.15 A message is not typed behind text in a Claude agent's input line, and one button clears that text (CAI-6724) (merged: #1080)
  The line stays unless the operator presses Clear line. When the screen is unclear, the message is typed as before. Tests: text in the input line is not typed behind; the button clears that text; an empty input sends as before.
- [x] 5.16 Keep each image the operator sends on the host, and serve it to his browser only (CAI-6733) (merged: #470)
  The agents' own histories hold only the image's path. The host keeps a copy, capped at 2 GB, dropping the oldest message's images first; a full store never blocks a message. A setting leaves a machine out. Tests: saved before typing; refused to every other reader; uninstall removes the folder.
- [ ] 5.17 Keep the reader's place when a message grows while the chat is hidden, a tool row opens, or Tool calls is switched (CAI-6736)
  Three small cases that 5.2 leaves; the next scroll already corrects them. Tests: one step for each case in the browser case of 5.2.
- [x] 5.18 Remove the setting that leaves a machine out of the kept images (CAI-6746)
  Nobody uses `sentImages.notKeptOn`: the operator keeps the images of every machine. About 40 lines, most of them removed. Tests: the cases for the setting go; "not kept" stays for a full or failing store.
- [x] 5.19 A message that was just sent shows its images until the record replaces it (CAI-6749) (merged: #543)
  5.10 shows an image once the host has recorded it. Until then the browser's own copy is shown, which the composer releases too early today. Tests: the image is there from the send to the record, and the copy is released after it.
- [x] 5.20 A hover card in the chat is only as tall as what it shows (CAI-6758) (merged: #507)
  Asked for by the operator on Dec 23. The card keeps its side of the link when the facts arrive. Tests: no empty height in any kind or state; the same side and gap while it loads and after.
- [x] 5.21 Read Cairn's sender line when blank lines stand before it (CAI-6811) (merged: #566)
  Claude Code puts two line breaks before a pasted prompt, so the message stayed "Unverified" and its sent copy never went away.
- [x] 5.22 Tie a sent message to the agent's record by the id Cairn puts in it, and delete the comparison of texts (CAI-6812)
  The sixth bug with one cause, so a rewrite and not another special case. The approach review of Dec 23, 2026 approved it and split it: 5.23 reads and names the ids, 5.24 proves that every agent program keeps them, this task lets the browser make the id of its own send and deletes the comparison.
- [x] 5.23 Read the id of every sent message from the agent's whole record, name it to the operator's page, and count records whose id cannot be read (CAI-6820) (merged: #578)
  Nothing on the page changes. Today only the strict first line of the shown text is read.
- [x] 5.24 OPS (no PR): capture how Codex, Antigravity and Claude Code record a message sent by Cairn, with and without pictures (CAI-6821)
  A program that loses the line sends 5.22 back to its approach review.
- [x] 5.25 On Windows, a lane brief left in Claude's input box is recognized also when Claude shows it as "[Pasted text]", and gets its one extra Enter (CAI-6849)
  Split from 5.4, whose sender line makes each brief longer. A capture of Dec 24, 2026 showed that the check never recognizes a brief of 4 or more lines. Tests: the placeholder with the right number of lines counts as held; another number, other text beside it or two placeholders do not.
- [x] 5.26 A link to a corpus document opens that document, or says why it can't, instead of showing the Docs list (CAI-6892) (merged: #711)
  A document that waits for approval is not in the Docs listing, so a link to it showed the list without a word. The page takes its text from the request that the page for waiting documents already uses. No change to who may read what. Tests: a waiting document, a live one that is not in the listing, a missing one, one that cannot be read.
- [x] 5.27 After a host restart, an open document keeps its text and its place, instead of "host-unreachable" or "Couldn't open" (CAI-6991) (merged: #840)
  Reproduced on Dec 24, 2026, after the operator reported a broken reader: while the host is back but its connector is not, the page shows one line in place of the document, live or waiting, and the text returns scrolled to the top. Only a real answer about the document replaces its text. Tests: the machine goes and comes back, a refused list, a failed list, a removed document, a changed text, a first opening with no machine.
- [x] 5.28 On a phone, an open document uses the full width, instead of half the screen beside the document list (CAI-6995) (merged: #842)
  Measured at 390 pixels while 5.27 was reproduced: the list beside the document takes 180 pixels on every screen and leaves the document 116. Uses the width rule the fleet pages already follow. Tests: the list is hidden at phone width and shown above it; the chosen list width is unchanged after a visit at phone width.
- [x] 5.29 Take photo: after OK in the phone's camera, the photo doesn't reach the agent (CAI-7262) (merged: #1095)
  A photo taken on the phone always lands in the message box.
- [x] 5.30 A message canceled with Escape in the terminal goes out later with the next message (CAI-7273) (merged: #1108)
  A message that Claude took back out of its queue is shown as canceled.
- [ ] 5.31 A sent message that the agent hasn't received yet can be canceled in the chat, and comes back into the message box (CAI-7274)
  Follows 5.30.
- [ ] 5.32 A waiting message can be canceled in the chat of a Gemini agent too (CAI-7396)
  Follows 5.31.
- [x] 5.33 A refused message always comes back into the message box, text and images, and never becomes the answer to a new question (CAI-7093) (merged: #1070)
  A message that was refused is held and given back.
- [x] 5.34 Cairn reads the text in a Claude agent's input line for certain, and can clear exactly that text on the operator's press (CAI-7160) (merged: #1067)
  What 5.15 reads the input line with.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6476", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-6482", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-6489", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.3b", "ticket": "CAI-6490", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.3c", "ticket": "CAI-6512", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6483", "noPr": null, "dependsOn": ["1.2", "1.3b", "1.3c"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6491", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-6492", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-6500", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-6493", "noPr": null, "dependsOn": ["1.3b"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1b", "ticket": "CAI-6521", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-6494", "noPr": null, "dependsOn": ["3.1", "3.1b", "1.3c"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-6495", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6496", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-6497", "noPr": null, "dependsOn": ["2.2", "3.1", "4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-6498", "noPr": null, "dependsOn": ["3.3", "4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-6499", "noPr": null, "dependsOn": ["4.3"], "complexity": "standard", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-6531", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.5b", "ticket": "CAI-6540", "noPr": null, "dependsOn": ["4.5"], "complexity": "standard", "gate": "none" },
    { "task": "4.6", "ticket": "CAI-6532", "noPr": null, "dependsOn": ["4.5"], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-3553", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-2215", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-2216", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-5979", "noPr": null, "dependsOn": ["5.22", "5.25"], "complexity": "judgment", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-3497", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-2504", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-6016", "noPr": null, "dependsOn": ["2.3"], "waitsFor": "The operator asks for the button, or still copies commands from the chat.", "complexity": "judgment", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-6017", "noPr": null, "dependsOn": ["5.7"], "waitsFor": "The operator misses the output going back to the agent with one click, or the button in the chat itself.", "complexity": "judgment", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-5687", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-3253", "noPr": null, "dependsOn": ["5.2", "5.16"], "complexity": "judgment", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-3443", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-2444", "noPr": null, "dependsOn": [], "waitsFor": "The operator says he wants to open Markdown files from the chat again.", "complexity": "judgment", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-6674", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.14", "ticket": "CAI-6722", "noPr": null, "dependsOn": ["5.2"], "waitsFor": "The operator meets a long chat that stops at hidden tool calls, or a check on a long chat shows it.", "complexity": "standard", "gate": "none" },
    { "task": "5.15", "ticket": "CAI-6724", "noPr": null, "dependsOn": ["5.34"], "complexity": "judgment", "gate": "none" },
    { "task": "5.16", "ticket": "CAI-6733", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.17", "ticket": "CAI-6736", "noPr": null, "dependsOn": ["5.2"], "waitsFor": "The saved place in ChatPanel.tsx changes for another reason, or the operator reports a jump.", "complexity": "standard", "gate": "none" },
    { "task": "5.18", "ticket": "CAI-6746", "noPr": null, "dependsOn": ["5.16"], "complexity": "standard", "gate": "none" },
    { "task": "5.19", "ticket": "CAI-6749", "noPr": null, "dependsOn": ["5.10"], "complexity": "standard", "gate": "none" },
    { "task": "5.20", "ticket": "CAI-6758", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.21", "ticket": "CAI-6811", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.22", "ticket": "CAI-6812", "noPr": null, "dependsOn": ["5.21", "5.23", "5.24"], "complexity": "judgment", "gate": "none" },
    { "task": "5.23", "ticket": "CAI-6820", "noPr": null, "dependsOn": ["5.21"], "complexity": "judgment", "gate": "none" },
    { "task": "5.24", "ticket": "CAI-6821", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.25", "ticket": "CAI-6849", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.26", "ticket": "CAI-6892", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.27", "ticket": "CAI-6991", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.28", "ticket": "CAI-6995", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.33", "ticket": "CAI-7093", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.34", "ticket": "CAI-7160", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.29", "ticket": "CAI-7262", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.30", "ticket": "CAI-7273", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.31", "ticket": "CAI-7274", "noPr": null, "dependsOn": ["5.30"], "complexity": "standard", "gate": "none" },
    { "task": "5.32", "ticket": "CAI-7396", "noPr": null, "dependsOn": ["5.31"], "complexity": "standard", "gate": "none" }
  ]
}
```
