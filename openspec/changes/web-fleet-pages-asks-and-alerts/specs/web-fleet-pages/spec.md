## ADDED Requirements

### Requirement: A control shows only what the agent has reported

A control on an agent's page SHALL show its change as pending until the agent itself reports it. A request that the agent's program does not support SHALL be refused by name, and nothing SHALL be typed into its terminal.

#### Scenario: A new conversation that the agent has not reported

- **WHEN** the operator confirms a new conversation and the agent has not reported one yet
- **THEN** the page keeps the old conversation and says that the change is pending

### Requirement: Something that waits on a person reaches that person once

An urgent ask SHALL send one message to the operator's own channel, with its title and a link and nothing else from it. A restart or a retry SHALL NOT send a second one. A message that could not be sent SHALL be shown with its reason.

#### Scenario: The host restarts while a message is being sent

- **WHEN** the host restarts after an urgent ask was posted
- **THEN** the operator gets one message for that ask, or the page says why none was sent
