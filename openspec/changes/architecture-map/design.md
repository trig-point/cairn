## Context

On Dec 20, 2026 a crucible ran on this feature: a research pass, then a critique panel of three model families (OpenAI, Google, Anthropic; two more were unavailable), then the operator's answers. All three critics rejected the first draft plan (one model file per package, arrows from imports, a per-feature file for every web slice) and converged on the decisions below. A standalone prototype (CAI-6315) then built the converged design: 46 boxes, 61 connections and 127 code pointers, drawn on React Flow with ELK, with a pointer check that failed on three planted errors and passed on the real model. The operator looked at it and chose to build it into Cairn Web with a nightly freshness check.

Constraints that bind the build:

- The web bundle is static, so the page can only show what is compiled into it. It cannot read another repository at run time.
- The web app may not import zod (the `no-web-zod-imports` boundary fixture).
- A change under `scripts/` outside any package makes PR CI run every package (scripts/ci-package-selection.mts); a change inside `apps/web` selects only the web package.
- Agents cannot push `.github/workflows` changes; the operator pushes them.
- Director rulings from Dec 20: at most 10 requirements on a small feature, keyboard and focus behaviour is the component library's default, at most two review rounds on a low-risk UI PR, and a hard 800-line split.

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

The model is one JSON file in the web feature folder, imported by the page at build time. Its box kinds are plain words (`outside-service`, `program`, `part`) that map one to one onto C4's (`external-system`, `container`, `component`), so an export to LikeC4 or Structurizr later is a small job. The prototype used the C4 words; the port renames them.

Alternatives: LikeC4 `.c4` files or the Structurizr DSL. All three critics rejected both, because their main value is their own viewer, and Cairn draws on React Flow. A model file per package was rejected too (decision 2).

### 2. Boxes are things that run or hold data

The system level shows the operator, Cairn and the outside services Cairn talks to. The middle level shows the programs Cairn runs (web app, sidecar, connector, herdr, the `cairn` CLI and the others with a program entry point) and its data stores. Libraries such as `@cairn/contract` are not boxes; a program lists the libraries it uses. The parts level exists for a program only when the model gives it parts; the first model gives parts to the sidecar and the connector, as the prototype did.

Alternative: one box per workspace package. Rejected because about half the packages are libraries linked into several programs, and drawing them as peers of the programs misstates what runs.

### 3. Connections are hand-written runtime links

Each connection names its two ends, a kind (`http`, `websocket`, `socket`, `process`, `file`, `call`), a short label and code pointers. Connections are stored between the finest boxes and lifted to the coarser views: a connection between two sidecar parts appears as one line from the sidecar on the middle level when the other end sits outside it, and disappears when both ends sit inside it.

Alternative: draw arrows from the import graph. Rejected because Cairn's important connections are runtime ones (the web app reaches the sidecar over a WebSocket; the connector dials the sidecar), the dependency rules forbid importing across them, and the import graph draws a star into the contract package instead.

### 4. Code pointers name a file and a symbol, not a line

A pointer is a repository path plus a symbol: text that must appear in that file, such as the function, class or call that makes the connection. The check fails when the file is missing or no longer contains the symbol.

Alternative: path plus line number, as the prototype stored them. Rejected because a line pointer keeps passing when code moves within a file, so it cannot catch the drift it exists for. The prototype's 127 line pointers convert to symbols by reading each pointed-at line.

The page links each pointer to the file on GitHub's main branch.

### 5. The check runs in two places

The check validates the model's shape and rules, then resolves every pointer against the files in a checkout. Its rules are the prototype's: unique kebab-case ids, closed kind sets, parents of the right kind, no connection ending on a box that has parts (it belongs on one of the parts), length limits on names and descriptions, at least one pointer on every box and connection, and every pointer resolving.

- On pull requests, its in-memory cases run with the other tests: one model it accepts and one it rejects for each rule.
- Nightly, it runs against the real model and the real code. The operator chose nightly. A run on every PR was not chosen, because a rename anywhere in the repository would then fail unrelated PRs until someone fixed the model.

The check reads files with its own line-ending handling, so it gives the same answer on Windows and Linux.

The shape is defined once, and the page and the check both use that definition. Because the web app may not import zod, the definition is a TypeScript type with a small hand-written validator, or a schema in a package the web app only imports types from. The build lane picks one.

### 6. The page reuses the shared diagram renderer

The page lives at `/architecture` with a nav link beside Tracked work. It draws one level at a time with the shared renderer in `apps/web/src/shared/diagram`, plus one new layout preset for an ELK layered layout without columns.

- Clicking a box selects it and opens a side panel: name, kind, technology, description, the libraries it uses, its connections in and out with their labels, and its code links.
- A program with parts shows a "Show parts" action that opens its parts view.
- A breadcrumb returns to the coarser levels.
- The view and the selected box are URL search parameters, so links, refresh and back and forward work.

Connection labels appear in the side panel, not on the canvas, because the shared renderer draws no edge labels and the map does not need them to be useful. Keyboard and focus behaviour is the libraries' default.

Alternative: a nested layout where a program's parts draw inside its box. Deferred; the shared renderer has no parent field, and one flat view per level matches how the prototype was used.

### 7. An AGENTS.md rule names the check

AGENTS.md gains one rule: a change that adds, removes or renames a program, store or runtime connection updates the model in the same PR and runs the check locally. A rule without a named check is decorative, so the rule names the command.

## Risks / Trade-offs

- [A box's description goes stale while its pointers still resolve] → The check cannot see meaning. The AGENTS.md rule and review are the guard; the side panel's code links make a stale description quick to spot.
- [A new runtime connection is added without a model entry] → Not caught. The call-site check (Non-Goals) is the later fix if this happens in practice.
- [Nightly only, so a broken pointer can sit on main for up to a day] → Accepted; the operator chose nightly, and the page still renders with a stale pointer.
- [The nightly step needs the operator to push a workflow change] → Its task says so, and the check is runnable by hand until then.
- [The repository is being prepared to go public] → The model holds only repository paths and plain descriptions: no machine names, personal paths or employer references. The prototype model has none today; the model task checks again.
- [Bundle size] → The model is about 30 KB of JSON. The route loads on demand if the build lane finds it in the main bundle.

## Migration Plan

Nothing to migrate. Rollback is removing the route and nav link; the model and check can stay or go independently.

## Open Questions

None blocking. Whether a later change adds other repositories, the import layer or the call-site check depends on how the operator uses this page.
