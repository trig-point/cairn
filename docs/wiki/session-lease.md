# Session lease

Any number of people can watch a session, but only one browser tab types into it at a time. The
input lease decides which. The web app no longer shows the lease: there is no Release button and
no holder label. Typing is enough.

## Typing takes control

Type, send a prompt, answer a question, rename the agent, choose its orchestrator or switch its
permissions, and your tab takes the lease. If another tab held it,
yours takes over silently, and the other tab takes it back the same way when someone types there. Watching never needs the lease, so the
other tab keeps its live view.

If your fleet uses Cloudflare Access, sign in with the email configured for the operator. On a
fleet without Access, sign in with `cairn open` on the host. A lane started by `cairn lane start`
can claim a session nobody holds.

Automation can take a session from you for one message. When an operator's browser view holds the
lease and nothing else does, a prompt sent by automation over a Cloudflare Access service token
with takeover, or a lane report queued for that agent, takes the lease, delivers the message, and
releases the lease straight away. Your next keystroke takes it back. A session held by a lane or a
service connection is never taken this way; the prompt is refused and a report waits.

Lane reports and automated prompts are not typed over your text. While an idle agent's input line
holds a half-typed line or a menu is open, an automated prompt is refused and a lane report waits,
for up to 30 minutes while its sender stays connected. The report arrives once the line is empty, and
you can use the agent in the meantime. If the host stops first, the sender is told that the report
was not sent.

The browser renews the lease while the agent's page is showing and it can reach the host. If the lease runs out, the next thing you
type takes it again. If a send was unconfirmed when the connection dropped, check the terminal or
chat before sending it again.

## When a lease ends

A page you have left keeps the agent for at most a minute, or longer while that agent is restarting.
If `cairn lane stop` reads `Open or restarting in Cairn Web. Retry a minute after that ends.`, do that.

From its own pane, the named director can close an agent under it, started by it, or in its crews
with `director_agent_stop`. Give the agent's exact name and add `machine` if the name is on several
machines. Set `withLanesLeft` to skip the fleet-wide running-lanes check when stopping an
orchestrator you direct. Cairn still needs to read every fleet machine's agent list and the
orchestrator's own parent chain. If the agent leads a crew by name alone, run
`cairn director role set <agent>` before stopping it. Closed agents appear in
**Recently closed**.

When the tool points you to the CLI, run `cairn lane stop <agent> [--machine <node>]` from the
director's pane. Add `--with-lanes-left` to skip the fleet-wide running-lanes check when stopping an
orchestrator you direct. Cairn still needs to read every fleet machine's agent list and the
orchestrator's own parent chain. If Cairn says a close is unconfirmed, check whether the agent is
still listed before trying again.

A lease also ends when its session leaves the feed: the pane closes, the agent is killed, or a new
session replaces it in the same pane, for example after `/clear`. The sidecar releases it and
refuses any claim or renewal on that session afterwards. The lease never moves to the new session on
its own.

## Where the lease still matters

- **Resizing the pane.** The tab that holds the lease can resize the pane. A viewer can also
  request a resize when no tab holds the lease or its status is unknown. See
  [Terminal frame and history](terminal-view.md).
- **Typing across machines.** Every keystroke and prompt carries the lease's epoch, so a tab that
  just lost the lease cannot land a late write. See
  [Typing into a pane](architecture.md#typing-into-a-pane).
