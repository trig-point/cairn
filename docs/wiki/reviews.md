# Reviews

A review has a few AI reviewers read the changes on your branch and say whether to ship them. You
start it from a terminal on a computer that has Cairn. You read the result on that computer: nothing
is posted to the pull request.

The steps below use three reviewers: one from Codex and two from Claude. One of the Claude
reviewers checks your project's own rules. Install Claude Code and Codex on the computer and sign
in to both.

Sign in to Codex with a ChatGPT account and to Claude Code with a Claude account. An API key
doesn't count. Claude Code must be 2.1.330 or newer, and Codex 0.169.1 or newer. On Windows, your
user also needs permission to make file links, for example by turning on Developer Mode. A computer
whose reviews go through the shared gateway uses the accounts there instead.

## Set it up once

On each computer where you run reviews:

```text
cairn review-panel activate
```

It prints `Review admission active for node <name>`.

## Start a review

1. Check out the pull request's branch, and commit anything you want reviewed. Then get the latest
   main branch:

   ```text
   git fetch origin
   ```

2. Write what you want reviewed in a text file, for example `review.txt`. Put it next to the
   project folder, not inside it. End it by asking each reviewer to finish with one line,
   `VERDICT: SHIP` or `VERDICT: HOLD`. An answer without that line doesn't count.

3. From the top folder of the project, run:

   ```text
   cairn review-panel --prompt-file ../review.txt --request-id my-change-1 --include "codex-gpt-6.2-sol,sonnet,conventions"
   ```

The request ID is a name you pick for this run: at least 8 lowercase letters or numbers, and `.`,
`_` or `-` after the first. Reusing an ID returns the earlier result only if nothing changed. If
anything changed, such as a new commit, your text or the main branch, use a new ID.

If the pull request goes into a branch other than `main`, add `--target-branch <name>`.
For a pull request from a fork, fetch the remote that owns that branch (`git fetch <remote>`) and
add `--base-remote <remote>`.

To use only one company's reviewers, shorten the list, for example `--include "codex-gpt-6.2-sol"`.

## What you see

While it runs, a line every 15 seconds says how many reviewers are done and how long it has been:

```text
Review panel: 1/3 seats settled, 45s elapsed
```

A review stops after 20 minutes.

## Where the result is

Read the saved files, one for each reviewer: `codex-gpt-6.2-sol.json`, `sonnet.json` and
`conventions.json`. In each, `outcome.verdict` is the verdict and `outcome.text` is what the
reviewer wrote.

They are in `.local/state/cairn/review-runs/<request ID>/` under your home folder, or in
`cairn/review-runs/<request ID>/` under `XDG_STATE_HOME` if you set that.

The terminal also prints the whole result as one very long line of JSON. There, `sidecarRunDir`
names the folder, and `panelStatus` says whether enough reviewers answered. `passed` means more
than half gave a verdict. It does not mean they said `SHIP`, so read each verdict.

## Let Cairn choose the panel

Add `--panel auto` to `cairn review-panel`. When the host enables panel selection
and knows the pull request, it can choose fewer reviewers or skip a text-only change.
If it cannot verify that the smaller panel applies, it runs the full panel.

A skipped panel prints `panelStatus: "not-needed"`. No reviewers ran and no review
verdict was recorded.

## Check a repair

If a review passed with findings and you then changed the branch, another model can read what changed
and answer pass or fail. The pull request's last review must be recorded on the host and must
have passed.

1. Push your changes to the pull request.
2. From the top folder of the project, run:

   ```text
   cairn review-repair --pr 12 --pr-repo owner/name --head <full commit> --author claude-opus-5-6 --request-id my-repair-1
   ```

`--author` names every model that wrote part of the changes, by its full name. Repeat it for each one,
and use `person` for a person. None of them reads the repair.

If you moved a finding to a ticket, add `--moved <finding ID>=<ticket>`. The repair may then leave
that finding open.

The command prints one line of JSON. `result` is one of:

- `pass`: the repair is good.
- `fail`: a finding is still open, the changes bring a new fault, or they hold something unrelated.
  `text` has the reasons, or `receipt` has them for an answer the host
  already had. Push a new commit and check that one.
- `not-needed`: this commit has a passed review of its own.
- `not-checked`: nothing was decided. `cause` says why. Fix that and use a new request ID, unless it says
  to repeat the same request.
- `not-read`: the stored reviews could not be read. `cause` says why.

A commit is checked once. If a finding is added or changed later, the answer stops counting.
