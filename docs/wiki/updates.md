# Updates

You update Cairn one computer at a time: the host first (the main computer, which the others
connect to), then each member (the others).

If the web app says `Update <member> first`, update that member before the host.

Run `cairn --version` on each computer first and write down what it shows. You need it if you want
to go back.

## Update the host

Follow [Upgrade](install/day-two.md#upgrade): download the new installer, check it, unpack it and
run it. Setup offers your earlier answers.

Before you start, save what you need to go back, because an older version can't read some of the
data a newer one changed. Stop Cairn on the host, then run `cairn host-state save <new folder>` on
Windows, or `cairn tracked-work backup <new folder>` on a Mac, which saves less. Give the full
path of a folder that doesn't exist yet. The Windows folder holds keys.
[Rollback](install/reference.md#rollback) has the steps.

## Update a member

On a Mac or Windows member, you can do it from the web app. When the member is behind, its line at
the bottom of the agent list has an **Update** button. In **Settings**, choose the member under
**Fleet settings** to see it.

Click **Update**. The line reads **Updating**, and **Open terminal** shows the installer. If it
asks a question, answer it there. To be sure the update worked, run `cairn --version` on the member.

If the update hangs, close its terminal, then click **Stop update**. If it fails or there's no
**Update** button, click **Copy update command** and run it in a terminal on that member (on
Windows, PowerShell). If you see neither button,
[upgrade by hand](install/day-two.md#upgrade).

If the line says **A move is running**, the host or the gateways are moving to another computer.
Update once the move is over. `cairn role-move status` on the host shows how far it is.

## What stops while it runs

- While the host updates, the web app can stop answering briefly, and members reconnect
  afterwards.
- While a member updates, it can drop out of the web app briefly.
- Your agents keep running. The exception is when the update has to restart herdr, the program
  that holds their terminals. Then it stops and says so. Save your agents' work first, because the
  next step ends their terminals. If you ran the installer by hand, run the same command again with
  `--restart-herdr` added. If you clicked **Update**, click **Copy update command**, add
  `--restart-herdr` at the end, and run it on that computer in a terminal outside herdr.

To test the agents after updating, run `cairn setup check` on the host to check every machine and
then the web app, `cairn setup check --machine-only` to check every machine with no browser or
question, or `cairn setup check --machine <node ID>` to check one machine alone. Every form starts
the agents on the machines it checks and waits for their answers, and none says whether Cairn's
services run.

## Go back

Move the members back first, then the host. Follow [Rollback](install/reference.md#rollback) with
the version you wrote down. For the host, you also need the folder you saved before the update.
