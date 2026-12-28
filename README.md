# Tidewaiter

**All your coding agents, on all your computers, on one page.**

![The Tidewaiter agent list with one agent asking a question and one blocked, on several computers. Sample data.](docs/images/agent-list.png)

One of your agents has a question. It's running on the desktop in the other room, you're on the couch, and it's been sitting there since you got up. Open Tidewaiter on your phone, read the question, type your answer, and it goes back to work.

Tidewaiter puts the Claude Code, Codex, Gemini and Muse agents from your Macs and Windows PCs into one list in the browser. They run in [Herdr](https://herdr.dev), a terminal that keeps them going when you close the window. From your phone you can start Claude Code, Codex or Gemini on any of those computers, answer Claude Code and Codex when they ask, or watch any agent's terminal live and type into it when you'd rather do it yourself. An agent can also send you a question with buttons to tap, and you can answer that one with a photo.

Then another agent says it's done. Is it?

![The Tidewaiter work board with tickets in review and waiting for an answer. Sample data.](docs/images/work-board.png)

That's what the Readiness Ledger is for. For each thing your app should do, it says what was checked, how and when. If nothing was checked, it says that too, and the work behind it waits. Connect Linear and GitHub, and the board shows which tickets are blocked or waiting for you, and which ones have failing checks while no agent is working on them.

You can hand over bigger things too. Say what you want, and an agent turns it into a plan and small tickets in your Linear. Several agents build them at the same time, each in its own copy of the code, and when something is unclear they ask you.

Every pull request gets read by models from the companies you have a plan with, on your own computer. They vote. What they find gets repaired and checked again, and the agent that wrote the change never reviews it. If you only have a plan with one company, one of its models checks what another one built, and Tidewaiter tells you to add a second company when you can.

It all runs on your own machines, with your own accounts. There's no Tidewaiter cloud. One computer and one Claude, Codex or Gemini account are enough to start. An old Mac or Windows laptop in a drawer can run agents too. For your phone or a second computer you also need a Cloudflare account and a domain.

I built it for one person: me. It runs on macOS and Windows. [Here's how to install it](#install-tidewaiter). If something breaks or makes no sense, open an issue, and please open one before you send a pull request too.

## Install Tidewaiter

Start with the [install guide](docs/wiki/onboarding.md), or go straight to the page for your machine: [macOS](docs/wiki/install/macos.md) or [Windows](docs/wiki/install/windows.md). To have your own agent follow it with you, use [Install Tidewaiter with an agent](docs/install-with-an-agent.md). [Day two](docs/wiki/install/day-two.md) covers upgrades, uninstall and revocation.

Install the coding agents you want to run. Tidewaiter supports Claude Code, Codex, Gemini (`agy`) and Muse. Setup needs one of Claude Code, Codex or Gemini on each machine, and Codex if the host is an Intel Mac. The installer and local corpus don't need a GitHub account. For your phone or a second computer you need a Cloudflare account with a domain.

## What runs where

On the host itself you open the page directly. From your phone or another computer, your browser reaches it through Cloudflare Access. The host stores the corpus in a local folder, and that is the only copy, so [back it up](docs/wiki/install/backup.md). If you add member machines, they read and write the corpus through their Tidewaiter connection to the host. Keep the host awake when you want to connect.

```mermaid
flowchart LR
  browser[Phone or computer browser] -- "Cloudflare Access" --> sidecar
  subgraph host[Host]
    sidecar[Tidewaiter sidecar]
    hconn[Connector, herdr and agents]
    corpus[(Local corpus folder)]
  end
  subgraph member[Optional member]
    mconn[Connector, herdr and agents]
  end
  hconn --> sidecar
  mconn -- "Tidewaiter connection" --> sidecar
  hconn -- "Corpus reads and writes" --> corpus
  sidecar -- "Web corpus reader" --> corpus
```

The [architecture page](docs/wiki/architecture.md) goes further into the packages and protocols.

## Developer setup

This is the official Tidewaiter repository, trig-point/cairn.

- The spec is in `openspec/changes/cross-machine-control-plane/`: proposal, design, capability specs and task graph. Where the corpus lives is set by `openspec/changes/host-local-corpus-and-split-setup/`, which wins where the two disagree.
- Agent instructions are in `AGENTS.md`.
- The [wiki](docs/wiki/README.md) explains what the web UI shows, starting with [questions the UI raises](docs/wiki/README.md#questions-the-ui-raises).

## Prerequisites

Install these before you clone or run Tidewaiter for development. For a standard install, follow the [installer prerequisites](docs/wiki/onboarding.md#before-you-start).

- Git, current release.
- Node `22.23.4`, which `.nvmrc` pins.
- pnpm `11.2.2`, through Corepack.
- Herdr `0.9.5`.
- cloudflared `2026.12.2`.
- At least one of Claude Code (`claude`), Codex (`codex`) or Gemini (`agy`), current release, on every machine that runs agents.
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
