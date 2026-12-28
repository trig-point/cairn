## Why

The operator sees and controls every agent from the web app, and anything that waits on a person has to reach that person. The open work on these pages had tickets but no plan, so the board could not say what comes next or what each ticket waits for.

## What Changes

- An agent's page gets the controls that still need typing in the terminal today: send now or queue, a new conversation, another model.
- The start form offers only what the chosen agent and model accept.
- The fleet's pages use one set of words for an agent and its lanes.
- An ask takes and shows what an answer needs, and an urgent one reaches the operator's phone.

Work that waits for the operator's choice, or for the release of Web V1, stands in `tasks.md` with what it waits for. Nothing here is started by being listed.

Out of scope: the chat itself, the work board and the Architecture page, which have plans of their own.

## Capabilities

### New Capabilities

- `web-fleet-pages`: how the pages show what an agent was asked to do, and how something that waits on a person reaches that person.

### Modified Capabilities

None here. A pull request that changes a message or a check updates the capability that owns it.

## Impact

- apps/web: an agent's page, the start form, Overview, Fleet, Fleet Health, Operator asks and Settings.
- packages/connector, packages/sidecar and packages/contract: the requests behind the new controls, and the messages to a phone.
