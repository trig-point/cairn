# Plain terminals

A plain terminal is your machine's normal shell, in a folder you choose, with your own logins. It is
not an agent: it has no status word and no lane can see or use it through Cairn. You need to be signed in.

## Open one

Open **Menu**, then **Spawn agent**, and choose **Terminal**. Pick a machine and a folder, add a
label if you want one, and press **Open terminal**. It appears under **Terminals** in the rail, and
on a phone under the agent list. If the form says `Update Cairn on <machine>`, update Cairn there.

## Watch it

Press the terminal's row. Its page shows what the shell prints. The shell takes the size of the
page you are looking at: when you open it, turn to it, resize its window, or click or type in it.
While a desktop window holds the shell at its own size, a click or a key does not change it.
A page that is showing a larger size shrinks its text to fit.

If the page says the machine is offline, the last output stays, and it connects again when the
machine is back. `Terminal is gone` means the shell has ended.

## Type and paste

Click in the terminal and type. Paste with Cmd+V on a Mac, with Ctrl+Shift+V on Windows and Linux
(Ctrl+V goes to the shell there), and with the paste command of your phone. Ctrl+Shift+C copies what
you selected. Ctrl+Enter is a normal Enter.

A pasted block runs line by line, so read it before you paste it.

On a phone, tap the terminal to bring up the keyboard. The keys under the terminal give you Enter,
Esc, Tab, Ctrl, the arrows, Ctrl+C, Ctrl+D, Ctrl+U, Ctrl+L, Ctrl+R and others your keyboard lacks.
They stay above the keyboard while it is open.

If the page says `Not sent`, or shows why the text was not taken, check the screen before you type
it again. Cairn never sends it a second time by itself.

## Scroll back

Scroll up with the mouse wheel or trackpad, or swipe down with a finger on a touch screen, to read earlier output, and press **Back to live** to
return.

## Close it

Press **Close** on the terminal's row and confirm. The shell and everything running in it end.
On an agent page, press **Kill** to open the confirmation dialog, then press **Confirm**.
Press **Cancel** or **Escape** to return to the agent without ending it. Killing an agent that runs
inside a plain terminal closes that terminal too, and the dialog says so.

## Two limits

- Another program running as your user on that machine can reach any Herdr pane, this shell
  included, without going through Cairn.
- A terminal opened in a lane's worktree still sends that worktree's Git traffic to the lane relay.
