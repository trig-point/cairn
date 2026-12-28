# Changes to this keel

- 2026-12-23 | 5.21 | added | bug | The owner reported messages that stay "sent, not yet received" until a reload.
- 2026-12-23 | 5.22 | added | bug | The same cause has now made six bugs, so the matching is rewritten.
- 2026-12-23 | 5.23, 5.24 | added | split | The approach review of 5.22 found it too large for one pull request.
- 2026-12-23 | 5.22 | dependency | split | It uses the ids of 5.23 and needs the proof of 5.24.
- 2026-12-24 | 5.4 | dependency | missed | It builds on the records that 5.22 rewrites; what it waited for before has merged.
- 2026-12-24 | 5.25 | added | split | The Windows part of 5.4 is a repair of its own, and it is broken today.
- 2026-12-24 | 5.4 | dependency | split | Its longer brief is only recognized after 5.25.
- 2026-12-24 | 5.26 | added | bug | The owner opened a link to a document that waits for approval and got the Docs list.
- 2026-12-24 | 5.27 | added | bug | A host restart took the text of an open waiting document away and lost the reader's place.
- 2026-12-25 | 5.28 | added | bug | An open document was measured at 116 pixels wide on a phone, beside the document list.
- 2026-12-26 | 5.15 | dependency | bug | What it waited for has happened: after an early Stop, the next message went out together with the stopped one.
- 2026-12-27 | 5.29, 5.30 | added | bug | A photo did not reach the message box, and a canceled message went out later.
- 2026-12-27 | 5.31, 5.32 | added | operator | Cancel a waiting message from the chat.
- 2026-12-27 | 5.33, 5.34 | added | bug | A refused message was lost, and text left in the input line went out with the next message.
- 2026-12-27 | 5.15 | dependency | bug | It reads and clears the input line through what 5.34 added.
