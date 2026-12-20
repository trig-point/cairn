## ADDED Requirements

### Requirement: Static-only build output
The `apps/web` build SHALL emit static client assets only. CI MUST fail if the build output contains any server bundle, server entry point, or listener-creating artifact.

#### Scenario: Server artifact in build output
- **WHEN** the build output contains a server entry (for example a `server/index.mjs` or equivalent)
- **THEN** the CI assertion fails the pipeline

### Requirement: Server-capable imports are forbidden and proven red
Dependency-cruiser and ESLint rules SHALL forbid `apps/web` from importing server-capable packages (`express`, `hono`, `next`, `@tanstack/react-start` and its subpaths, server-mode `ws`) and Node server built-ins (`node:http`, `node:net`, `node:child_process`). Every such rule MUST be proven on a deliberately illegal fixture that CI fails before the rule is trusted.

#### Scenario: Illegal import fixture
- **WHEN** a fixture branch adds `import 'node:net'` to a web slice
- **THEN** CI goes red on the boundary rule, demonstrating the fence is live

#### Scenario: Forbidden framework package
- **WHEN** any file in `apps/web` imports from `@tanstack/react-start`
- **THEN** lint fails; the package stays forbidden until an explicit re-ruling recorded in the decision record

### Requirement: Package source is reached only through the package name
Files under `apps/` or `packages/` SHALL NOT import another workspace package's files by filesystem path. They MUST reach another workspace package through its package name, and dependency-cruiser MUST be proven red on a deliberately illegal fixture.

#### Scenario: Relative package-source import
- **WHEN** a file under `apps/` or `packages/` imports another workspace package's source through a relative filesystem path
- **THEN** dependency-cruiser fails with `no-cross-package-source-imports`

#### Scenario: Package-name import
- **WHEN** the same symbol is imported through the workspace package name
- **THEN** dependency-cruiser passes without `no-cross-package-source-imports`

#### Scenario: Test package-source import
- **WHEN** a test file under `packages/` imports another workspace package's source through a relative filesystem path
- **THEN** dependency-cruiser fails with `no-cross-package-source-imports`

### Requirement: Terminal transport bypasses the state libraries
The terminal-transport slice (WebSocket byte handling and the xterm adapter) SHALL NOT import TanStack Query or Zustand; PTY bytes flow WebSocket to xterm.js directly.

#### Scenario: Byte stream through a store
- **WHEN** a change routes pane byte frames through Query or Zustand
- **THEN** the dependency-cruiser slice rule fails CI

### Requirement: Generated route artifacts stay in the app package
Generated route-tree artifacts SHALL live only inside `apps/web`; shared packages MUST NOT import TanStack Router or any generated route module.

#### Scenario: Route tree leaks into a shared package
- **WHEN** a shared package imports the generated route tree or `@tanstack/react-router`
- **THEN** the boundary rule fails CI

### Requirement: Feature slices use explicit public barrels
Files under `apps/web/src/features/<feature>` SHALL NOT import another feature's implementation modules. Cross-feature imports MUST target the imported feature's `index.ts` barrel. Every feature `index.ts` MUST use explicit exports and MUST NOT use `export *`. Dependency-cruiser and ESLint MUST be proven red on deliberately illegal fixtures for these boundaries.

#### Scenario: Feature imports a sibling implementation
- **WHEN** a feature imports a file below another feature instead of its `index.ts`
- **THEN** dependency-cruiser fails with `no-cross-feature-source-imports`

#### Scenario: Feature imports a sibling barrel
- **WHEN** a feature imports another feature through its `index.ts`
- **THEN** dependency-cruiser passes without `no-cross-feature-source-imports`

#### Scenario: Feature barrel uses a star export
- **WHEN** a feature `index.ts` contains `export *`
- **THEN** ESLint fails with `no-restricted-syntax`

#### Scenario: Feature barrel uses explicit exports
- **WHEN** a feature `index.ts` names each exported symbol
- **THEN** ESLint passes without the barrel boundary diagnostic

### Requirement: Sidecar interaction goes through the contract client
All web-client communication with the sidecar SHALL go through the typed client generated from `@cairn/contract`; hand-rolled fetch or WebSocket message shapes against sidecar endpoints are forbidden by lint.

#### Scenario: Off-contract call
- **WHEN** a web slice constructs a sidecar request without the contract client
- **THEN** lint fails, keeping every wire shape single-sourced
