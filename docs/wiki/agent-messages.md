# Messages between agents

An agent can send a message to another agent on the same machine or another one, and learn whether
it arrived, with the `cairn agent send` command or the `agent_send` MCP tool. Both send the same
request to the host and follow the same rules.

## Listing agents

Run `cairn agent list` or use `fleet_agents_read` to list the agents visible to your role. The named director
sees the fleet. An orchestrator sees its own lanes, directors, and summaries of other orchestrators.
A lane sees itself. Cairn reports disconnected machines and facts it cannot determine.

## Reading the previous conversation

An agent that took over from another agent can read its direct predecessor's saved conversation, newest part first, with `cairn agent previous-conversation [--cursor <cursor>] [--json]` or the `previous_conversation_read` MCP tool. Neither takes a session, agent name or machine: the host checks the calling pane's live agent and reads only its immediate predecessor up to the handover. Operator-only conversations are refused, and every refusal exits non-zero with its reason. Pass the returned cursor to read older pages until the end is reached.

## Command

Run it in the sending agent's own Herdr pane.

```
cairn agent send <agent> --file <path | -> [--machine <node>] [--question] [--id <uuid>] [--urgent live-fault --reason <one line>]
cairn agent send --parent --file <path | -> [--question] [--id <uuid>] [--urgent live-fault --reason <one line>]
```

`--parent` writes to the agent above you. `--question` marks the message as needing an answer.
`--file -` reads the text from standard input. The command prints the message ID before it sends.

## MCP tool (`agent_send`)

Lanes, orchestrators and the director all see `agent_send`. Pass `text` and either `agent` (with
optional `machine`) or `parent: true`, plus optional `question`, `id`, and
`urgent: { kind: "live-fault", reason: "..." }`. Every send answer carries the message ID, including
one the tool generated.

On a Mac host behind a shared MCP server, the server cannot prove which session is calling. The tool
answers `pane-proof-needed`, tells you to put the message text in a file first, and gives the quoted
`cairn agent send` command to run instead without your message text. It carries a message ID only if
you passed one.

If you may have to repeat a call, pass your own `id`, because an interrupted call shows none.

## The five answers

| Exit | Tool error | It says | What it means | What to do |
|---|---|---|---|---|
| 0 | No | delivered | The message reached the agent. | Nothing. |
| 1 | Yes | refused, nothing typed | Nothing was typed, and the line says why. A message the host gave up on ends here too. | Fix what it says. |
| 2 | Yes | usage / invalid | The command or tool arguments weren't written right. | Fix the arguments. |
| 3 | No | pending | The host has the message and delivers it when it can. | Don't send it again. |
| 4 | Yes | not confirmed | It may or may not have arrived. | To check delivery, repeat the original request with the same text, options and ID. If the ID was used before, by another message or from another pane, send the new text without an ID. |

For pending and not confirmed, the command prints the shell command to repeat, and the tool tells you
to call `agent_send` again with the same `text`, options and `id`. Repeating with the same ID checks
where the message stands without typing it again. If a repeat fails before reaching the host, both
answer not confirmed (exit 4 for the command, error for the tool) because the earlier try may have
typed.

For ordinary terminal messages, "delivered" rests on proof that the message was submitted in Claude
and means the message was typed in Codex, Gemini and Muse.

## Urgent live faults

Use urgency only when something live is broken now. Send it to an orchestrator whose role Cairn can
verify, or to the named director with `--parent` or the director's name. Give a nonblank reason of
up to 200 characters on one line without control characters. If it starts with a dash, use
`--reason="..."`. An orchestrator's urgent message goes to its inbox, where `cairn agent inbox read`
marks it as urgent and shows the reason. A director's urgent message goes to the director's single
inbox, where both `cairn director read` and `cairn agent inbox read` show it and either `ack`
command closes it once.

An urgent message wakes an idle director or orchestrator at once instead of waiting for the ordinary
interval. It never types into a draft, a question or working output, and waits until the recipient is
free. Free text that only begins with `URGENT` stays ordinary.

| Urgent prompt | What happened | What to do |
|---|---|---|
| typed | Cairn typed the prompt. | Nothing. |
| pending | Cairn will type the prompt when the agent can take it, unless the agent reads the message first. | Wait. |
| unconfirmed | The prompt may have been typed. Cairn leaves the message in the inbox. | Leave it there. |

All three prompt states accompany a delivered message. If the send itself comes back pending or not
confirmed, keep the same urgent kind and reason when you repeat the original request to check delivery.

## Who can write to whom

- A lane writes to the agents above it.
- An orchestrator writes to the agents below it, other orchestrators and the director.
- The director writes to anyone.
- Nobody writes to the director's terminal. Use `cairn director post`. An agent directly under the
  director can use `--parent`, which puts the message in the director's inbox.

An agent that you started by hand needs a name in Herdr to write and to be written to. If such an
agent had a name and Herdr drops it, Cairn can't tell that it ever had one.

## While a message waits

The host doesn't type into an input that holds a draft. It waits until the input is free. It gives a
message up after 24 hours, or 10 minutes after the agent is gone, or when the agent's conversation
was cleared. A message to your parent goes to the parent's new conversation instead.

A text can be up to 80,000 bytes. It can't hold tabs or other control characters.
