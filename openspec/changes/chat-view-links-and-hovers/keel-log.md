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
- 2026-12-28 | 4.7, 4.8 | renumbered | operator | They are about the hover cards.
- 2026-12-28 | 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7 | renumbered | operator | They are about what a chat shows and where the reader is.
- 2026-12-28 | 7.1, 7.2, 7.3, 7.4 | renumbered | operator | They are about documents.
- 2026-12-28 | 8.1, 8.2 | renumbered | operator | They are about commands.
- 2026-12-28 | 6.6 | removed | operator | It waits for a trigger, so it stands only in the project Known issues.
- 2026-12-28 | 6.7 | removed | operator | It waits for a trigger, so it stands only in the project Known issues.
- 2026-12-28 | 7.4 | removed | operator | It waits for a trigger, so it stands only in the project Known issues.
- 2026-12-28 | 8.1 | removed | operator | It waits for a trigger, so it stands only in the project Known issues.
- 2026-12-28 | 8.2 | removed | operator | Its ticket was canceled.
- 2026-12-28 | 4.9 | added | operator | The card guessed at a Cairn command instead of knowing it.

Until 2026-12-28 some tasks had other numbers, and the lines above use those: 5.13 is 4.7, 5.20 is 4.8, 5.2 is 6.1, 5.3 is 6.2, 5.5 is 6.3, 5.6 is 6.4, 5.9 is 6.5, 5.14 is 6.6, 5.17 is 6.7, 5.26 is 7.1, 5.27 is 7.2, 5.28 is 7.3, 5.12 is 7.4, 5.7 is 8.1, 5.8 is 8.2.
