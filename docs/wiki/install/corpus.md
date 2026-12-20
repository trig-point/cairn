# Corpus

[Install overview](../onboarding.md)

The corpus is the shared knowledge your agents read and write. It lives in a folder on the host and nowhere else. Cairn doesn't copy it to GitHub or to the members, and it keeps no history of it.

Setup makes the folder on the host and doesn't ask you anything about it. If setup finds something already in that folder that it didn't put there, it stops rather than use it.

Members don't keep a copy. Their agents read and write the corpus through the host, over the same connection the rest of the fleet uses. Member setup reads it once through the host before it finishes.

When the host is down or can't be reached, the members have no corpus until it's back. A member's agents get an error instead of an empty result, such as `host-unreachable` with the host's name, or `host-corpus-restarting` when the member can't reach the host at all. If the web app is still up while the host's connector is down, it shows `host-unreachable` next to each member.

Since the host's folder is the only copy, backing it up is up to you. [Back up and restore](backup.md) says where it is and what else to copy.
