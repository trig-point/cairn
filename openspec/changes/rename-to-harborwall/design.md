## Context

An agent runs in a pane of Herdr, and Herdr's service holds its folder paths. Many files hold full paths into Cairn's folders, and about 45 source files refuse a link in place of a folder on purpose. The approach was checked by several models in two rounds before a ticket was filed (CAI-7431).

## Decisions

- **No update moves anything.** Moving folders ends every agent, and today's update refuses to replace a service that its new plan does not name. So a computer keeps its names, and only a fresh install changes them.
- **One set per computer, decided once.** The installer decides before it writes. If it finds something of Cairn that it cannot read, or both sets, it stops and names them.
- **Names between machines stay.** Protocol names, `CAIRN_` settings, MCP server names and keychain entries are the same in both sets, so a fleet can mix them.
- **Two file names in two steps.** Every computer first gets a release that finds both. Publishing each build twice would pass GitHub's limit of files for one release.
- **GitHub's number says whether two names are one repository.** A command records a rename after GitHub confirms it. Stored reviews are not rewritten.
- **Fresh installs come after a rehearsal.** The saved copy is read back before anything is removed, and the operator says yes for each computer.

Mike, Jan 1, 2027, message c8d095f145973106e96c42ae3a171967: "This still says Cairn instead of Harborwall. We really need to go around and start changing the name to Harborwall." He added, "I like it so I think we're really going to go all in on the name."

## Risks

- New installs would be the first to meet a fault in the new set. The nightly install tests therefore run with both sets, and one computer in daily use gets the new names before 1.0.0.
- Work on updates and host moves changes the same files. Tasks 1.3 and 1.4 wait for it.
