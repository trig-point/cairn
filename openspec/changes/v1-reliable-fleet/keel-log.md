# Changes to this keel

- 2026-12-25 | 2.7 | added | split | The private workflows give up the cloud choice first; they are another repository and so another pull request
- 2026-12-25 | 2.3 | dependency | split | The private workflows still call the code that this task deletes, so 2.7 goes first
- 2026-12-27 | 6.2, 6.3 | added | missed | Each agent on the host holds its own search model today, up to 2.5 GB per agent
- 2026-12-27 | 4.3 | dependency | missed | The release waits for the smaller tool server
- 2026-12-28 | 6.2 | dependency | split | The two work board tickets it waited for are merged; it follows 6.4.
- 2026-12-28 | 6.4 | added | split | First part of 6.2, small enough for a pull request of its own.
- 2026-12-28 | 6.5, 6.6, 6.7 | added | split | The shared process has to be dependable before every agent on the host reads through it; three pull requests.
- 2026-12-28 | 6.2 | dependency | split | It follows the three new tasks.
- 2026-12-28 | 6.8 | added | split | The last part of 6.2 that had no row of its own
