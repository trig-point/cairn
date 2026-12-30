Ticket: https://linear.app/<workspace>/issue/CAI-NNNN

<!-- Title: <type>(<optional-scope>): <summary> (CAI-NNNN). Replace the ticket URL above. -->
Describe what changes and why.

<!--
Replace the line below. It goes into the release notes as written: what a user notices, in plain words, no ticket key.
Kinds: new, changed, fixed, action (a step the user has to take after the update). Nothing to notice: Release note: none
Good: Release note: new: The chat shows a waiting message with a Cancel button.
Bad: Release note: fixed: the install watcher runs with Cairn's gh
-->
Release note: <kind>: <text>

Verification:
- Command and observed result. Name anything not run and why.

Validity outcomes:
- No test file changed and no case deleted, or list each test file as kept, rewritten, merged or deleted. Name each kept case's behaviour. For deletions, name the kept replacement and the flip that turns it red. Include coverage before and after for package-wide deletions.
- For sibling consolidation, use one row per removed occurrence: - "old case" deleted; replacement: "kept case"; flip: "remove the durable write". The replacement is a kept title or a test file at head, optionally followed by #case. Quote fields containing semicolons. Use JSON string quoting when the identity contains backticks or quotes.
- Sibling collisions use the package and filename stem, ignoring directories and listed hyphen suffixes. Property companions are a separate collision kind. Carryover also checks deleted peers across directories and kinds. Case recognition uses the shared node:test/vitest finder and its relative-support limits; a carryover source with no recognized cases fails.

Operator check:
- For UI changes: what to open, what to look for, and which machine. Otherwise, not applicable.

Tests:
- A wrapper definition needs its own `Tests:` row: use its literal title or the title parameter's name (for example, `name`); new call sites need rows too.
- The closest test path must exist at base, before this PR.
- Use the exact case title (a string literal’s value, or a template or expression’s source text). Keep punctuation, including backticks and semicolons. When the same title is added in multiple files, prefix it with `path: `.
- None, or one line per new case: case; behaviour; defect class; closest existing test path (or none with a reason); why it falls short; red flip. Include local red and green output. For a new file in `packages/journeys`, name the inventory journey it covers.

Journey:
- For each required journey declaration: `Journey: packages/journeys/test/<file>.test.mts: J-<number>`.
