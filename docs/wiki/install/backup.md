# Back up and restore

[Install overview](../onboarding.md)

Back up the corpus folder on the host with your usual backup tool. Cairn does not automatically back it up. The `cairn backup` command is for older GitHub-backed corpora.

## What to back up

On Windows, `~` means the home folder of the user who installed Cairn. Read corpus paths from the saved config, which names them.

| Back up | Where |
| --- | --- |
| The whole corpus folder on the host, including `_inbox/` and `_knowledge/` | `corpus.authoringRoot` in the machine config. A fresh install saves it at `${XDG_STATE_HOME:-~/.local/state}/cairn/authoring`. |
| Machine config, which includes your saved setup answers | The `cairn` folder in `.config` under `~`, or `XDG_CONFIG_HOME/cairn` if you set it. |
| Corpus config, on the host | The `aidb-corpus` folder in `.config` under `~`, even if you set `XDG_CONFIG_HOME`. |
| Machine credentials and other Cairn state | The `cairn` folder in `.local/state` under `~`, or `XDG_STATE_HOME/cairn` if set. |
| Review database, on the host | `reviewHistory.databasePath` in the machine config. Setup makes it as `cairn/reviews.db` in the `.cache` folder under `~`. |
| Corpus write-lock database | `~/.local/state/cairn/corpus-write-lock.db`, even if you set `XDG_STATE_HOME`. |
| Cloudflare tunnel credentials | The file named by `tunnel.credentialsFile` in the machine config. |
| herdr sessions and history you want to keep | `~/.config/herdr/`, or `XDG_CONFIG_HOME/herdr` if set. |

The list of repositories your agents have worked in is the `.architecture.json` file beside the fleet state file, so the Cairn state row above covers it unless you set `sidecar.fleet.statePath`.

The review history is `reviews.db` in Cairn's cache folder, unless you set `reviewHistory.databasePath`. Back up its `-wal` and `-shm` files with it. Uninstall keeps it, wherever your config or `CAIRN_REVIEW_DB` puts it, as it keeps asks, rulings, tracked work and the other agent records beside them. Both must be full paths, or uninstall stops before it changes anything. It keeps the `.changed-1` copies that a restore left of them, too. A copy of the history that you made in the cache folder goes with that folder, so keep copies elsewhere.

The `.sent-images` folder beside the fleet state file holds the host's copies of chat images, up to 2 GB. Keep its `ask-answers` subfolder with your ask history. It holds up to 1 GiB of answer images. After a restore without those files, the answers are still readable and retries that need the missing images are refused.

Also keep any files you changed outside these folders. Gateway sign-ins can be done again too, but to keep them, save the Docker volumes `teamclaude-data` and `codex-lb-data`. If you attached a SQLite enrichment database, back up the file named by `corpus.databasePath` in the machine config.

These backups hold secrets, so keep them private. Stop Cairn and anything writing through the MCP server before copying files. Otherwise, use a backup tool that takes a consistent snapshot of files and SQLite databases.

## Check the backup

Restore a copy somewhere separate and make sure you can read it: the corpus, a document you wrote recently, and the config and state files above. Also read your backup tool's integrity result, because opening one document doesn't tell you the rest is good.

Keep the original until you've checked that you can recover from the backup.

## Restore

What to do depends on what you lost. In both cases, close your agents first so nothing writes to the corpus while you work.

### The corpus folder is still in place

Put the configs, state, review database and write-lock database back at their original paths, and leave the corpus folder where it is. Anything that held a key or a credential should be readable only by you, as it was. Then run `cairn setup`. It checks each step before it acts, so it leaves what's already in place alone.

If you uninstalled first, you used the [uninstaller](day-two.md#uninstall). It keeps the corpus folder, review history, asks, rulings and tracked work. It deletes the configs, other state, chat and answer images, the GitHub and Linear keys you saved in Settings, the keys of Cairn's GitHub apps and the model gateway sign-ins. Put the configs, state and images back before you run setup, and add the keys and sign-ins again in Settings. If Cairn's cache folder holds a file `kept-by-uninstall.json`, uninstall left it: it names your review history or fleet files that lie at a custom path inside Cairn's folders, and it goes with the first uninstall after they are gone.

### The corpus folder or the whole host is gone

You need the backup of the corpus folder. On a new machine, leave the old configs and state in the backup, because setup makes new ones.

1. On a new machine, [install the host](../onboarding.md#install-in-order). Setup makes an empty corpus. If the whole
   host is gone, keep it off and answer setup's questions as you did on the old host:
   - **Node ID:** the old host's. Setup then uses the old host's Cloudflare tunnel again.
   - **Browser, uplink and relay hostnames:** the old ones. Setup may offer names such as `cairn-2`, because the old ones
     still exist. Type the old ones.
   - **Model gateways:** if they ran on the old host, choose the same ones on this machine, then
     [add their accounts](reference.md#gateway-sign-in) again.
2. Connect the drive with the backup, or copy the backup to this machine.
3. Run this with the path to the backed-up corpus folder (the one containing `_global`):

   ```text
   cairn corpus restore "<folder>"
   ```

   It copies the folder to the corpus path, checks every file in the copy, and prints:

   ```text
   Corpus ready: <corpus folder> (<number> files)
   Next: cairn setup
   ```

   Your backup stays as it is. If the command is interrupted, run it again.
4. Run `cairn setup`.
5. Open **Corpus** in the web app and look for a document you know.
6. If the whole host was gone, the new one doesn't know your other machines yet. On each member, run the install script
   again with `--join <uplink hostname>` and approve its code in the web app, as in the member steps for
   [macOS](macos.md#member) or [Windows](windows.md#member).

A member can't change to a host with another node ID or uplink hostname. If the new host has one,
[uninstall](day-two.md#uninstall) Cairn on the member first, then add it again.

Only the documents come back this way. Sign-ins, Cairn's settings and your agents' history on the old host don't.

If you put the backup back at the corpus path yourself, run the command with that path. It copies nothing and accepts the folder as it is.

The command never replaces documents. If it says the corpus folder already holds documents, move that folder somewhere else and run the command again. Add any documents you want to keep from it afterward. If those are the documents you just restored, run the command with the path of the corpus folder instead.
