# GitHub tokens for lane machines

[Install overview](../onboarding.md)

Cairn uses one GitHub token for each organization or user account that owns
repos your macOS, native Windows and WSL lanes work on. Git uses the token for the remote's
owner. In a lane that started in a checkout, GitHub CLI uses the token for the
owner in that checkout's `origin`.

Use a plain `https://github.com/OWNER/REPO` URL for the checkout's `origin`.
Remove any `insteadOf` or `pushInsteadOf` rule that redirects fetch or push away
from that address. If you change the origin, create a new lane workspace from
that checkout.

## Agents that start without a repository

An agent that starts outside a GitHub checkout uses the machine's own `gh` and
`git` logins. To give it Cairn's tokens, add this to that machine's Cairn config:

```json
{ "connector": { "githubForAgentsWithoutRepository": "cairn" } }
```

Keep the other keys you already have under `connector`. The setting applies to
the next agent start. Any value other than `"machine"` or `"cairn"` stops those
starts with a message that names the setting.

With `"cairn"`, GitHub CLI picks the repository in this order:

1. `CAIRN_GITHUB_REPO`, when it is set to `<owner>/<name>`.
2. The repository the command names: `-R` or `--repo`, the repository of
   `gh repo view` or `gh repo clone`, a `repos/<owner>/<name>/...` path for
   `gh api`, or a pull request or issue address.
3. The `origin` of the checkout you run it in.

A command that names two owners is refused. These agents can't run `gh auth`,
extensions or other commands outside `pr`, `issue`, `repo`, `api`, `run`,
`workflow`, `release`, `label` and `search`, and they reach only github.com. To
read a public repository of an owner you have no token for, set
`CAIRN_GITHUB_REPO` to one of your own repositories. To clone a public
repository without a token, run the machine's own `git` by its full path.

While the Cairn host is unreachable, these agents can't read a token, so `gh`
and `git` to GitHub stop working.

`cairn lane direct start` is for an outage and uses the machine's own login
whatever the setting says.

To go back, remove the key or set it to `"machine"`, then start the agent again.

## Make a token

In GitHub, open **Settings > Developer settings > Personal access tokens >
Fine-grained tokens > Generate new token**. Set **Resource owner** to the
organization or user account that owns the repositories. Under **Repository
access**, choose **Only select repositories** and pick the repos your lanes
use. Choose when the token expires.
If GitHub shows **Pending**, wait for the organization to approve the token.
[GitHub's token settings guide](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token)

| Access | Repository permissions |
|---|---|
| Read and write | Contents, Pull requests, Issues, Actions |
| Read | Commit statuses, Metadata |
| No access | Administration, Workflows |

The board needs Actions read for a private repository: after a check is run again,
it reads the workflow runs to tell whether an old failure still counts. Without
that right the board keeps **CI failed** and lists the pull request under
**Failed reads in this project**.

## Add it to Cairn

Sign in to Cairn at its localhost or public address. Use the organization name
or GitHub username for the owner.

```mermaid
flowchart LR
  settings["Settings"] --> access["GitHub access"]
  access --> add["Add organization"]
  access --> replace["Replace token on the owner's row"]
  add --> owner["Enter GitHub owner"]
  owner --> token["Paste Fine-grained token"]
  replace --> token
  token --> save["Save"]
```

The saved row shows the owner, the expiry or **Expiry unknown**, and the
repository read status. When the token expires, the status reads **Expired**.
Push a branch or open a pull request from the lane to check write access.

## When a lane stops

The lane prints this message if the repo's owner has no token.

`No GitHub token for <owner>. Add it at https://<host>/settings#github-access.`

Open that address. If your host has no public address, the message ends with
`Add it in Settings.` instead. Add a token for the named owner, then retry the
command.

When you renew a token, include all the repos your lanes still use under that
owner. To drop an owner's token from Cairn, choose **Remove**, then **Confirm
removal**. Revoke retired tokens in GitHub.
