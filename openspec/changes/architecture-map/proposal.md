## Why

The operator wants to learn Cairn's architecture by clicking through it: from the whole system, down to one program, down to that program's parts, and see where things connect. The existing pages (docs/ARCHITECTURE.md and docs/wiki/architecture.md) describe the system in prose and static Mermaid diagrams, but they cannot be explored and nothing checks that they are still true. A standalone prototype (CAI-6315) proved the approach on Dec 20: one JSON model of Cairn at three levels, drawn on React Flow with ELK, with all 127 of its code pointers resolving. The operator chose to build it into Cairn Web, with a nightly check that the model still matches the code.

## What Changes

- A checked-in model of Cairn's architecture at three levels: the whole system with the people and outside services it talks to, the programs and data stores Cairn runs, and the parts inside a program (C4's Context, Containers and Components levels). Every box and every runtime connection carries pointers to the code that implements it.
- A check that fails when the model is malformed or a code pointer no longer resolves. Its in-memory cases run with the other tests on pull requests; the run against the real code is nightly.
- A Cairn Web page that draws the model one level at a time, lets the operator click into a program to see its parts, keeps the current view in the URL, and shows a box's description, connections and code links in a details panel.
- An AGENTS.md rule: a change that adds, removes or renames a program, store or runtime connection updates the model in the same PR.

Out of scope: maps of other repositories (they need a sidecar reader, because the web bundle is static), an import-graph overlay, parts generated from feature folders, and a check that every socket, process start or HTTP call in the code is listed under a connection.

## Capabilities

### New Capabilities

- `architecture-map`: the architecture model's format and rules, the check that keeps it true, and the Cairn Web page that draws it.

### Modified Capabilities

None.

## Impact

- apps/web: a new feature folder holding the model file, its validator and the page; a new route and nav link; one new layout preset in the shared diagram renderer (apps/web/src/shared/diagram); a check runner under apps/web/test/support/ and its tests. React Flow and ELK are already dependencies; nothing new is added.
- .github/workflows/nightly.yml: one new step running the check. Agents cannot push workflow changes, so the operator pushes that one.
- AGENTS.md: one new rule.
