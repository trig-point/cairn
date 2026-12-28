## ADDED Requirements

### Requirement: Muse takes the way of the other kinds

Cairn SHALL start, place, resume and show a Muse agent through the same code paths as Gemini, Codex and Claude. A path of its own SHALL exist only where Muse forces a proven difference.

#### Scenario: Cairn chooses the machine

- **WHEN** a person starts a Muse lane without naming a machine
- **THEN** Cairn places it the way it places a Gemini lane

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
