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

- Turn on **Require a pull request before merging**. Keep the existing number of **Required approvals**, or set it to zero for a new ruleset. Turn on **Require review from Code Owners** and dismiss stale approvals when new commits are pushed.
- Turn on **Require status checks to pass** and **Require branches to be up to date before merging**. Choose checks that report on every pull request to the default branch. After each check reports at least once, add its job name and choose its source, such as GitHub Actions.
- Turn on **Restrict deletions** and **Block force pushes**.

Keep the existing repository administrator bypass and its mode. If the
ruleset has no administrator bypass, choose **Add bypass**, select the
repository administrator role, and keep **Always allow**. Every repository
administrator gets that bypass. Give everyday contributors write access
without a bypass.

Set **Enforcement status** to **Active** and save. If you keep other branches
that people merge into, review their rules too.
[GitHub's ruleset guide](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

## When the code owner also owns the agent token

Agent pull requests are authored as the account that owns the token. GitHub
won't count an approval from that same account. The owner merges those
workflow pull requests with the administrator bypass. The bypass stays
operator-only only if the agent token cannot use it.

## Check it with the contributor credential

Before rollout, test the same protections in a repository the actual
contributor credential can access. Include any inherited rulesets and classic
branch protection that apply. Each has its own bypass settings. If agents
open pull requests, use their actual token.
GitHub should refuse a direct push to the default branch, a merge with
failing checks, and a green workflow change without code-owner approval.
Advance the base of a regular green pull request. GitHub should refuse the
merge until the branch is up to date and its checks pass again. In the test
repository's rules view, confirm that the default branch also shows the
deletion and force-push rules.

If the code owner and the agent token share an account, have the owner merge
a workflow pull request in the test repository using the intended bypass.

If the agent token can bypass the rules, move the agents to a separate
non-admin account and repeat the checks. To undo the setup, restore your
exported ruleset settings or disable the ruleset you created.
