# GitHub tokens for lane machines

[Install overview](../onboarding.md)

Cairn uses one GitHub token for each organization or user account that owns
repos your macOS, native Windows and WSL lanes work on. Git uses the token for the remote's
owner. GitHub CLI uses the token for the owner in the checkout's `origin`.

Use a plain `https://github.com/OWNER/REPO` URL for the checkout's `origin`.
Remove any `insteadOf` or `pushInsteadOf` rule that redirects fetch or push away
from that address. If you change the origin, create a new lane workspace from
that checkout.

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

## Add it to Cairn

Open the Cairn web app over HTTPS. Use the organization name or GitHub username
for the owner.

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

`No GitHub token for <owner>. Add it in Settings.`

Add a token for the named owner, then retry the command.

When you renew a token, include all the repos your lanes still use under that
owner. To drop an owner's token from Cairn, choose **Remove**, then **Confirm
removal**. Revoke retired tokens in GitHub.
