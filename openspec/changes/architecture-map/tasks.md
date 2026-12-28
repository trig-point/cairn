# Tasks

Estimates include hand-written tests. Each checkbox maps to one implementation PR. The prototype these tasks build from (model, check, page) is CAI-6315; its files are copied into each lane brief rather than read from another machine.

## 1. The model and its check

- [x] 1.1 Add the architecture model check with in-memory accepted and rejected cases
  Layout: the model's TypeScript type and a small hand-written validator in `apps/web/src/features/architecture/` (no zod, no Node built-ins, so the page can use it); a runner in `apps/web/test/support/` that reads the model and the pointed-at files from a checkout and calls the validator; tests in `apps/web/test/`. No path may contain "fixture". This selects only the web package and its dependents in PR CI. Box kinds and their one allowed parent: `person`, `system`, `outside-service` (none); `program`, `store` (a `system`); `part` (a `program`). Connection kinds: `http`, `websocket`, `socket`, `process`, `file`, `call`. A pointer is a path plus a non-empty symbol. The check fails, naming each problem, on every case in the spec's check requirement and exits 0 only when none is found. Tests: one accepted and one rejected in-memory model per rule, through an in-memory file reader; a missing file; a missing symbol; an empty symbol; a CRLF copy of a file giving the same result as its LF copy. Builds on the prototype's `check-pointers.mts`. Estimate: 300 to 400 lines. Landed in PR #30, merge fa874deec.
- [x] 1.2 Check in Cairn's architecture model and the AGENTS.md rule that keeps it current
  Port the prototype's model (46 boxes, 61 connections, 127 pointers) into the web feature folder, one box or connection per line, renaming the C4 kinds to the plain ones. Convert each line pointer to a symbol by reading that line: a declaration or call becomes its text up to the opening parenthesis or brace (for example `async function handleUpgrade(`); a closing brace, import or comment becomes the nearest declaration above it. Never a bare name that recurs in the file. Grow or fix the model only where a pointer no longer resolves on the base commit. Keep it free of machine names, personal paths and employer references. Add the AGENTS.md rule from the spec, naming the runner command. Done when the runner exits 0 on the base commit and its output is pasted in the PR. Tests: none, data and a docs rule; the runner's output is the evidence. Estimate: 300 to 360 lines, almost all model data. Landed in PR #34, merge 2aa739226.

## 2. The page

- [x] 2.1 Add the Architecture page with levels, parts views, a details panel and the view in the URL
  Route `/architecture` with a nav link beside Tracked work. Build on the shared renderer in `apps/web/src/shared/diagram` with one new ELK layered preset without columns; no other renderer change. Draw each level by the one rule in design decision 3: each connection end at its nearest visible ancestor, a connection whose ends land on one box not drawn, connections on the same pair of boxes drawn as one line. Opening (the renderer's click or Enter) a box with children opens its children's level (Cairn opens the programs level; a program with parts opens its parts); opening a box with no children selects it. The details panel shows the selected box, or the box whose level is shown: name, kind, technology, description, libraries, connections in and out with labels (including its parts'), and code links to the file on main. A breadcrumb returns to coarser levels. Level and selection live in URL search parameters; an unknown id falls back to the system level with nothing selected. Keyboard and focus behaviour is the libraries' default. Interface text stays short. Tests: level drawing unit cases (a part's connection drawn at its program, dropped when both ends share a box, merged lines, unknown-id fallback); a browser case that opens the page, opens Cairn and then the sidecar, selects a part, and restores the view after a reload. Operator check: open /architecture on a test machine and click from the system level to the sidecar's parts. Estimate: 450 to 600 lines; if it heads past 800, split the details panel into its own PR, and keep navigation, the breadcrumb and the URL here. Landed in PR #44, merge b471beef5. The operator reviewed it on Dec 20 and found it hard to read and limited to Cairn; section 4 follows from that review.
- [x] 2.2 Hide the Architecture page on phone-width screens
  Below the app shell's phone range (narrower than 640 pixels) the navigation has no Architecture entry, and opening the page's URL shows one line asking for a larger screen instead of the map. Tests: the navigation hides the entry below the breakpoint; the route shows the larger-screen line. Estimate: under 60 lines.

## 3. The nightly check of the map

- [ ] 3.1 Run the architecture model check in the nightly workflow
  Add one step to the nightly `checks` job that runs the runner from task 1.1 directly, so a broken pointer fails that step with the runner's output. (Running it under `scripts/nightly-triage.mts --execute` adds nothing: triage classifies test files, and a plain script's failure lands as "no classifiable evidence".) Agents cannot push workflow changes: the lane prepares the commit and the operator pushes it. Done when the first nightly run on main after that push shows the step passing (the nightly skips a main it already passed, and the push moves main). Tests: none, one workflow step; the nightly run is the evidence. Estimate: under 15 lines. The step landed in PR #42, merge 5935e9386; left open until the first scheduled nightly shows it passing.

## 4. How a map is drawn

The operator's review of task 2.1 asked for a page that reads like a C4 diagram, a description on every box, labeled lines, a list of every repo the fleet is or was plugged into with stored maps, onboarding from the page (a lane drafts a repo's map and opens a PR in that repo), and a layout chosen per repo. The tasks here and in sections 5 and 6 are written from the design round's pick.

- [x] 4.1 SPIKE (no PR): Research how to lay out a codebase map, and which layouts to offer per repo
  A research fan-out across C4 tools, layout methods by level and repo shape, browser layout libraries that work with the shared renderer, C4 box and line content, and how multi-repo tools store one model per repo. Done when a verified research doc ranks two to four candidate layouts with sources, names the two to mock up, and proposes the per-repo layout setting.
- [x] 4.2 SPIKE (no PR): Design round: two Architecture page mockups for the operator to pick
  One Claude lane and one Codex lane each mock up the reworked page from 4.1's top picks: the repo list with an Onboard action, Cairn's map with descriptions and labeled lines, and the per-repo layout setting. Done when the operator has picked on the comparison page and the pick is recorded on the ticket. Done Dec 21: round 1 picked the Codex design as the base; round 2 kept a hard limit of 12 boxes per screen, a level over 12 scrolls as sections, the side panel keeps its summary over Details and Connections tabs, and the page is hidden on phones. Both picks are recorded on the ticket.
- [x] 4.4 Give the architecture model groups and Details text
  Each level gets an ordered list of named groups listing their box ids, and each box gets a Details text of three to five sentences, written from the code and docs/ARCHITECTURE.md. A group's size is its own boxes plus the distinct boxes outside the group they connect to, including boxes in other groups on the same level. The model check rejects a group over 12, a box in no group or in two on one level, a group naming a box that is not one of that level's own boxes, and a Details text that is empty or over 600 characters. Group every level of Cairn's model: the system level, the programs level (16 own boxes drawing 23, so at least four groups; Fleet control, Agent sessions and Host services are starting names) and each program's parts level (the sidecar's in four groups). Tests: one rejected in-memory case per rule, including a group whose stand-ins push it past 12; the real model passes.
- [x] 4.5 Draw a level as scrolling sections of at most 12 boxes
  A level whose drawn boxes (own boxes plus the outside boxes they connect to) number 12 or fewer is one screen. A bigger level stacks its groups as sections on one scrolling canvas with a section index; each section draws its group plus its stand-ins, with rows spaced so no stretch as tall as the canvas's visible area shows more than 12 boxes. Lines keep the existing rule (one line per pair of boxes, either direction; labels stay in the details panel); every box shows its description. Tests: in a 1440 by 900 window no stretch of Cairn's programs level shows more than 12 boxes; a stand-in appears in each section that connects to it.
- [x] 4.6 Put the side panel's Details and Connections in tabs, and open a program's parts from it
  Choosing any box selects it; a box with parts is opened through its open action, on the box and in the panel ("View <name> parts"). The summary (name, kind, technology, description) stays at the top; under it a Details tab (Details text, libraries, its own code links) and a Connections tab (in and out, labels, code links). After the open action, the breadcrumb returns to the originating level with that box selected. The pinned open-on-click case in apps/web/test/architecture-levels.test.mts changes with it, under a test contract correction line. Tests: choosing a box with parts selects it without opening it; switching tabs keeps the summary; the breadcrumb returns to the originating level with the box selected. Landed in PR #156, merged as `9bdca081d`.
- [x] 4.6a Draw lines around the cards they do not end on, not through them
  The shared diagram draws each line as a direct curve and ignores the cards between its ends, so a line back to an earlier column, or a forward line that skips one, crosses cards and covers their text. Route every such line around the cards. The Tracked Work map uses the same diagram, so its lines keep their ends and its tests stay green. Tests: at 1440 by 900, no line on Cairn's programs level or the sidecar's parts level crosses a card it does not end on; a line back across two columns and a forward line that skips one each cross no card. Landed in PR #168, merged as `5256a7e77`.
- [x] 4.9 Add a layout setting per repository
  Landed in #249, merged as `5b4eca33e`. Force is ELK's stress layout with its overlap pass, not the fCoSE that the research named: it needs no new library.
  Each repository has one layout setting, Layered or Force, default Layered, applied to each section of its programs and parts levels, or to the whole level when it is one screen; switching keeps the same boxes, groups and connections. Tests: the setting is kept per repository; Force lays out the same boxes and connections.

## 5. The list of repositories and their maps

- [x] 5.1 Move the model check into contract and add the repository list's shared types
  The model types and check move to a browser-safe contract subpath (the runner imports it; AGENTS.md names the build step); the check validates pointer paths and requires a root to have no parent; one normalizer keys repositories as lowercase `owner/repo`; strict list and map response schemas; an optional repository field on the agent start result. Split from 5.7 by its approach gate (Dec 21). Tests: the moved check keeps every existing case; a root with a parent and an unsafe pointer path are rejected; the normalizer maps mixed-case and URL forms to one key; the start-result parser accepts the field and its absence. Landed in PR #175, merged as `2f0174803`.
- [x] 5.2 Make the model check safe on a map Cairn did not write
  Landed in #194, merged as `81f4b5ab2`.
  The review of 5.1 found, by running them, that a parent loop with numeric ids exhausts memory, that an id object with no usable `toString` makes the check throw, that the check passes maps the strict map response refuses, that a level entry can appear twice, and that 1,600 boxes take 11 seconds. Lands before 5.5 reads other repositories' maps. The repository name rule gets one fix with it: `owner/repo.git.git` gives no key, because the key it gives today is one the list's schema refuses. Tests: one rejected case per finding, with the limit cases just under and just over; Cairn's own map still passes; the listed pointer paths include connections; a map response refuses a commit that is not 40 hex characters, and a list row refuses a pull request link that is not https; the `agent.start` case moves to the wire tests.
- [x] 5.3 Record on the host which repositories the fleet works in
  Landed in #197, merged as `d6de48fc8`.
  The connector reports the repository it verified at each lane start; one host recorder keeps first and last sighting at the original time without delaying a start; the store is one file beside the fleet state, named in uninstall and backup. Tests: a lost start reply plus a host restart yields one sighting at the original time; a start with no verified repository records nothing and still starts; a second start in one repository moves only its last sighting; a corrupt store is left untouched and the sidecar starts.
- [x] 5.4 Seed the repository record and serve the list
  Landed in #209, merged as `f415b34d4`.
  Split from 5.3 for size. A one-time seed reads tracked work (Keel sources, retained links and merge rows); tracking a Keel source and a successful GitHub Actions read of the configured repository also count; the operator-only list route serves the record. Tests: the seed keeps each row's recorded time and a rerun adds nothing; a tracked-work store that cannot open leaves no seed marker; a successful Actions read records a sighting; the route refuses a non-operator and orders Cairn first, then by name; a corrupt record gives a named error.
- [x] 5.5 Check, keep and serve each repository's map
  Landed in #218, merged as `d0f311a9f`.
  Against a reader that is passed in, the host runs the model check in memory and keeps the last accepted copy with its read time; outcomes are unread, no map, invalid, could not check and accepted; a GET serves the stored copy at once and opening a repository starts at most one background refresh; Cairn's own map stays bundled behind one seam until moving it (a workflow change) is done. Tests: each outcome, with no map and could not check keeping an accepted copy; one refresh per stale repository; an invalid stored map is never drawn.
- [x] 5.6 Read a repository's map from GitHub
  Landed in #230, merged as `7bb7f3356`.
  Split from 5.5 for size. The host reads `.cairn/architecture.json` and its pointer files at one default-branch commit, through one GitHub reader shared with tracked work and one call at a time per key. File and byte limits, and a share of the quota of its own. Tests: an unchanged commit reads no files; a missing, truncated, binary or too large file, a rate limit and a refused repository each give their named outcome; with the share spent, a map read is refused and a merge read still runs.
- [x] 5.7 List every repository the fleet uses or has used, with its stored map
  Landed in #235, merged as `ffbaa3377`.
  A repository list shows each repository plugged in now or before, marked onboarded, onboarding (step and pull request) or not onboarded, with the time its map was last read. A repository's map lives in that repository at a fixed path, and the host keeps the last copy it read so a repository no longer in use still shows its map. Choosing a repository shows its map, and the repository is kept in the URL. The approach gate (Dec 21) fixed the path at `.cairn/architecture.json` and split the host and contract work into 5.1 to 5.5; this task is the page, and it says in one line that history from before the record and starts without a verified repository are not counted. Tests: a repository from before still lists with its stored map and age; an onboarding repository shows its step and pull request; a stored map that fails the model check is not drawn and says why; a refresh restores the chosen repository.
- [ ] 5.8 Count resumed and adopted lanes, and starts without the GitHub lane setup, in the repository history
  With the recorder running on the host, every live agent's repository there was already listed. When it is built, it is the origin read at a lane's start alone; local resumes stay uncounted.
  A read-only checkout origin read on resume and unverified starts, and a connector-to-host publish of local-resume sightings, so the host record sees them; the page's line about uncounted starts goes away. Tests: a resume-only repository lists; a start on a machine without the GitHub lane setup lists when its checkout has a GitHub origin; a non-GitHub origin records nothing and the lane still starts.
- [x] 5.9 List a repository that moved once, under its new name
  Landed in #292, merged as `04b84d634`.
  Found on the live page on Dec 22: a repository was listed under its address from before a move to another owner and under its new one, and the old row could not be checked. The host asks GitHub for the old name, which answers with the new one for a key that may see the repository, and remembers the move with the old entry. A failed lookup changes nothing. Tests: a moved repository is one row under its new name, with the later time; a new start with the old address adds no row; the move holds after a host restart; two repositories of one name under different owners stay two rows.
- [x] 5.10 Draw a map that has an outdated code link, and say why a map is missing
  Found on the live page on Dec 22: one pointer whose text had moved made the host refuse the whole map, and the page gave no reason. A pointer whose file or text is gone no longer makes the host refuse the map: its box or connection says "Link out of date", and the list counts them. A fault in the map itself still refuses it, and `cairn architecture check` and the nightly check stay strict. The page says "GitHub could not be read." or "This map has a fault.", each with its reason. Tests: a map with one missing text is drawn and names that link; a pointed-at file that is gone counts the same; the list shows the number; a missing box still refuses the map; the command still fails on an outdated link; the outdated links are still named after a host restart.
- [ ] 5.11 Keep the dates right when a repository takes a name that another one left
  Found by the second review of 5.9; no repository disappears, only a date in the list is wrong. When a move is saved, names that lead to the moved repository lead to its new name directly; when a move is dropped, the new name keeps the later time. Tests: an unrelated repository on a freed name keeps its own time; a repository made again at an old address leaves the moved one's date as it was; a chain of moves and a move back still give one row.
- [ ] 5.12 The repository list asks nothing while it is hidden, and keeps the keyboard focus after a late release
  Follow-up of 6.8. Start it with the next change to `RepositoryList.tsx`, or when the timing case of "Allow a new start" turns red without a cause. Tests: a narrowed window sends no list request while the clock moves on; the focus lands on the list's heading when the button goes away late.
- [ ] 5.13 The list shows only the person's own repositories (CAI-7504)
  Cairn's own map stands in everybody's list today. It shows only for a person whose record holds that repository. Tests: a host without it doesn't list it; a host with it does; an empty list says in one line how a repository gets there. The test of a map that is still being read, which failed once without a cause, waits for the page before it moves the clock (CAI-7588).

## 6. A repository gets its map

- [x] 6.1 Check a map in any repository with `cairn architecture check`
  Landed in #248, merged as `0efc436ce`.
  The command runs the model check on the committed files at HEAD, as GitHub serves them, and refuses what the host refuses: symlinks, binaries, too large files, too many pointer files. The map's path and the read limits get one owner in contract. Tests: a valid committed map passes from another repository's checkout; a pointer at a symlink fails and names the box; an uncommitted change is refused; a map over a limit fails with the host's limit; a missing map exits non-zero.
- [x] 6.2 Prove on one repository that a lane can draft its map from the fixed brief
  Done on Dec 22: one lane opened a valid map of trig-point/agent-config in five minutes (agent-config #651, merged). Three review rounds then corrected untrue texts that the check cannot see, so the brief now asks who calls the code behind each sentence.
  One ordinary lane, started by hand with the brief that onboarding will use, drafts agent-config's map, passes the check and opens a pull request there. The result says whether the map is true, how many tries it took and what got in the way. If one lane cannot do it, 6.8 changes before more is built.
- [x] 6.3 Let a lane start name the repository it expects
  Landed in #270, merged as `6021d49d4`.
  The machine compares the named repository with the folder's checkout before folder trust, identity, Git config or launch, and refuses another repository, a folder that is not a checkout and a missing GitHub lane setup. The check only reads. A start that names none is unchanged, and a member on an older version refuses with the update message. Tests: the named repository starts; another one is refused with nothing left behind; an older member refuses.
- [x] 6.4 Work out each repository's onboarding state from its pull request
  Landed in #277, merged as `31ed3aa57`.
  The host looks up pull requests on the branch `agent/architecture-map` for each listed repository without an accepted map and decides the row's state in one fixed order. A failed lookup never counts as "no pull request", and a merge leads to one read of the map. The lookup runs once with a saved GitHub key before the build. Tests: each state wins over the ones after it; a failed lookup keeps the last state; a merged pull request ends "Reading map" even with an invalid map.
- [x] 6.5 Refuse a second onboarding start for one repository
  Landed in #282, merged as `9edd2b84a`.
  Split from 6.7 on Dec 22, because the claim is a concurrency change. A managed start can carry the repository it onboards and the number of the newest pull request on the map's branch; both are saved with its reservation. The host refuses a start when a reservation that is not ended has the same two. A newer pull request, a lane proven ended or a release by the operator ends the claim; a lost reply and a host restart do not. Tests: of two starts at once one is refused; the refusal holds after a restart; a start whose reply was lost still blocks; an ended lane, a released start and a newer pull request do not.
- [x] 6.6 Check agent-config's map pointers in its own pull requests
  Landed in agent-config #677, merged as `fe05f78f1`.
  On Dec 22 a pull request in agent-config moved one line of code that the map there points at, and nothing noticed. One test there checks for every pointer's text in its file, and CI there runs it when the map or a pointed-at file changes. Cairn's own map stays with the nightly check, as the operator chose. Tests: the real map passes; a missing text fails and names the box; a change to a pointed-at file, or its deletion, selects the test.
- [x] 6.7 Start one onboarding lane from the host, with the fixed brief
  Landed in #306, merged as `5ac741c05`.
  An operator-only route starts a managed lane that carries the claim from 6.5 and the expected repository from 6.3, and delivers the brief that the pilot ended with. Tests: one start delivers the brief once; a second one is refused; each refusal starts nothing.
- [x] 6.8 Onboard a repository from the page (merged: #356)
  Onboard on a repository without a map starts a lane that drafts the map and opens a pull request in that repository; the list shows the onboarding step and the pull request link until it merges, and says so and offers Onboard again if it closes unmerged. Starts lanes and writes to other repositories, so the approach gate runs before the lane starts. Tests: Onboard starts one lane and marks the repository onboarding; the pull request link appears once the lane opens it; a closed unmerged pull request offers Onboard again; a second Onboard while one runs is refused. The approach was approved on Dec 22 with requirements: the start uses managed placement, the machine checks that the folder holds the chosen repository before anything starts, the host keeps a claim so that no second lane starts, and the pull request on GitHub shows the progress. After 6.2 the host work gets its own rows here, one pull request each: the status and the pull request lookup, the repository check at the start, and the start with its brief. This row is then the page.
- [ ] 6.9 The director onboards a repository with an MCP tool
  It waits for CAI-6720 and CAI-6734: starting a lane cannot be taken back, so the host must first be sure which session asks.
  The same fields as the page's dialog, and the check that Tracked work task 13.2 built (CAI-6660). It waits for Tracked work task 14.3 (CAI-6703), so that only the sessions that need the tool list it. Low need: placed, not started. Tests: the director starts one lane; a second start while one runs is refused; an orchestrator and a lane are refused and nothing starts.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6321", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-6322", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6323", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.2", "ticket": "CAI-6414", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-6324", "noPr": null, "dependsOn": ["1.2"], "complexity": "mechanical", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6373", "noPr": "SPIKE", "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-6374", "noPr": "SPIKE", "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-6415", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-6416", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "none" },
    { "task": "4.6", "ticket": "CAI-6417", "noPr": null, "dependsOn": ["4.5"], "complexity": "standard", "gate": "none" },
    { "task": "4.6a", "ticket": "CAI-6444", "noPr": null, "dependsOn": ["4.6"], "complexity": "standard", "gate": "none" },
    { "task": "4.9", "ticket": "CAI-6420", "noPr": null, "dependsOn": ["5.7"], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-6428", "noPr": null, "dependsOn": ["4.4", "4.6"], "complexity": "standard", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-6429", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-6509", "noPr": null, "dependsOn": ["5.3"], "complexity": "standard", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-6505", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-6430", "noPr": null, "dependsOn": ["5.4", "5.2"], "complexity": "judgment", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-6522", "noPr": null, "dependsOn": ["5.5"], "complexity": "judgment", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-6418", "noPr": null, "dependsOn": ["4.6", "5.5", "5.6"], "complexity": "judgment", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-6431", "noPr": null, "dependsOn": ["5.3", "5.7"], "waitsFor": "A repository someone works in is missing from the list, or its \"Last used\" does not update after a new lane start.", "complexity": "judgment", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-6599", "noPr": null, "dependsOn": ["6.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-6601", "noPr": null, "dependsOn": ["5.9"], "complexity": "standard", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-6608", "noPr": null, "dependsOn": ["5.9"], "waitsFor": "A listed repository shows a \"Last used\" time or answers an old address that belongs to another one.", "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-6679", "noPr": null, "dependsOn": ["6.8"], "waitsFor": "The next change to RepositoryList.tsx, or a red timing case of \"Allow a new start\" without a cause.", "complexity": "standard", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-7504", "noPr": null, "dependsOn": ["6.8"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-6543", "noPr": null, "dependsOn": ["5.7"], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-6544", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-6563", "noPr": null, "dependsOn": ["6.2"], "complexity": "judgment", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-6564", "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-6588", "noPr": null, "dependsOn": ["6.2"], "complexity": "judgment", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-6600", "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-6565", "noPr": null, "dependsOn": ["6.3", "6.4", "6.5"], "complexity": "judgment", "gate": "none" },
    { "task": "6.8", "ticket": "CAI-6419", "noPr": null, "dependsOn": ["5.7", "6.2", "6.7"], "complexity": "judgment", "gate": "none" },
    { "task": "6.9", "ticket": "CAI-6664", "noPr": null, "dependsOn": ["6.8"], "waitsFor": "CAI-6720: the host is first proven to know which session asks.", "complexity": "standard", "gate": "none" }
  ]
}
```
