# Cairn

Install Cairn on one Mac or Windows PC and start or control coding agents from your phone browser. You can connect other computers and share the same knowledge corpus.

## Install Cairn

Start with the [install guide](docs/wiki/onboarding.md), or go straight to the page for your machine: [macOS](docs/wiki/install/macos.md) or [Windows](docs/wiki/install/windows.md). To have your own agent follow it with you, use [Install Cairn with an agent](docs/install-with-an-agent.md). [Day two](docs/wiki/install/day-two.md) covers upgrades, uninstall and revocation.

You need a Cloudflare account with a domain. Install the coding agents you want to run. Cairn supports Claude Code, Codex, Gemini (`agy`) and Muse. Setup needs Claude Code, Codex, or both on each machine. The installer and local corpus don't need a GitHub account.

## What runs where

Your browser reaches the host through Cloudflare Access. The host stores the corpus in a local folder, and that is the only copy, so [back it up](docs/wiki/install/backup.md). If you add member machines, they read and write the corpus through their Cairn connection to the host. Keep the host awake when you want to connect.

```mermaid
flowchart LR
  browser[Phone or computer browser] -- "Cloudflare Access" --> sidecar
  subgraph host[Host]
    sidecar[Cairn sidecar]
    hconn[Connector, herdr and agents]
    corpus[(Local corpus folder)]
  end
  subgraph member[Optional member]
    mconn[Connector, herdr and agents]
  end
  hconn --> sidecar
  mconn -- "Cairn connection" --> sidecar
  hconn -- "Corpus reads and writes" --> corpus
  sidecar -- "Web corpus reader" --> corpus
```

The [architecture page](docs/wiki/architecture.md) goes further into the packages and protocols.

## Developer setup

This is the official Cairn repository, trig-point/cairn.

- The spec is in `openspec/changes/cross-machine-control-plane/`: proposal, design, capability specs and task graph. Where the corpus lives is set by `openspec/changes/host-local-corpus-and-split-setup/`, which wins where the two disagree.
- Agent instructions are in `AGENTS.md`.
- The [wiki](docs/wiki/README.md) explains what the web UI shows, starting with [questions the UI raises](docs/wiki/README.md#questions-the-ui-raises).

## Prerequisites

Install these before you clone or run Cairn for development. For a standard install, follow the [installer prerequisites](docs/wiki/onboarding.md#before-you-start).

- Git, current release.
- Node `22.23.4`, which `.nvmrc` pins.
- pnpm `11.2.2`, through Corepack.
- Herdr `0.9.5`.
- cloudflared `2026.12.2`.
- Claude Code (`claude`), Codex (`codex`) or both, current release, on every machine that runs agents.
- Docker on the gateway machine, if you use one.

## Run it locally

This is a pnpm workspace. The web app imports the contract package's built output, so build once before the first dev run.

```bash
pnpm install
pnpm build
VITE_CAIRN_TOKEN=dev-token pnpm dev    # web app on http://localhost:5173
pnpm storybook                          # stories on http://localhost:6006
```

`VITE_CAIRN_TOKEN` is read only by the dev server. A running fleet signs you in through Cloudflare Access.

## License

[AGPL-3.0-only](LICENSE).
