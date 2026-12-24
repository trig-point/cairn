# Claude Code transcript fixtures

Redacted excerpts of real Claude Code 2.1.280 to 2.1.285 session files from one Mac, taken on 2026-09-30 for the record mapping in `src/transcript/claude/mapping.ts` (CAI-2175).

Redaction keeps every key and the structural values the mapping reads (`type`, `subtype`, `role`, origin `kind`, `commandMode`, the model, timestamps and built-in tool names). It replaces every id with a fake id that stays consistent inside one file, including ids used as object keys (`wireToolInputs` and `wireIngestContext` are keyed by the record's own redacted tool id). It replaces every other string with `redacted text` and MCP tool names with `mcp__redacted`, and it rewrites object keys that look like paths. The test "the fixtures carry no real-shaped id, in a value or in a key" holds every file to this. It keeps the markers the mapping classifies on: the leading harness tag of a user text, the interrupt marker, and the stored-output wrapper, whose path becomes `${TOOL_RESULTS}` for the test to fill in.

- `suppressed/*.jsonl`: one real record of each kind that must produce no item. `sidechain.jsonl` comes from a `subagents/` file, because main session files no longer hold sidechain records.
- `turn-with-stored-output.jsonl`: one real turn, with parallel tool calls and a Bash result stored under `tool-results`.
- `rewind.jsonl`: a real fork, from the parent through the later prompt.
- `compaction.jsonl`: the records around a real `compact_boundary`.
- `queued-prompt.jsonl`: a real `queued_command` attachment of human origin.
- `queued-pasted-prompt.jsonl`: a human queued attachment captured on 2026-10-05, with neutral text inside the paste wrapper and only fields the parser reads. Paired with the composer's plain-text echo, it reproduces two chat messages before normalization.
- `pasted-prompt-after-blank-lines.jsonl`: a pasted prompt as Claude Code 2.1.357 records it, captured on 2026-12-23, with only the fields the parser reads: two line breaks before the paste wrapper and one after it. Its text and ids are stand-ins (CAI-6811).
- `assistant-text.jsonl`: one real assistant text record. No real session held a message id with two text blocks, so the split-reply test splits this record in two.
- `cairn-session-line.jsonl`: a real first prompt whose text is replaced by `${CAIRN_SESSION_LINE}`, which the tests fill in from `CAIRN_CODEX_SESSION_LINE`. Claude Code sessions never carry that line; only web-spawned Codex threads do.
- `narration-between-tool-calls.jsonl`: one real turn from Claude Code 2.1.309, captured on 2026-10-23, under the `updates` thinking display: an empty thinking record, a thinking record holding the note the terminal prints before a tool call, the Bash call and its result, another empty thinking record and the closing text. The note and reply texts are shortened stand-ins for the originals (CAI-3173).
