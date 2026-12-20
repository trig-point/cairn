# Set up GitHub access for Cairn lanes with an agent

Use the [lane token guide](wiki/install/lane-github-tokens.md) for token
permissions and Settings steps. These steps apply to macOS, native Windows and WSL lanes.

## Find the owner

Use the owner named in the lane's missing-token message or ask the person for
the owner and repo name. If the lane can't use its origin, have the person
check the stored origin and Git URL rewrites privately using the guide. Ask for
the result without the raw URL. Leave local GitHub logins, SSH keys, credential
helpers and environment settings alone.

## Use the owner's token

In the Cairn lane shell, run `gh repo view` to check whether the saved token
can read the repo. If the owner has no row, send the person to
[Make a token](wiki/install/lane-github-tokens.md#make-a-token) and
[Add it to Cairn](wiki/install/lane-github-tokens.md#add-it-to-cairn). If a saved
token needs renewal or different repository access, point them to **Replace
token** and have them include every repo their lanes still use under that owner.

The person creates the token in GitHub and pastes it into Cairn Settings. Ask
for the saved row's read status and expiry. Never request, inspect or relay the
token. Keep it out of chat, terminal commands, files, logs and screenshots.

## Check from the lane

Retry the intended command in the Cairn lane shell. For a write check, use a branch and pull request
the person has approved. Report the owner, repo and command result, with
credentials redacted from any error.
