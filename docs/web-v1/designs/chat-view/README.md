# Chat view reference design

The reference layout for task group 13 of `cross-machine-control-plane` (design decision 28(f)). Drawn by the Astra seat on 2026-09-29 in the approved wireframe language of the Web V1 shell (layout only; `base.css` carries the shared placeholder paint), and chosen by the operator over the Kimi K3 and Fable 5.1 drawings of the same brief.

- `chat.html`: invoice-retry working, Chat side active, Tool calls on, a clipped tool call whose full output scrolls in its own box, the "sent, not yet received" echo and the Working footer. Add `?chat=empty`, `?chat=outdated` or `?chat=unreadable` to the URL for the failure states, each naming the reason and handing off to the terminal.
- `chat-2.html`: the pending question, Tool calls off, and the handoff to the terminal.

Open either file directly in a browser. Sends typed into them are labelled as previews; nothing is sent anywhere.

**One ruling overrides the drawing.** The operator: "similar to a text message, sends should be on one side, recieves on the other". The build aligns the operator's messages and the sent echo to the right and the agent's replies to the left; tool rows sit on the agent's side at the full reading width; session events (start of session, compaction and rewind dividers, the hidden-calls marker) run centred across the full width. Where these files show a single left-aligned column, that rule wins. The requirements are in the `agent-chat-view` capability spec.
