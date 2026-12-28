## Context

On Dec 20, 2026 a crucible ran on this feature: a research pass, then a critique panel of three model families (OpenAI, Google, Anthropic; two more were unavailable), then the operator's answers. All three critics rejected the first draft plan (one model file per package, arrows from imports, a per-feature file for every web slice) and converged on the decisions below. A standalone prototype (CAI-6315) then built the converged design: 46 boxes, 61 connections and 127 code pointers, drawn on React Flow with ELK, with a pointer check that failed on three planted errors and passed on the real model. The operator looked at it and chose to build it into Cairn Web with a nightly freshness check.

Constraints that bind the build:

- The web bundle is static, so the page can only show what is compiled into it. It cannot read another repository at run time.
- The web app may not import zod (the `no-web-zod-imports` boundary fixture), and browser source under `apps/web/src` may not import Node built-ins (the `no-browser-node-builtins` dependency rule).
- PR CI runs every package for a changed path outside any package or containing "fixture". A change inside `apps/web` selects the web package and the packages that depend on it (today `@cairn/journeys`), not every package (scripts/ci-package-selection.mts).
- Agents cannot push `.github/workflows` changes; the operator pushes them.
- Director rulings from Dec 20: at most 10 requirements on a small feature (the Dec 21 rework the operator approved adds five, taking the spec to 13; the cap governed the first build), keyboard and focus behaviour is the component library's default, at most two review rounds on a low-risk UI PR, and a hard 800-line split.

## Goals / Non-Goals

**Goals:**

- The operator can open one page in Cairn Web and click from the whole system down to a program's parts.
- Every box and connection points at the code that makes it real, and a check fails when a pointer stops resolving.
- An agent changing a program, store or connection knows to update the model, and knows how to check it.

**Non-Goals:**

- Maps of other repositories. That needs a sidecar reader and a contract frame; it is a later change.
- An import-graph layer inside a program.
- Parts generated from web feature folders.
- A check that every socket, process start or HTTP call in the code belongs to a declared connection. A critic counted about 377 such call sites in 235 files; listing them all is a large first PR for a warning nobody asked for yet.
- Replacing docs/wiki/architecture.md. Its sequence diagrams show flows over time, which this map does not.

## Decisions

### 1. One Cairn-owned JSON model, compiled into the page

The model is one JSON file in the web feature folder, imported by the page at build time, written with one field per line so that changes to neighboring boxes merge without a conflict. Its box kinds are plain words (`outside-service`, `program`, `part`) that map one to one onto C4's (`external-system`, `container`, `component`), so an export to LikeC4 or Structurizr later is a small job. The prototype used the C4 words; the port renames them.

Alternatives: LikeC4 `.c4` files or the Structurizr DSL. All three critics rejected both, because their main value is their own viewer, and Cairn draws on React Flow. A model file per package was rejected too (decision 2).

### 2. Boxes are things that run or hold data

Every box kind has one allowed parent kind:

| Kind | Parent |
|---|---|
| `person` | none |
| `system` | none |
| `outside-service` | none |
| `program` | `system` |
| `store` | `system` |
| `part` | `program` |

The system level shows the operator, the Cairn system and the outside services Cairn talks to. The programs level shows what runs inside Cairn (web app, sidecar, connector, herdr, the `cairn` CLI and the others with a program entry point) and its data stores. Libraries such as `@cairn/contract` are not boxes; a program lists the libraries it uses. A program has a parts level only when the model gives it parts; the first model gives parts to the sidecar and the connector, as the prototype did.

Alternative: one box per workspace package. Rejected because about half the packages are libraries linked into several programs, and drawing them as peers of the programs misstates what runs.

### 3. Connections are hand-written runtime links, stored on the finest boxes

Each connection names its two ends, a kind (`http`, `websocket`, `socket`, `process`, `file`, `call`), a label of at most 60 characters and code pointers. A connection end is always a box with no parts: when a box has parts, its connections belong on the parts.

One rule draws every level: each end of a connection is shown as its nearest ancestor that is visible on the current level (the box itself when it is visible); a connection whose two ends land on the same box is not drawn; connections that land on the same pair of boxes are drawn as one line. So a connection from a sidecar part to the web app is one line from the sidecar to the web app on the programs level, and is not drawn on the system level, where both ends sit inside Cairn. A connection from the operator to the web app is a line from the operator to Cairn on the system level.

Alternative: draw arrows from the import graph. Rejected because Cairn's important connections are runtime ones (the web app reaches the sidecar over a WebSocket; the connector dials the sidecar), the dependency rules forbid importing across them, and the import graph draws a star into the contract package instead.

### 4. Code pointers name a file and a symbol, not a line

A pointer is a repository path plus a symbol: the declaration or call text as written in that file, specific enough to name the one thing it points at, for example `async function handleUpgrade(` or `new WebSocketServer(`, never a bare name that recurs. The symbol is not empty. The check fails when the file is missing or no longer contains the symbol.

Alternative: path plus line number, as the prototype stored them. Rejected because a line pointer keeps passing when code moves within a file, so it cannot catch the drift it exists for.

The port converts each of the prototype's 127 line pointers by reading the code at that line. When that line is a declaration or a call, the symbol is its text up to the opening parenthesis or brace. When it is a closing brace, an import or a comment, the symbol is the nearest declaration above it.

The page links each pointer to the file on GitHub's main branch.

### 5. The check: one validator, a runner, and two places it runs

The model's shape is defined once, as a TypeScript type and a small hand-written validator in the browser-safe `@cairn/contract/architecture` subpath. The validator imports no Node built-ins, so the page can use it, and the host runs the same one on other repositories' maps. A runner under `apps/web/test/support/` reads the model and the pointed-at files from a checkout and calls the validator. The check's tests live in `packages/contract/test/`.

The check fails, naming each problem, on: a repeated or non-kebab-case id; a kind outside its closed set; a parent of the wrong kind (the table in decision 2); a missing parent or connection end; a connection end that has parts; a connection label over 60 characters; a description over 120 characters; a library list on a box that is not a program; a box or connection with no pointer; an empty symbol; a pointer to a missing file; a pointer whose symbol does not appear in its file. It reads files with explicit line-ending handling, so a file with CRLF line endings gives the same result as the same file with LF.

It runs in two places:

- On pull requests, its in-memory cases run with the contract package's tests: one model it accepts and one it rejects for each rule, read through an in-memory file reader.
- Nightly, the runner checks the real model against the real code on main. The operator chose nightly.

This departs from the rule in docs/agent-rules.md that a guard check which cannot run in memory also runs "when its inputs change". The real check's inputs are the model and every file it points at, which is nearly every PR; running it there would fail unrelated PRs whenever a rename anywhere broke a pointer. The operator's nightly choice is the recorded waiver, and the AGENTS.md rule in task 1.2 tells an author who edits the model to run the runner locally.

### 6. The page reuses the shared diagram renderer

The page lives at `/architecture` with a nav link beside Tracked work. It draws one level at a time with the shared renderer in `apps/web/src/shared/diagram`, plus one new layout preset for an ELK layered layout without columns.

- Opening a box that has children opens its children's level: the Cairn system opens the programs level, and a program with parts opens its parts level. The shared renderer's open action (click or Enter) does this.
- Opening a box with no children selects it. The details panel shows the selected box, or, when nothing is selected, the box whose level is shown.
- The details panel shows name, kind, technology, description, the libraries it uses, its connections in and out with their labels (including its parts' connections, each shown by the rule in decision 3), and its code links.
- A breadcrumb returns to any coarser level.
- The level and the selected box are URL search parameters, so links, refresh and back and forward work. An unknown id falls back to the system level with nothing selected.

Connection labels appear in the details panel, not on the canvas, because the shared renderer draws no edge labels and the map does not need them to be useful. Keyboard and focus behaviour is the libraries' default.

If the page PR heads past 800 lines, the details panel splits into its own PR; navigation, the breadcrumb and the URL stay in the page PR.

Alternative: a nested layout where a program's parts draw inside its box. Deferred; the shared renderer has no parent field, and one flat view per level matches how the prototype was used.

### 7. An AGENTS.md rule names the check

AGENTS.md gains one rule: a change that adds, removes or renames a program, store or runtime connection updates the model in the same PR and runs the check locally. A rule without a named check is decorative, so the rule names the command.

## Risks / Trade-offs

- [A box's description goes stale while its pointers still resolve] → The check cannot see meaning. The AGENTS.md rule and review are the guard; the details panel's code links make a stale description quick to spot.
- [A new runtime connection is added without a model entry] → Not caught. The call-site check (Non-Goals) is the later fix if this happens in practice.
- [Nightly only, so a broken pointer can sit on main for up to a day] → Accepted; the operator chose nightly, and the page still renders with a stale pointer.
- [A symbol that appears twice in a file keeps passing when one occurrence is renamed] → Decision 4 requires the declaration or call text, which rarely recurs; a reviewer rejects a bare name.
- [The nightly step needs the operator to push a workflow change] → Its task says so, and the runner works by hand until then.
- [The repository is public] → The model holds only repository paths and plain descriptions: no machine names, personal paths or employer references.
- [Bundle size] → The model is about 30 KB of JSON. The route loads on demand if the build lane finds it in the main bundle.

## Migration Plan

Nothing to migrate. Rollback is removing the route and nav link; the model and check can stay or go independently.

## Open Questions

None blocking. Whether a later change adds other repositories, the import layer or the call-site check depends on how the operator uses this page.
