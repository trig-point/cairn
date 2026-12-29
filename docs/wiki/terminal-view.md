# Terminal frame and history

The terminal on an agent page shows the pane's current screen, drawn at the pane's own size. History
above that screen isn't part of the live stream. You get it by scrolling up with the wheel, or by
swiping down with a finger on a touch screen, and the browser fetches
it then.

## How the frame is sized

The browser draws the frame at the pane's own rows when the machine reports them, and at its
columns once the machine has confirmed them. Otherwise it uses what fits the space on your page.
In Terminal view, your page can ask the pane to resize to fit the visible terminal. Chat keeps
the pane at its current size. When you return to Terminal, its available space determines the
requested size. The input lease decides whether the request takes effect:

- If you hold the lease, your page resizes the pane whenever the space on your page settles at a new
  size.
- If nobody holds it, your page resizes the pane when you open it or come back to it, so the page
  you looked at last wins.
- If someone else holds it, your page leaves the pane alone and scales its text so the pane's grid
  fills your frame.

There is no minimum across viewers: a second page can't shrink the pane unless it's allowed to
resize it under the rules above. When several pages watch the same pane, the sidecar reads frames at
the smallest size any of them asked for, and since each page asks for the pane's own size, that is
normally just the pane's size.

## What history you have

Attaching gives you the current screen and the output that follows it, but no lines above it.

Scroll up and the browser asks the machine for the pane's recent rows, up to 1,000 lines, and puts
them above the screen. A label in the **Agent notices** strip tells you when the
history isn't complete:

- `Older rows not shown`: there's more history than you can see, either because one fetch couldn't
  cover it, the machine couldn't confirm it had everything, or the terminal's buffer is full.
- `Earlier rows unavailable`: the fetch failed, or only the current screen came back.

When the fetched rows and the current screen don't line up, a dim `Some rows may be missing` line
sits between them.

While you're scrolled up, a `Back to live` button takes you back to the live screen.

## When the picture starts over

A busy agent fills the sidecar's frame history every few minutes or sooner. A page that is keeping
up is redrawn in place, with no notice.

A resize, a reattach or a recovery on the sidecar starts the stream over from a fresh copy of the
screen. Most of the time that costs you nothing: a resize or a reattach sends the whole screen again,
and the scrollback is rebuilt from rows already fetched. When the sidecar had to skip output to
catch up, that strip shows `Screen reset`, with `overflow` when you hover it. See
[Pane stream](pane-stream.md) for the frames and states behind this.
