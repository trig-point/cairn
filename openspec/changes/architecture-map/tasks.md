# Tasks

Estimates include hand-written tests. Each checkbox maps to one implementation PR. The prototype these tasks build from (model, check, page) is CAI-6315; its files are copied into each lane brief rather than read from another machine.

## 1. The model and its check

- [ ] 1.1 Add the architecture model check with in-memory accepted and rejected cases
  Define the model's shape once (box kinds `person`, `system`, `outside-service`, `program`, `store`, `part`; connection kinds `http`, `websocket`, `socket`, `process`, `file`, `call`; pointers as a path plus a symbol) so the page and the check share it. The web app may not import zod, so use a TypeScript type with a small validator, or a schema in a package the web app only takes types from. Port the prototype's rules and add the symbol rule: the check fails, naming each problem, on every case the spec's check requirement lists, and exits 0 only when none is found. Read files with explicit line-ending handling so Windows and Linux agree. Tests: one accepted and one rejected in-memory model per rule, plus a missing file and a missing symbol through an in-memory file reader, so no test touches the real tree. Builds on the prototype's `check-pointers.mts`. Place it so a change to it selects only the package it lives in, not a full CI run; no path it adds may contain "fixture", which also forces a full run. Estimate: 300 to 400 lines.
- [ ] 1.2 Check in Cairn's architecture model and the AGENTS.md rule that keeps it current
  Port the prototype's model (46 boxes, 61 connections, 127 pointers) into the web feature folder, renaming the C4 kinds to the plain ones and converting each line pointer to a symbol read from that line. Grow it only where a pointer no longer resolves on the base commit. Strip anything a public repository should not carry (machine names, personal paths, employer references). Add the AGENTS.md rule from the spec, naming the command that runs the check. Done when the check exits 0 on the base commit and its output is pasted in the PR. Tests: none, data and a docs rule; the check run is the evidence. Estimate: 300 to 360 lines, almost all model data.

## 2. The page

- [ ] 2.1 Add the Architecture page with levels, parts views, a details panel and the view in the URL
  Route `/architecture` with a nav link beside Tracked work. Build on the shared renderer in `apps/web/src/shared/diagram` with one new ELK layered preset without columns; no other renderer change. Derive each level's boxes and connections from the model, lifting part-level connections to their containing box and dropping them when both ends share it. Clicking a box selects it and opens the side panel (name, kind, technology, description, libraries, connections in and out with labels, code links to the file on main); a program with parts offers Show parts; a breadcrumb returns to coarser levels. Keep level, program and selection in URL search parameters; an unknown id falls back to the system level. Keyboard and focus behaviour is the libraries' default. Interface text stays short. Tests: the level derivation (lifting, dropping, unknown id fallback) as unit cases; a browser case that opens the page, selects the sidecar, shows its parts, and restores the view after a reload. Operator check: open /architecture on a test machine and click from the system level to the sidecar's parts. Estimate: 450 to 600 lines; if it heads past 800, split the side panel into its own PR.

## 3. The nightly run

- [ ] 3.1 Run the architecture model check in the nightly workflow
  Add one step to the nightly `checks` job that runs the check through `scripts/nightly-triage.mts --execute`, so a failure is reported like the other nightly steps. Agents cannot push workflow changes: the lane prepares the commit and the operator pushes it. Done when a manual nightly dispatch shows the step passing on main. Tests: none, one workflow step; the dispatched run is the evidence. Estimate: under 15 lines.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6321", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-6322", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6323", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.1", "ticket": "CAI-6324", "noPr": null, "dependsOn": ["1.2"], "complexity": "mechanical", "gate": "none" }
  ]
}
```
