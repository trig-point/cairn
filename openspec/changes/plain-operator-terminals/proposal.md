## Why

Cairn Web can start a coding agent on any fleet machine, but not a normal shell. When the operator needs to run a privileged or interactive command, such as a push that changes a workflow file, `gh`, `aws login` or a quick look at a host, they have to walk to that machine. On Dec 21 the operator asked for a plain terminal on any fleet machine from Cairn Web, including from a phone.

## What Changes

- The operator opens a plain shell on a connected machine from the Spawn form, with a machine, a folder and an optional label. It has the machine's normal user environment, without the Git relay and the `gh` replacement that lanes get.
- The terminal has its own place in the rail and its own page, where the operator watches, types, pastes, resizes, scrolls back and closes it.
- Only a signed-in operator can open, list, watch, type into or close one. A lane gets no message for it, does not see an agent that runs inside it, and cannot reach its pane through Cairn.
- Later, an Operator Ask can carry a command that the operator runs with one click in a terminal that closes itself.

Two limits stay, and the user docs name them. Another program under the same user can reach any Herdr pane without Cairn. A terminal opened in a lane's worktree still sends that worktree's Git traffic to the relay.

Out of scope: terminals for lanes or other people, terminals on machines that are not in the fleet, and running a command without the operator's click.

## Capabilities

### New Capabilities

- `plain-operator-terminals`: who may use a plain terminal, what kind of shell it is, and what the operator can do with it on the page.

### Modified Capabilities

None here. The messages and checks are requirements of `wire-contract` and `session-lease` in `openspec/changes/cross-machine-control-plane`, and each pull request updates the part it changes there.

## Impact

- packages/connector: open, list and close plain terminals in Herdr, checking the pane's identity before every write.
- packages/sidecar: a record of the terminals, the rules that keep everyone but the operator out, and the operator's messages.
- packages/contract: the messages between the browser, the sidecar and the connector.
- apps/web: the Spawn form, the rail and the terminal page.
