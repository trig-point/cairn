# Changes to this keel

- 2026-12-24 | 2.2 | dependency | split | The automatic way back became its own task, so the alert comes first
- 2026-12-24 | 2.3 | dependency | split | The alert no longer waits for the way back
- 2026-12-24 | 2.4 | dependency | split | The move waits for the alert only
- 2026-12-24 | 2.12 | added | split | The automatic way back, taken out of 2.2
- 2026-12-24 | 2.13 | added | bug | Seen while the go-back page was tried on the Windows test machine
- 2026-12-24 | 7.19 | added | bug | Seen while the go-back page was written; waits for its trigger
- 2026-12-24 | 2.14 | added | bug | The update of the live host stopped while the build was copied
- 2026-12-24 | 2.15 | added | missed | An open ticket of this project that had no row
- 2026-12-24 | 3.10 | added | bug | The check failed on the live host, which starts agents under its own folder
- 2026-12-24 | 2.16 | added | bug | A host deploy with public downloads off ended with a release publication failure
- 2026-12-24 | 5.10 | added | missed | The first real run before the last fleet Mac.
- 2026-12-24 | 5.11 | added | bug | Found while the take-over was built.
- 2026-12-24 | 5.12 | added | bug | Found in the test run of the take-over.
- 2026-12-24 | 5.3 | dependency | other | It now also needs 5.10, the first real run; its waiting reason is now in waitsFor.
- 2026-12-24 | 3.7 | stalled | other | The check has run on the live host, so the task is ticked and waits for nothing.
- 2026-12-24 | 2.15, 2.13 | stalled | other | What each waits for is now in waitsFor.
- 2026-12-24 | 6.12 | stalled | other | Unticked: built, and waits for one run through the installed CLI. The reason is now in waitsFor.
- 2026-12-24 | 7.7, 8.7 | stalled | other | What each waits for is now in waitsFor.
