# Architecture

This page shows how the parts talk to each other. For who owns what, what is live in the current
release, and what is waiting to be deleted, [the architecture map](../ARCHITECTURE.md) is the
canonical source; when the two disagree, that page and the code win.

Cairn is one server, the sidecar, running on a host machine, plus a connector on every machine
that runs agents. The browser only ever talks to the sidecar, and each connector talks to the
herdr beside it. Anything that changes a pane goes through that machine's connector, even on the
host. The sidecar does read the host's herdr directly, for that machine's agent list and to check
that input arrived (`packages/sidecar/src/compose.ts`).

```mermaid
flowchart LR
  browser[Browser: apps/web] -- "/ws" --> sidecar
  subgraph host[Host machine]
    sidecar[Sidecar]
    hconn[Connector]
    hherdr[herdr]
    hconn --> hherdr
    sidecar -. "reads" .-> hherdr
  end
  subgraph member[Member machine]
    mconn[Connector]
    mherdr[herdr]
    mconn --> mherdr
  end
  hconn -- "uplink" --> sidecar
  mconn -- "uplink" --> sidecar
```

Connectors dial the sidecar, never the other way round (`packages/connector/src/connector.ts`).

## Packages

Packages under `apps/` and `packages/` (`pnpm-workspace.yaml`).

| Package | What it is |
|---|---|
| `apps/web` | The browser app. Static files only, served by the sidecar (`packages/sidecar/src/static-web.ts`). |
| `packages/contract` | Every wire shape: the browser message table, the connector leg, the config schema. |
| `packages/sidecar` | The one server. Browsers on one port, connectors on another. |
| `packages/connector` | The per-machine process. Runs the sidecar's actions against local herdr (`src/bin.ts`). |
| `packages/herdr-client` | The client for herdr's Unix socket. |
| `packages/host-service` | Runs each Cairn process under launchd, Task Scheduler or systemd (`src/service.ts`). |
| `packages/cli` | The `cairn` command: setup, install, admit, revoke, lane (`start`, `starts`, `resume`, `recent`, `reopen`, `templates`, `parent`, `set-parent`, `set-ticket`), ask, answer, director, ruling, usage, profile, tracked-work, keel, corpus, backup, settings, mcp, machine, sign-herdr, model-gateway, review-request, review-panel, review-repair, bot-round-sweep, `agent report`, uninstall (`src/cli-main.ts`, with `agent report` in `src/bin.ts`). `cairn --help` prints the full list. |
| `packages/model-relay` | Optional host process that pairs connectors with the model gateway machine. |
| `packages/notify` | Optional host worker that turns webhooks into ntfy notifications. |
| `packages/movement` | `cairn-move`: moves a Claude Code session between machines. Run by hand. |
| `packages/agent-environment` | Checks that a machine can launch at least one of `claude` or `codex`. |
| `packages/fleet-settings` | Parses and merges the fleet's model defaults. |
| `packages/core` | Corpus document basics: parsers, wikilinks, BM25, the write lock. |
| `packages/corpus-core` | The corpus engine: read, search, stage, write guard, inbox, publication. |
| `packages/mcp` | The corpus MCP server agents use (`src/server.ts`). |
| `packages/readiness`, `packages/review-store`, `packages/critic-harness` | Review tooling: evidence packets, the history of PR reviews and approach checks, and the review panel's critic runner. |
| `packages/journeys` | Black-box end-to-end tests. |

## Three protocols

| Leg | Defined in | Version |
|---|---|---|
| Browser to sidecar | `packages/contract/src/message-table.ts` | Negotiated, 58 to 60 |
| Sidecar to connector | `packages/contract/src/fleet/uplink-wire.ts` | 58 through 61 |
| Connector to herdr | herdr's daemon protocol | 20 |

The browser and herdr versions live in `packages/contract/src/protocol.ts`. The browser table
generates the types and Zod validators in `packages/contract/src/generated/`,
and `check:generated` fails if they drift. The connector leg is written by hand.

A connector speaks only its own version, 61 today, and the host sidecar accepts 58 through 61
(`CONNECTOR_PROTOCOL_VERSION` and `CONNECTOR_PROTOCOL_VERSION_MIN` in `uplink-wire.ts`). The comments
beside those constants say what each version added. For example, version 27 added the spawn relay
behind `cairn lane start`, and version 55 carries a managed
lane's ticket. The host omits fields added after the member's version from each reply.
Upgrade the host first. After that, upgrade the members in any order. The host refuses a connector
whose protocol is newer than the host accepts.
Roll back the members before the host.

## The main flows

Browser messages are in `packages/contract/src/message-table.ts`, connector actions in
`packages/contract/src/fleet/uplink-wire.ts`.

### Spawning an agent on another machine

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Sidecar
  participant C as Connector (target)
  participant H as herdr (target)
  B->>S: agent.spawn (nodeId, kind, workingDirectory, model)
  S->>C: workspace.create
  C->>H: workspace.create
  S->>C: pane.readiness, until a shell sits alone
  S->>C: agent.start
  C->>H: agent.start (with model and effort flags)
  S-->>B: agent.spawn.delivered
  Note over S: waits for the agent on the feed
  S-->>B: agent.spawned, or agent.spawn.pending
```

The sidecar side is `packages/sidecar/src/spawn/`, and the connector side is `executeAgentStart`
in `packages/connector/src/actions/executor.ts`, with flags from `launch-flags.ts` beside it.

The sidecar also watches a start that stays stuck: after 2 minutes (5 minutes when writing) it
posts a start-up ask for the operator and reads the screen again while the ask is open. It
withdraws the ask when the question is answered in the terminal, the agent is ready, or it is
gone, and a different question closes the card and opens a new one. The operator can dismiss an
ask without stopping the agent. A dismissal whose card held no known question stays until a
known question can be read, because unrecognised screens alone do not end it.

### Starting a lane from the command line

`cairn lane start` does the same spawn from a terminal on any fleet machine, then hands the new
agent its brief.

```mermaid
sequenceDiagram
  participant L as cairn lane start
  participant CC as Connector (caller)
  participant S as Sidecar
  participant TC as Connector (target)
  L->>CC: spawn request and brief, over a local socket
  CC->>S: connector.agent.spawn
  S->>TC: workspace.create, pane.readiness, agent.start
  Note over S: waits for the agent to sit idle, then takes the lease
  S->>TC: the brief, as a prompt
  S-->>CC: connector.agent.spawn.reply
  CC-->>L: started, or why not
```

The local socket only answers a client that proves it can read the connector's credential
(`packages/connector/src/spawn-relay.ts`). The sidecar side is
`packages/sidecar/src/spawn-relay.ts`. Run from an orchestrator's pane, or from a lane under an
orchestrator on the same machine, and the new agent is grouped under that orchestrator. If the
lane's orchestrator is on another machine, the command refuses with `parent-unconfirmed`
(`packages/cli/src/lane-start.ts`). `--parent` picks a different parent, looked up on the calling
machine and then on the `--machine` target, or the sidecar refuses with `parent-not-found`. The
reply is `started`, `started-not-delivered` (the agent is up but the brief never went),
`delivery-unconfirmed`, or `refused` with a code. `--ticket` and `--managed` start a ticketed lane;
see [Managed lanes](features.md#managed-lanes).

### Typing into a pane

Every keystroke carries the lease epoch, and the message names a session or an agent, never a
pane.

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Sidecar
  participant C as Connector (target)
  participant H as herdr (target)
  B->>S: session.input (text) or session.keys (other keys)
  Note over S: checks the lease, finds the pane in the feed
  S->>C: pane.input or pane.keys, with the machine's fence
  Note over C: refuses a fence older than the newest it has seen
  C->>H: pane.send_text or pane.send_keys
  C-->>S: connector.action.reply
  S-->>B: input.accepted or keys.accepted, or error
```

A fence is a counter the sidecar keeps for each machine. It goes up when the machine's
credential rotates, when a new connector link is admitted, when too many writes are
unanswered or one stays unanswered for a minute, and when the sidecar rechecks an ended launch. A lease grant, move, release or expiry raises it only if an unanswered write depends
on that lease. A renewal doesn't raise it. That way someone who just lost the lease can't land
a late write (`packages/sidecar/src/connector-uplink/machine-authority.ts`,
`packages/connector/src/actions/fence.ts`). The browser side is `sendKeys` in
`apps/web/src/features/transport/useLiveFleetSource.ts`, and the sidecar side is
`packages/sidecar/src/input/`. See [session-lease.md](session-lease.md) for the lease itself.

### Sending a prompt

A prompt needs the lease too, so `session.prompt` carries the epoch just like a keystroke. It's a
different action from typing, though: the connector hands herdr the whole text at once.

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Sidecar
  participant C as Connector (target)
  participant H as herdr (target)
  B->>S: session.prompt
  S->>C: agent.prompt
  C->>H: agent.prompt
  C-->>S: connector.action.reply
  S-->>B: prompt.delivered
  Note over S: watches for up to 5 s: agent turns to working, or text appears in the pane
  S-->>B: prompt.accepted, or prompt.pending
```

The watch is `#deliverPrompt` in `packages/sidecar/src/input/index.ts`, and the 5 second default is
`input.deliveryTimeoutMilliseconds` (`packages/contract/src/install-config.ts`). Pending only
means the agent wasn't seen starting in time. It may still start.

### Reading the corpus

The corpus stays in a folder on the host, configured by `corpus.authoringRoot`. Members keep no
copy and read through the host over the existing Cairn connection. Agent MCP servers on the host
forward reads to the host connector's local socket too, where `relayCorpusRead` answers directly
through its own `CorpusReader` without the sidecar; only the reader and publisher helpers read the
folder locally (`resolveReadRoot` in `packages/mcp/src/read-root.ts`). See
[corpus setup](install/corpus.md) for availability and backup.

```mermaid
sequenceDiagram
  participant M as MCP server (member)
  participant MC as Connector (member)
  participant S as Sidecar (host)
  participant HC as Connector (host)
  participant R as MCP read helper (host)
  participant F as Corpus folder (host)
  M->>MC: connector.corpus.read, over a local socket
  MC->>S: connector.corpus.read
  S->>HC: connector.corpus.serve
  HC->>R: MCP tool call, over stdio
  R->>F: read or search
  F-->>R: content
  R-->>HC: tool result
  HC-->>S: connector.corpus.serve.reply
  S-->>MC: connector.corpus.read.reply
  MC-->>M: result
```

Agent MCP servers on both host and members forward the read tools listed in `CORPUS_READ_TOOL_NAMES`
(`packages/contract/src/corpus-mcp-tools.ts`) through `createForwardRead`
(`packages/mcp/src/forward/forward-read.ts`), except `aidb_conventions`, which they answer themselves. The sidecar's `CorpusReadRouter` routes member reads to the
host connector (`packages/sidecar/src/corpus-read/index.ts`), while host agent reads go straight from
the host connector's local relay socket to its reader (`relayCorpusRead` in `packages/connector/src/connector.ts`). The connector keeps one MCP read
helper running and reuses it across calls (`CorpusReader` in `packages/connector/src/corpus/reader.ts`).
A missing host connection returns `host-unreachable`; a reader restarting returns
`host-corpus-restarting`. Older connector protocols receive `host-corpus-restarting` for an
unreachable host too (`relayCorpusRead` in `packages/sidecar/src/connector-uplink/server.ts`).

The browser uses a separate read path: browser to sidecar to the same host folder.
`createConfiguredCorpusReader` in `packages/sidecar/src/corpus/index.ts` combines
`HostFolderCorpusReader` (`packages/sidecar/src/corpus/folder.ts`) for documents and status with
`LocalCorpusReader` for listings. Neither path fetches a Git repository or reads a member snapshot.

### Writing to the corpus from another machine

One machine holds the corpus, set by `corpus.canonicalNodeId` in the config. Agents everywhere
else write to it through their own connector and the sidecar.

```mermaid
sequenceDiagram
  participant M as MCP server (member)
  participant MC as Connector (member)
  participant S as Sidecar
  participant CC as Connector (canonical)
  participant P as MCP publisher (canonical)
  M->>MC: write, over a local socket
  MC->>S: connector.corpus.write
  S->>CC: corpus.write
  CC->>P: the same MCP tool call
  Note over P: write guard, then published live or staged into _inbox/, as the corpus policy says (handoffs publish live, knowledge writes go to _knowledge/)
  P-->>CC: result
  CC-->>S: connector.action.reply
  S-->>MC: connector.corpus.write.reply
  MC-->>M: result
```

The write relay forwards `aidb_write`, `aidb_update`, `create_handoff`, `aidb_propose_topic`,
`knowledge_record` and `knowledge_name_topic`
(`packages/mcp/src/forward/forward-write.ts`). The canonical connector runs
the write by starting the installed MCP server as a child process
(`packages/connector/src/corpus/publisher.ts`), and a staged document goes live later through the
`corpus.promote` action. Document content enters through the Cairn MCP.

## The sidecar's modules

`packages/sidecar/src/compose.ts` wires everything together. `bin.ts` starts it, and `sidecar.ts`
serves `/healthz`, `/ws`, `/lane-counts`, `/fleet-occupancy` and the web build, plus the HTTP routes named below. The rest:

- `access`, `auth.ts`: Cloudflare Access and token checks on the browser socket.
- `agent-profile.ts`: agent profiles at `/cairn/profile`, and their publish approval.
- `credential-vault.ts`: the host's stored credentials, in the macOS Keychain or a Windows DPAPI file.
- `operator-asks.ts`, `operator-ask-delivery.ts`, `operator-rulings*.ts`: operator asks, answers,
  the director designation and rulings. See [Operator asks](features.md#operator-asks-and-answers).
- `director-inbox.ts`: the director's inbox, read with `cairn director`.
- `director-startup-asks.ts`: the named director's read of the open start-up asks.
- `director-gateway.ts`: the director's list, rename, on and off of the gateway's endpoints.
- `operator-review-round.ts`: the review-round checkpoint on an operator ask.
- `answer`: reads an agent's visible question from its pane.
- `attach`: pane streaming. See [pane-stream.md](pane-stream.md).
- `connector-uplink`: the port connectors dial. Machine registry, fences, revocation.
- `corpus`, `corpus-read`, `corpus-inbox`, `corpus-approval`, `corpus-publication`, `corpus-write`:
  the host-folder browser reader, member MCP read relay, inbox, approvals, publication report and
  writes.
- `daemon`: the sidecar's own herdr client, for reading the host's panes.
- `directory`, `session-list`: folders and past conversations, for spawn.
- `feed`: turns herdr's pane states into `agent.state`. See [agent-states.md](agent-states.md).
- `fleet-health.ts`: the Fleet Health page's service readings.
- `forget`, `kill`, `rename`, `restart`, `spawn`: agent lifecycle.
- `architecture-repositories.ts`: the repositories the fleet has worked in (`/api/architecture/repositories`).
- `architecture-maps.ts`, `architecture-map-route.ts`: the stored map of each of those repositories (`/api/architecture/map`).
- `lane-templates.ts`, `recent-lanes.ts`: saved lane templates (`/api/lanes/templates`) and recently closed lanes (`/api/lanes/recent`).
- `gateway-keys`, `fleet-model-gateway.ts`, `fleet-defaults.ts`: model gateway keys and fleet
  model defaults.
- `handshake`: the opening `hello` and version negotiation.
- `harness-status.ts`: each machine's harness version against the host's.
- `spawn-relay.ts`: spawns for `cairn lane start`.
- `input`: keystrokes and prompts.
- `lease`: who may type. See [session-lease.md](session-lease.md).
- `pane-recent`: a pane's recent rows.
- `rail-groups.ts`: the fleet rail's named groups, stored on the host.
- `parent`: setting a lane's parent after it started (`cairn lane set-parent`). `cairn lane parent` prints who the agent in this pane is under now.
- `ticket`: changing the ticket a running lane shows on in Tracked Work (`cairn lane set-ticket`).
- `resize`: pane sizing. See [terminal-view.md](terminal-view.md).
- `router`: sends each browser message to the right module.
- `sender-identity.ts`: who sent each prompt, for the chat view's sender labels.
- `sent-images.ts`, `sent-image-route.ts`: the host's copy of each image the operator sends
  (`/api/sent-images/<image ID>`).
- `tracked-work-*.ts`: the Tracked Work page, its Linear and GitHub reads, and lane claims. See
  [Tracked work states](tracked-work-states.md).
- `transcript`: transcript reads for the chat view.
- `webhooks.ts`, `webhook-*.ts`, `linear-webhook.ts`, `github-*.ts`: incoming webhooks and the GitHub
  and Linear settings (`/settings/github-access`, `/settings/linear-connections`).

## The web app

Features live in `apps/web/src/features`, one directory per screen or action (`agent`, `chat`,
`corpus`, `fleet`, `spawn`, `terminal`, `transport` and so on). Shared model code is in
`apps/web/src/shared`, routes and layout in `apps/web/src/app`. CI fails the build if it contains
a server (`scripts/assert-web-static-build.mts`) or breaks an import boundary
(`scripts/check-web-boundary-fixtures.mts`).
