## ADDED Requirements

### Requirement: Muse runs on the machine's own sign-in

Cairn SHALL run Muse only through Muse's own program with the machine's own sign-in, never through the gateway, and SHALL remove API key variables from that program's environment.

#### Scenario: A key is set in the shell

- **WHEN** a Muse lane starts on a machine whose environment holds `META_API_KEY`
- **THEN** the Muse program does not receive it

### Requirement: A Muse row follows its conversation

A Muse row SHALL be bound to a conversation only when the program in its terminal was seen holding it. After a change inside Muse the row SHALL follow or become unbound, never show a wrong one.

#### Scenario: A new conversation in the same pane

- **WHEN** a person starts a new conversation inside Muse
- **THEN** the row shows the new one or none

### Requirement: The page offers Muse

The page SHALL offer Muse in the spawn form and past conversations, and SHALL show a Muse agent's conversation in the chat.

#### Scenario: Opening a Muse agent

- **WHEN** a person opens a Muse agent on the page
- **THEN** the chat shows its conversation
