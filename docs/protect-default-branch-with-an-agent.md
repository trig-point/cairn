# Set up default branch protection with an agent

Use the [branch protection guide](wiki/install/protect-default-branch.md) for
the CODEOWNERS entries and ruleset settings. Start by confirming the GitHub
repository, default branch, code owner's GitHub account, and required check
names with the maintainer. Verify that the code owner has write access.
Confirm the contributor account's role and bypass access on the target
repository. Tell the maintainer if the contributor credential and code owner
use the same GitHub account.

```mermaid
flowchart LR
  snapshot[Save rulesets] --> draft[Prepare CODEOWNERS PR and proposed ruleset]
  draft --> verify[Verify rules with the actual agent token]
  verify --> land[Land CODEOWNERS on the default branch]
  land --> activate[Maintainer activates ruleset]
```

Read the live rules with `gh api --paginate --slurp 'repos/OWNER/REPO/rulesets?includes_parents=true'`.
Save the listing and fetch each ruleset by ID. Repository rulesets are under
`repos/OWNER/REPO/rulesets/ID`. For an inherited ruleset, use its `_links.self.href`.
If a response omits its bypass list, ask the maintainer to export the
ruleset. Check for classic branch protection and other persistent merge
targets. Identify any automation that writes directly to those branches.

Find the active CODEOWNERS file using the order in the guide. Open a pull
request that keeps its existing entries and adds the workflow owner. Check
GitHub's CODEOWNERS parser on the pushed branch with
`gh api -X GET repos/OWNER/REPO/codeowners/errors -f ref=BRANCH`.
Prepare the ruleset change separately. Preserve existing rules and check
sources. Use the guide's settings. If the agent token belongs to an
administrator's account, propose an empty bypass list and no code owner
review. Give the maintainer the snapshot and proposed settings.

Run the guide's [contributor checks](wiki/install/protect-default-branch.md#check-it-with-the-contributor-credential)
on an approved test repository before activating the target rules.
Check that GitHub refused each negative case for the expected rule and that a
green, up-to-date pull request can merge with the same credential. If the
actual agent token cannot access the test repository or can use the bypass,
stop the rollout. Report the account, pull request links, and results. Keep
credentials out of files, logs, and messages. Once the checks pass and
CODEOWNERS lands, the maintainer activates the rules in the target repository.
