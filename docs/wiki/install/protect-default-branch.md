# Protect your default branch

[Install overview](../onboarding.md)

GitHub can require contributors to open a pull request and pass CI against
the latest base before they merge. Give your workflow files a code owner so
that person also signs off when a pull request changes those files.
Private repositories on GitHub.com need GitHub Pro, Team, or Enterprise Cloud
for rulesets and code-owner review.

```mermaid
flowchart LR
  pr[Open a pull request] --> checks[Pass required checks on the current base]
  checks --> paths{Changes workflows, local actions, or CODEOWNERS?}
  paths -->|Yes| review[Code owner approves]
  paths -->|No| merge[Merge]
  review --> merge
```

## Add a code owner

GitHub looks for CODEOWNERS in `.github/`, then the repository root, then
`docs/`, and uses the first file it finds. If your active file is at the root
or in `docs/`, move it to `.github/CODEOWNERS` and keep its entries. If there
is no file, create `.github/CODEOWNERS`.

Add these lines at the end. Replace `@your-handle` with the GitHub account
that will review workflow changes. Give that account write access.

```text
/.github/workflows/** @your-handle
/.github/actions/** @your-handle
/.github/CODEOWNERS @your-handle
```

The local actions entry covers the actions your workflows load from the repo.
Merge the file to the default branch first. GitHub reads code ownership from
the pull request's base branch.
[GitHub's code owners guide](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)

## Turn on the rules

Open **Settings > Rules > Rulesets**. Export any ruleset you plan to edit.
Check **Settings > Branches** for branch protection rules that also apply.
Edit the ruleset for your default branch, or choose **New ruleset > New
branch ruleset** and add the default branch as the target.

- Turn on **Require a pull request before merging**. Keep the existing number of **Required approvals**, or set it to zero for a new ruleset. Turn on **Require review from Code Owners** and dismiss stale approvals when new commits are pushed. Leave the code owner review off if [the code owner's account also owns the agent token](#when-the-code-owner-also-owns-the-agent-token).
- Turn on **Require status checks to pass** and **Require branches to be up to date before merging**. Choose checks that report on every pull request to the default branch. After each check reports at least once, add its job name and choose its source, such as GitHub Actions.
- Turn on **Restrict deletions** and **Block force pushes**.

Choose who can bypass the rules. A token inherits the bypass of the
account that created it, even when the token itself has no administration permission.

- If agents use a token from an administrator's account, remove every entry from the bypass list. The rules then apply to you too. In an emergency, an administrator can disable the ruleset in the browser.
- If agents use a separate account without administrator rights, you can keep the repository administrator bypass.

Give everyday contributors write access without a bypass.

Set **Enforcement status** to **Active** and save. If you keep other branches
that people merge into, review their rules too.
[GitHub's ruleset guide](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

## When the code owner also owns the agent token

Agent pull requests are authored as the account that owns the token. GitHub
won't count an approval from that same account. With an empty bypass list, a
pull request that needs the code owner's review could never merge. Leave
**Require review from Code Owners** off until agents use a separate account
without administrator rights.

## Check it with the contributor credential

Before rollout, test the same protections in a repository the actual
contributor credential can access. Include any inherited rulesets and classic
branch protection that apply. Each has its own bypass settings. If agents
open pull requests, use their actual token.
GitHub should refuse a direct push to the default branch and a merge with
failing checks. If code owner review is on, it should also refuse a green
workflow change without that approval.
Advance the base of a regular green pull request. GitHub should refuse the
merge until the branch is up to date and its checks pass again. In the test
repository's rules view, confirm that the default branch also shows the
deletion and force-push rules.

If the agent token can bypass the rules, empty the bypass list or move the
agents to a separate account without administrator rights, then repeat the
checks. To undo the setup, restore your
exported ruleset settings or disable the ruleset you created.
