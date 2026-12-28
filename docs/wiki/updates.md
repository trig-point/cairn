# Updates

You update Cairn one computer at a time: the host first (the main computer, which the others
connect to), then each member (the others).

Run `cairn --version` on each computer first and write down what it shows. You need it if you want
to go back.

## Update the host

Follow [Upgrade](install/day-two.md#upgrade): download the new installer, check it, unpack it and
run it. Setup offers your earlier answers.

## Update a member

On a Mac or Windows member, you can do it from the web app. The member's line, at the bottom of the
agent list, has an **Update** button when the member is behind. You can also find it in
**Settings**, under **Fleet settings**.

Click **Update**. The line reads **Updating**, and **Open terminal** shows the installer. If it
asks a question, answer it there. The line reads **Updated** when the member is done.

If there's no button, or it doesn't work, click **Copy update command** and run it in a terminal
on that member. You can also follow [Upgrade](install/day-two.md#upgrade) on it.

## What stops while it runs

- While the host updates, the web app can stop answering briefly, and members reconnect
  afterwards.
- While a member updates, it can drop out of the web app briefly.
- Your agents keep running. The exception is when the update has to restart herdr, the program
  that holds their terminals. Then it stops and says so. Save your agents' work, then run the same
  command again with `--restart-herdr`. That ends their terminals.

When everything is updated, run `cairn setup check` on the host.

## Go back

Move the members back first, then the host. Follow [Rollback](install/reference.md#rollback) with
the version you wrote down. If an update left a Windows host broken, use
[Go back after a Windows host update](install/go-back.md).
