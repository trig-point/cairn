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

## 3. The nightly run

- [ ] 3.1 Run the architecture model check in the nightly workflow
  Add one step to the nightly `checks` job that runs the runner from task 1.1 directly, so a broken pointer fails that step with the runner's output. (Running it under `scripts/nightly-triage.mts --execute` adds nothing: triage classifies test files, and a plain script's failure lands as "no classifiable evidence".) Agents cannot push workflow changes: the lane prepares the commit and the operator pushes it. Done when the first nightly run on main after that push shows the step passing (the nightly skips a main it already passed, and the push moves main). Tests: none, one workflow step; the nightly run is the evidence. Estimate: under 15 lines. The step landed in PR #42, merge 5935e9386; left open until the first scheduled nightly shows it passing.

## 4. Layout and repositories

The operator's review of task 2.1 asked for a page that reads like a C4 diagram, a description on every box, labeled lines, a list of every repo the fleet is or was plugged into with stored maps, onboarding from the page (a lane drafts a repo's map and opens a PR in that repo), and a layout chosen per repo. The implementation tasks are written from the design round's pick.

- [ ] 4.1 SPIKE (no PR): Research how to lay out a codebase map, and which layouts to offer per repo
  A research fan-out across C4 tools, layout methods by level and repo shape, browser layout libraries that work with the shared renderer, C4 box and line content, and how multi-repo tools store one model per repo. Done when a verified research doc ranks two to four candidate layouts with sources, names the two to mock up, and proposes the per-repo layout setting.
- [ ] 4.2 SPIKE (no PR): Design round: two Architecture page mockups for the operator to pick
  One Claude lane and one Codex lane each mock up the reworked page from 4.1's top picks: the repo list with an Onboard action, Cairn's map with descriptions and labeled lines, and the per-repo layout setting. Done when the operator has picked on the comparison page and the pick is recorded on the ticket.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6321", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-6322", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6323", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.1", "ticket": "CAI-6324", "noPr": null, "dependsOn": ["1.2"], "complexity": "mechanical", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6373", "noPr": "SPIKE", "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-6374", "noPr": "SPIKE", "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
