# Messages between agents

One command sends a message from an agent to another agent, on the same machine or another one, and
says whether it arrived. Run it in the sending agent's own Herdr pane.

```
cairn agent send <agent> --file <path | -> [--machine <node>] [--question] [--id <uuid>]
cairn agent send --parent --file <path | -> [--question] [--id <uuid>]
```

`--parent` writes to the agent above you. `--question` marks the message as needing an answer.
`--file -` reads the text from standard input. The command prints the message ID before it sends.

## The five answers

| Exit | It says | What it means | What to do |
|---|---|---|---|
| 0 | delivered | The message reached the agent. | Nothing. |
| 1 | refused, nothing typed | Nothing was typed, and the line says why. A message the host gave up on ends here too. | Fix what it says. |
| 2 | usage | The command wasn't written right. | Read the usage it prints. |
| 3 | pending | The host has the message and delivers it when it can. | Don't send it again. |
| 4 | not confirmed | It may or may not have arrived. | To check delivery, repeat the original request with the same `--id`. If the ID belongs to another message, send the new text without `--id`. |

For 3 and 4 the line gives a command to repeat when checking delivery. Use the same text and options with the
same ID to check where the message stands without typing it again. If the repeat cannot reach the
host, it exits 4 because the earlier try may have typed.

For Claude, "delivered" rests on proof that the message was submitted. For Codex, Gemini and Muse it
means the message was typed.

## Who can write to whom

- A lane writes to the agents above it.
- An orchestrator writes to the agents below it and to other orchestrators.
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
