# Setup questions

[Install overview](../onboarding.md)

What each setup question means. A member gets the host's answers from the host's uplink address, so setup asks only for the member's node ID, which agents run there, the scheduled review repository, and the machine name. A host used only on this computer has no members and no web address, so setup skips the host or member, gateway, domain and sign-in email questions below.

## Where will you use Cairn?

Setup asks `Where will you use Cairn? (1. Only on this computer, 2. With a web address)`. Press Enter for `Only on this computer` on a new setup. This machine becomes the host, and you use Cairn in a browser on this computer only. Setup needs no domain and no Cloudflare account, and it asks no gateway question: agents use the logins on this machine. A phone, a second computer, or a shared model gateway needs a web address, so choose `With a web address` only for that.

On this computer only, setup opens Cairn in your browser when it finishes. If your browser stays closed, setup prints `Run cairn open.`: run it to open Cairn. Run `cairn open` to open it again later. On a first setup, setup also prints `Setup permit for Settings (expires in 5 minutes):` followed by the permit. If Settings asks for a setup permit, enter it within 5 minutes.

## Host or member?

With a web address, you pick one machine to be the host. It runs the server your browser talks to, and it keeps your corpus. Every other machine is a member and joins the host. The host can be macOS or Windows, and you can add as many macOS and Windows members as you like. One fleet is for one person and one corpus.

```mermaid
flowchart TD
  host["Host: run setup"] --> join["It prints its uplink address"]
  join --> member["Member: run setup with --join and that address"]
  member --> admit["Approve the member in the host's web app (fallback: --print-admit-line)"]
  admit --> member
  member --> check["Host: run cairn setup check once every member has joined"]
```

To check one member alone, run `cairn setup check --machine <node ID>` on the host.

## Node ID

The node ID is this machine's permanent name in your fleet. It defaults to the machine's short host name. Use up to 64 letters, digits, dots, dashes and underscores, starting with a letter or digit. You can't change it later, and don't rename the machine afterwards either.

## Claude Code, Codex and Gemini

Setup asks `Use Claude Code here?`, `Use Codex here?` and `Use Gemini here?`. You need at least one. Gemini is Google's `agy` command. If setup can't find an agent, the question says `(not found)` and Enter means no. If the check for `agy` itself fails, it says `(couldn't check)`, and Enter also means no. If you answer yes for a missing Claude Code or Codex, setup lists it as missing and stops until you install it. A missing Gemini stops setup only when it's your only agent. Beside another one, setup says that it continues without Gemini. If none is found and you answer no to all three, setup stops and shows where to get them.

If you answer no to Gemini but `agy` is installed, you can still start Gemini agents on this machine.

## Model gateway

With a web address, on the host, setup asks `Which model gateways (claude, codex, gemini or none)?` for the whole fleet, including agents used only by members. On this computer only, setup asks no gateway question and there is no gateway. Type one or more names. On a new setup, Enter means `none`: agents use the logins on their own machine, and you can [add a gateway later](day-two.md#add-a-model-gateway). Unless you answer `none`, setup then asks `Gateway machine's node ID?`. If you choose a gateway but leave out Claude or Codex, agents of that kind don't start on any machine; setup says so before you confirm. Gemini is for Gemini (`agy`) agents and small apps; when you choose it, setup ends with the command that adds its key. [Model routes](reference.md#member-model-routes) and [Gemini on the gateway](reference.md#gemini-on-the-gateway) have the details.

On a rerun, Enter keeps the installed gateways. If you leave one out, setup says what stops before you confirm. Its container and accounts or keys stay on the gateway machine, and choosing it again brings it back. An answers file that doesn't name `gemini` leaves an installed Gemini in place. Setup can't go back to no gateway at all.

## Cloudflare domain and hostnames

With a web address only, setup asks for the cairn-setup token before the domain and hostname questions, then lists the domains it can see. Type a number or domain name; Enter selects the only domain when there is one. The browser, uplink and relay prompts offer `cairn`, `cairn-uplink` and `cairn-relay` under that domain after checking DNS. Taken names get the next free numbered variant, or no default. Reruns offer your saved names. [Domain and hostnames](cloudflare.md#domain-and-hostnames) covers each one, the naming rules and an example.

The `install` and `agents` parts skip the token and DNS reads. Only plain `cairn setup` and the `connect` part contact Cloudflare. On this computer only, no part contacts Cloudflare.

## Allowed sign-in email

With a web address only: the one email address Cloudflare Access lets into the web app. On this computer only, there is no sign-in email question. You sign in with `cairn open` instead.

## Machine name

The name the web app shows for this machine. It defaults to a name based on the host name, and unlike the node ID, you can change it later with `cairn machine rename <name>`.

## Scheduled review repository

On a member, setup asks `Repository for scheduled reviews (owner/repo, Enter to skip)?`. It names the GitHub repository that scheduled reviews read, the same value as `--scheduled-review-repository` in [install flags](reference.md#install-flags). Press Enter to leave it unset; setup then prints `Scheduled reviews not set up.`

`cairn setup --adopt-connector` skips this question because the adopted connector keeps its existing config. It also drops the field from an `--answers` file and prints `Ignored scheduledReviewRepository; set it with cairn setup --answers <file>.` If the adopted connector has no repository, setup prints `Scheduled reviews not set up; rerun cairn setup to add it.` To set it later:

- Run plain `cairn setup`, answer n at the summary and y at `Change the answers? [Y/n]`, then type the repository.
- Run plain `cairn setup --answers <file>` with `scheduledReviewRepository` in the file's answers.

## Changing an answer

Before it installs anything, setup shows a summary and asks `Continue with host <node ID>? [y/N]`. Answer y to go on.

Setup saves your answers and offers them again on a rerun. To change one, answer n at the summary, then y at `Change the answers? [Y/n]` to go through the questions with your saved answers as defaults. Answer n there to stop without changes.
