# Cairn web conventions

This is the copy-before-coding guide for `apps/web`. It keeps feature lanes aligned in the places
that lint cannot fully describe: state ownership, route behavior, socket lifecycle, query keys, and
user-visible failure states.

## Package and slice boundaries

`apps/web` is a static Vite SPA. Keep route definitions in `src/app`, reusable primitives in
`src/shared`, and product work in `src/features/<slice>`. A feature may own `components`, `hooks`,
`queries`, and `state` directories as needed. Do not create an empty directory just to match the
shape of another slice.

The transport slice is deliberately store-free. PTY bytes travel from WebSocket straight to the
xterm adapter because a byte stream is too frequent for React renders, Query caches, or Zustand
updates. A slice gets a Zustand store only for UI state such as layout, selection, or modal state.
It must not put session data or terminal bytes there. Server state such as agents, sessions, and
leases belongs in TanStack Query.

All sidecar calls and wire messages go through the generated client from `@cairn/contract` once the
package is available. The transport hook owns connection lifecycle only; it does not invent or
parse sidecar message shapes.

## Routes and authentication

`src/app/router.tsx` owns the route tree. Put protected pages below the pathless `_authenticated`
route. Its `beforeLoad` checks the injected auth context's `token` presence before a protected
component renders. Do not put the guard in a component, where the page can flash first.

Token provenance is unruled as of 2026-08-31. Its format, source, exchange, refresh and expiry
behavior, persistence, and missing-token destination belong to question one in the operator packet.
This starter does not create a login route or storage policy. The guard treats only `undefined` as
missing and does not inspect the token's contents.

The measured relay protocol negotiates `herdr-e2ee-v1` as the WebSocket subprotocol. The raw token
does not go in a URL, query string, or `Authorization` header. `useAgentSocket` requests that fixed
marker when the caller supplies an opaque token. The token's wire representation and provenance stay
at the injection point; see question one in the operator packet.

## Socket lifecycle

Use `useAgentSocket` for a sidecar WebSocket. Pass the resolved URL from the config layer and the
current token; do not hard-code hosts or ports in a feature. The hook exposes connection status,
`send`, `close`, and callbacks for open, message, error, close, reconnect attempts, successful
reconnects, exhausted attempts, and constructor failures.

The default reconnect delay is a fixed one second. `open` means only that the transport upgrade
completed. The caller must call `markAuthenticated` after protocol authentication succeeds; only
then does the hook report `authenticated`, reset the reconnect counter, and report a successful
reconnect. An open socket that never becomes authenticated must remain distinguishable from a ready
socket and must be bounded by the caller's reconnect limit. Callers may disable reconnect. Keep PTY
bytes in the message callback and write them to xterm directly. Do not copy every message into
component state, Query, or Zustand.

## Query keys and server state

Each feature owns its query-key factory at `features/<slice>/queries/queryKeys.ts`. Keys are readonly
tuples with a stable feature namespace first, a resource scope second, and identifiers or filter
objects after that. For example, an agents feature uses `['agents']` for its invalidation root,
`['agents', 'list', filters]` for a list, and `['agents', 'detail', agentId]` for one agent.

Use the factory everywhere. Do not inline string keys, reuse a key for different response shapes, or
put UI state in a Query key. Invalidate the narrowest key that represents the changed server state.

## Pending, errors, and honest absence

Every async boundary has an explicit pending and error state. Route loading uses the shared pending
component; the route boundary maps `AuthenticationRequiredError` to safe authentication copy and
maps unknown errors to generic copy; it never renders raw diagnostics. Route errors include a retry
action. Query consumers render their `isPending` and `isError` states directly, with no empty-data
fallback that could look successful.

Feed unavailability is its own state, never an idle agent list. A spawn acknowledgement stays
pending until the state feed confirms readiness. Prompt delivery is confirmed by observing the text
in the pane stream. A stale question answer says that the question changed.

## Static deployment

Task 6.3 must rewrite every application path to `/index.html` with a successful response while
leaving asset paths intact. Without that host-side rewrite, refreshing a deep link returns 404 even
though the client route tree supports it. The static origin is not yet selected, so this starter
carries no host-specific fallback file. Do not add `_redirects` or a server configuration until task
6.3 selects an origin that executes it.

## Externalized configuration guard

Run `pnpm config:guard` before opening a feature PR. It scans source and configuration files,
also new ones not yet in git unless git ignores them, for literal home paths, hostnames, IP
addresses, and key material. Production values belong in the user-owned config module at
`packages/contract/src/config.ts` and `config-schema.ts`.

The guard has a small exact-path allowlist for test fixtures, schema metadata, the pinned CI download,
and lockfile metadata. Every allowlisted path has a validated reason in `scripts/config-guard-allowlist.json`. Run
`node scripts/check-config-guard.mts --prove-red scripts/__config_guard_fixtures__` to verify that its
home-path, hostname, and key-material fixtures still fail the detectors.

## Code and visual style

Use descriptive names, including for loop variables, caught errors, generic parameters, and
coordinates. Single-letter identifiers are not allowed. Use semantic theme tokens from
`src/styles.css`; add a role-named token when a new role is needed, never a color-named token or a
hardcoded color. Keep components minimal and use estate precedent (Radix plus Tailwind) only when a
component decision is load-bearing enough to take to the operator.

Browser configuration comes from the config module. Browser environment access uses Vite's
`import.meta.env`, not `process.env`, and identity-bearing values never receive silent defaults. The
starter entry point accepts an explicitly developer-supplied `VITE_CAIRN_TOKEN` for local rendering;
its absence stays visible as an authentication failure and does not establish production token
provenance, persistence, exchange, refresh, or expiry policy.
