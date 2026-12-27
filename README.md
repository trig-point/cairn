# Cairn

**All your coding agents, on all your computers, on one page.**

![The Cairn agent list with one agent asking a question and one blocked, on several computers. Sample data.](docs/images/agent-list.png)

One of your agents has a question. It's running on the desktop in the other room, you're on the couch, and it's been sitting there since you got up. Open Cairn on your phone, read the question, type your answer, and it goes back to work.

Cairn puts the Claude Code, Codex, Gemini and Muse agents from your Macs and Windows PCs into one list in the browser. They run in [Herdr](https://herdr.dev), a terminal that keeps them going when you close the window. From your phone you can start Claude Code, Codex or Gemini on any of those computers, answer Claude Code and Codex when they ask, or watch any agent's terminal live and type into it when you'd rather do it yourself. An agent can also send you a question with buttons to tap, and you can answer that one with a photo.

Then another agent says it's done. Is it?

![The Cairn work board with tickets in review and waiting for an answer. Sample data.](docs/images/work-board.png)

Connect Linear and GitHub, and the board helps you find out. It shows which tickets are blocked or waiting for you, and which ones have failing checks while no agent is working on them. For an open pull request it can also show the last review, and whether that review was for this code or for last night's. When it can't read a review, it says so. The reviews come from Cairn's own review history, which you still have to set up by hand.

It all runs on your own machines. There's no Cairn cloud: you reach it through your own Cloudflare account, and your agents run on your own accounts.

It's early, and I built it for one person: me. You need a Cloudflare account and a domain, it runs on macOS and Windows, and things still change a lot. [Here's how to install it](#install-cairn). If something breaks or makes no sense, open an issue, and please open one before you send a pull request too.

## Install Cairn

Start with the [install guide](docs/wiki/onboarding.md), or go straight to the page for your machine: [macOS](docs/wiki/install/macos.md) or [Windows](docs/wiki/install/windows.md). To have your own agent follow it with you, use [Install Cairn with an agent](docs/install-with-an-agent.md). [Day two](docs/wiki/install/day-two.md) covers upgrades, uninstall and revocation.

You need a Cloudflare account with a domain. Install the coding agents you want to run. Cairn supports Claude Code, Codex, Gemini (`agy`) and Muse. Setup needs Claude Code, Codex, or both on each machine, and Codex if the host is an Intel Mac. The installer and local corpus don't need a GitHub account.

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
