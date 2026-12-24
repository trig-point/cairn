# Changes to this keel

- 2026-12-23 | 12.44 | added | operator | He saw every permission prompt of his lanes and asked for it.
- 2026-12-23 | 12.45 | added | review | Found in the review of 12.44; the hooks read only the dispatch roster.
- 2026-12-24 | 12.46 | added | split | The hooks live in agent-config, so 12.45 became two pull requests.
- 2026-12-24 | 9.8 | dependency | other | It waited for the next change to the relaunch, and 9.9 was that change.
- 2026-12-24 | 12.47 | added | other | Lane starts on a busy Mac were refused after two seconds, and the start then worked.
- 2026-12-24 | 12.48 | added | split | 12.39 was too large for one review, so the connector part became its own pull request.
- 2026-12-24 | 12.39 | dependency | split | It needs the connector part, which is now 12.48.
- 2026-12-24 | 12.49 | added | bug | Each new agent on the host took over 1 GB for a search index that it mostly never uses.
- 2026-12-24 | 12.50 | added | bug | On Windows the program behind `cairn lane parent` starts too slowly for the lane hooks that ask it.
- 2026-12-24 | 12.9 | stalled | operator | Stopped by the operator on Dec 12. The board called it ready; the reason is now in waitsFor.
- 2026-12-24 | 12.14 | stalled | other | The change is merged; what is left is a count after two real lanes on the Windows host.
- 2026-12-24 | 12.22 | stalled | other | It starts only if the design check of 12.21 picks the macOS way.
- 2026-12-24 | 12.11, 12.12 | stalled | operator | Checked on the M1 today: both need something only the operator can give, so they are not ready.
- 2026-12-24 | 12.51 | added | split | 12.39 was too large for one review seat, so its wire contract became its own pull request.
- 2026-12-24 | 12.39 | dependency | split | It needs the wire contract, which is now 12.51.
- 2026-12-24 | 12.52 | added | split | 12.6 came to about 1,300 lines in its design, so the connector's part became its own pull request.
- 2026-12-24 | 12.32 | dependency | other | It comes before 12.6, so the upgrade needs no separate list of Codex and Gemini agents.
- 2026-12-24 | 12.6 | dependency | split | It waits for 12.52 and 12.32 and switches everything on in one pull request.
