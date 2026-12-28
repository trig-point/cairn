# Pane stream

The terminal you watch in the web app is not a terminal. It is a picture of one, rebuilt in
your browser from frames the sidecar sends over its own connection. When
that rebuild goes wrong the app says so, in words like `Reconnecting` and `Disconnected`. This
page explains the words and what each one means for what you are reading.

## The five connection states

One state machine runs the connection for each pane, in
`apps/web/src/features/terminal/state-machine.ts`. The page doesn't name the states. It shows a
short line in the **Agent notices** strip, and nothing at all
while the pane is attached. The strip is to the right of **Kill** in the header, or beside the arrow
while the header is collapsed. On a phone it is the row just above the terminal. Every stream notice
on this page appears in that strip.

```mermaid
stateDiagram-v2
  state "backing-off" as backingOff
  [*] --> connecting
  connecting --> attached: snapshot
  attached --> resyncing: chain broken, resync asked for, or resized
  resyncing --> attached: snapshot
  connecting --> backingOff: socket reconnecting, or attach refused
  attached --> backingOff: socket reconnecting
  resyncing --> backingOff: socket reconnecting, or attach refused
  backingOff --> connecting: socket back
  backingOff --> resyncing: retry
  connecting --> detached: attach refused, retries run out
  resyncing --> detached: attach refused, retries run out
  attached --> detached: detached by you or the sidecar
  detached --> connecting: socket back
```

A closed or failed socket, or a frame too large, moves any state to `detached`. Only an attach the
sidecar refuses with `resync-required` backs off and tries again. Any other error that answers the
attach detaches at once.

| State | Notices strip | What you see | What happens next |
|---|---|---|---|
| `connecting` | `Connecting` | Nothing yet, or the last picture with no updates. An attach request is in flight. | The sidecar answers with a snapshot and you're `attached`. |
| `attached` | nothing | A live terminal. Output arrives as it's produced. | Output keeps flowing. Not every error ends it: a server error that answers some other request is noted and you stay attached. |
| `resyncing` | `Reconnecting` | The last picture, frozen, while a fresh one is fetched. | The app threw away its position and attached again from scratch. That happens when the sidecar asks for it, when a frame breaks the chain, or when the terminal's size changes. A new snapshot puts you back to `attached`. |
| `backing-off` | `Reconnecting` | The last picture, frozen. | Either the socket itself is reconnecting, or the sidecar refused the attach with `resync-required` and the pane is waiting to try again. If the attach is refused again after five retries, the pane lands in `detached`. |
| `detached` | `Disconnected` or a failure message | The last picture, frozen, and a reason. | When the socket comes back, the pane attaches again, unless you detached it, the sidecar detached it, the terminal couldn't be created, or attaches were refused or got no answer until the retries ran out. |

When output was dropped on the way, the strip adds `Some output was dropped`, for example
`Reconnecting · Some output was dropped`. The next snapshot clears it.

On a phone or a narrow window, `resyncing` and `backing-off` show a small caution dot instead of
the word `Reconnecting`; hover it, or use a screen reader, for the word.

When the pane can't get a connection back, the strip shows a failure message with a
**Retry** button instead of the state line. That happens after three failed attempts while
`backing-off`, or when the pane is `detached` with `socket-closed`, `socket-failure`,
`reconnect-disabled` or `reconnect-exhausted`. Click or tap the message to see the reason.

`detached` always carries an exit reason: `requested` when you asked, `server-detached` when the
sidecar closed it, `socket-closed`, `missing-auth`, `disabled`, `socket-failure`,
`reconnect-disabled`, `reconnect-exhausted`, `terminal-creation-failed`, or `frame-too-large`.

## When the terminal connection fails

The terminal shows a short message when the connection fails. Select it to open
the technical details, including any error code and message from the host.

| What you see | What happened |
|---|---|
| Could not connect to the terminal. | The opening message could not be sent. |
| Could not read a terminal message. | A message from the host could not be read. |
| The terminal sent an unexpected reply. | The host's reply did not match the opening message. |
| This app and the terminal use different versions. | The app and host could not agree on a protocol version. |
| The host reported a terminal error. | The host rejected a terminal request or reported a stream error. |
| Could not open the terminal display. | The browser could not create the display. |
| Could not attach to the terminal. | The request to view the pane could not be sent. |
| Could not disconnect from the terminal. | The terminal could not finish disconnecting before trying to recover. |
| Could not resize the terminal. | The resize request could not be sent. |
| Lost connection to the terminal. | The terminal connection failed or the agent's live feed dropped. |
| The terminal is disconnected. | The terminal stream is closed. |
| The terminal cannot reconnect automatically. | Automatic reconnection is disabled. |
| Could not reconnect to the terminal. | The terminal ran out of reconnection attempts. |
| The terminal sent too much data at once. Reload to reconnect. | A screen update exceeded the size limit. |

Changing panes or leaving the terminal can send a final disconnect request for the pane
you left. A failed send in that case does not need your attention.

## Frames, epochs and sequences

Five terms carry the whole model.

- A **full frame** is a complete picture of the pane: everything on the screen, from which
  the terminal can be drawn with no history at all. The field on the wire is a boolean called
  `full`.
- A **diff frame** is the bytes produced since the last frame. It only means something applied on
  top of the frame before it, so order matters.
- An **epoch** is one unbroken run of frames. It changes when the picture has to start over,
  and the message carries why: `resubscribe`, `resize`, `overflow`, or `frame-too-large`.
- A **sequence** is the position of a frame inside its epoch. Frames inside one epoch are
  numbered in order, with no gaps.
- A **resync** is the sidecar telling the browser to throw its position away and attach
  again, because the stream can no longer be continued.

`pane.snapshot` is the frame you get when you attach, and it is always a full frame: the contract
declares `full` on a snapshot as the literal `true`, so a snapshot with anything else fails
validation. `pane.output` can be either. A full output frame is how the sidecar tells a page to
start over in the middle of a stream.

Herdr also repaints a whole screen in the middle of a running stream, several times a minute while
some agents work. A page that has been sent every frame before it, at the same size and with no lost
link between, and with nothing waiting to be sent, gets that repaint as its next frame with `full`
false and `redraw` true: it is drawn over the screen at the frame's size, and nothing is reset. A page
that is behind gets it as a full frame. The sidecar's own history starts at the repaint either way.

When an epoch starts because output was lost, the strip shows `Screen reset`. Hover it for the
reason, `overflow` or `frame-too-large`. A `resubscribe` or `resize` epoch shows nothing, because
it sends the whole screen again and you lose nothing.

The sidecar keeps a bounded history of each pane's frames so that a page attaching later can be
drawn. When it fills, the sidecar reads the screen again. A page that has been sent every frame, at
the same size, gets that screen as the next frame of its current epoch: nothing is reset, and its
scroll position and selected text stay. A page that is behind gets a new epoch with `overflow`.
Output produced between the two readings of the screen is in neither's history.

## What the browser does with a frame

The rules are short (`apps/web/src/features/terminal/reducer.ts`).

- **A frame for a different pane is ignored.**
- **A frame the producer couldn't fit is a failure, not a picture.** Any frame whose epoch
  reason is `frame-too-large` is refused before anything else is read, because it carries no
  screen to reset to. The next section follows that case.
- **A full frame is accepted whole unless its epoch is older than the one on screen.** An
  older epoch is ignored, which is the replay guard: a late baseline can't overwrite a newer
  picture. Anything else replaces the screen and becomes the new position. That covers both the
  snapshot you get on attach and a full `pane.output`.
- **A diff is accepted only at exactly the next sequence in the epoch it was baselined in.**
  Everything else is refused, in two ways. An older epoch, or a sequence at or below the current
  one, is ignored as a replay. A diff at a newer epoch, a diff that skips a sequence, and a diff
  that arrives before any full frame in its epoch are protocol errors.

A sequence gap is one of those protocol errors, and the pane reattaches on every protocol error:
it drops back to `resyncing`, records that output was dropped, and asks for a fresh baseline. So
the skipped bytes are never drawn, and you don't end up reading a picture with a hole in it. You
get the frozen last picture, `Reconnecting · Some output was dropped` in the strip, and then a
new baseline that clears both.

Breaking the chain also forgets the baseline, so a diff that arrives in order after the break is
refused as well. Nothing is painted until a full frame arrives.

The sidecar checks the same thing on its side. Its frame buffer admits a diff only at the next
sequence. When one arrives out of order, the sidecar throws the buffer away, reads the screen
again, and sends a fresh full `pane.output` in a new epoch with the reason `overflow`. The sidecar
only sends `pane.resync-required` when it can't recover the stream itself. So whichever side sees
a gap, the screen starts over instead of drawing across it.

## A frame too large: both sides stop

`pane.resync-required` carries one of four reasons: `slow-consumer`, `history-overflow`,
`stream-closed`, and `frame-too-large`. The first three start a new epoch with reason `resubscribe`,
which tells the browser to attach again. `frame-too-large` names itself instead, and both sides
treat it the same way.

**The sidecar stops.** A full frame bigger than its buffer can never start a chain, so the stream
moves to a failed state rather than retry something that would fail the same way again.

**The browser stops too.** It gets there either from a frame that names the reason, which it
refuses as a failure, or from a `pane.resync-required` that names it. Both move the pane to
`detached`, record `frame-too-large` as both the note and the exit reason, and send no attach.
The other three resync reasons still reattach.

What you see is the last picture, frozen, with `Screen reset` and
`The terminal sent too much data at once. Reload to reconnect.` in the strip. Select that message to see
`A frame was too large to send.` Nothing in the stream
starts the pane again, which is what keeps an oversized frame from driving a loop of attach and
fail. The pane stays detached until the socket itself reconnects and authenticates, and then one
more attach is tried, because `frame-too-large` isn't one of the three reasons that keep a pane
detached across a reconnect. So a frame that stays too large costs one failed attach per
reconnect, not a loop.

## Attaching doesn't need the input lease

Attaching to a pane and reading its output doesn't require the input lease. You can watch a
session another tab is typing into, and that tab losing the lease won't interrupt your view.
See [Session lease](session-lease.md).
