# Codex transcript fixtures

Captured on 2026-09-30 from a real `codex app-server` (codex-cli 0.159.0, macOS) in a scratch
`CODEX_HOME`, then redacted: every thread, turn and UUID-shaped item id was replaced consistently
with `00000000-0000-4000-8000-<n>`, every path with `/redacted/...`, and each `processId` with `1000`.

- `web-spawned-thread.jsonl`: one thread started the way a web spawn starts one (`thread/start`,
  then `thread/inject_items` with the "Cairn agent session." developer line), then resumed by
  `codex exec` running one command and one file change while a second app-server polled
  `thread/items/list` newest first every 500 ms. Consecutive identical polls are collapsed. It
  also holds the "not supported yet" answers (`-32601`) for threads with no rollout yet, and a
  `thread/compact/start` that added the `contextCompaction` item.
- `reasoning-thread.json`: the newest page of a `codex exec` thread run at xhigh effort, which
  holds one `reasoning` item.
