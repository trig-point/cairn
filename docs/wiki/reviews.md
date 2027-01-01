# Reviews

A review has a few AI models read a change and say whether to ship it. Your agent starts it, checks
what the models found and records its decisions. Nothing is posted to the pull request.

One login is enough: with one company set up, two of its models review.
While only one company is set up, `cairn setup` and every review say so and name the step that adds another.
With more companies, each of them does.

## Before the first review

- **Claude or Codex:** install Claude Code or Codex and sign in (a Claude account for Claude Code, a
  ChatGPT account for Codex). An API key doesn't count. Claude Code must be 2.1.330 or newer, and Codex
  0.169.1 or newer. A computer whose reviews go through the shared gateway uses the accounts there.
- **Gemini:** its reviews always go through Cairn's gateway.
  [Include Gemini in it](install/reference.md#gemini-on-the-gateway), then sign in with a Google
  account or add a Gemini API key in Settings. Install Gemini's `agy` command on the computer that
  reviews; a sign-in in `agy` alone isn't used.

On Windows, your user also needs permission to make file links, for example by turning on Developer
Mode.

Setup turns reviews on. If a review says they aren't set up on this computer, run:

```text
cairn review-panel activate
```

## Ask your agent

Tell an agent on that computer:

```text
Review this pull request.
```

The agent reads Cairn's instructions for it, starts the review in the background and tells you when
it's done. A review can wait for a free slot and then runs for up to 20 minutes. Your own uncommitted
work stays as it is. To read the instructions yourself, run `cairn guide review`.

## Read the count

At the end the agent tells you the count and which commit it is for. A new commit needs a review of
its own.

| Count | What it means |
|---|---|
| `passed` | Enough reviewers say to ship. |
| `held` | Enough reviewers answered, and at least as many say not to ship as say to ship. Or a critical finding is open. |
| `no-result` | Too few reviewers gave an answer, or nobody read a file that needs a reader. |
| `findings-not-recorded` | The agent hasn't recorded what it decided about the findings. Ask it to. |

If the ticket is on the work board, **Issues** also shows the last review of each open pull request,
such as `Round 2: SHIP`.

## Start one yourself

1. Check out the pull request's branch, commit what you want reviewed, and run `git fetch origin`.
2. From the top folder of the project, run:

   ```text
   cairn review-panel --request-id my-change-1
   ```

The request ID is a name you pick: at least 8 lowercase letters or numbers, and `.`, `_` or `-` after
the first. Retry with the same request and commit to get the saved result, even if the base branch
has moved. Use a new ID to start a new review.

| You want | Add |
|---|---|
| A pull request into a branch other than `main` | `--target-branch <name>` |
| A pull request from a fork | `--base-remote <remote>`, the remote that has the target branch. Fetch it first. |
| Your own questions to the reviewers | `--prompt-file <path>`. Put the file next to the project folder, not in it. End it by asking for one last line, `VERDICT: SHIP` or `VERDICT: HOLD`. |
| To keep generated files out | `--leave-out <path>`, once for each file |

If the change is too large for a Claude or Codex reviewer, the review doesn't start and names the
largest files. A Gemini reviewer has its own, higher limit and says so in its result. Leave out the
generated files, or run two reviews that each leave out what the other reads.

While it runs, a line every 15 seconds says how many reviewers are done:

```text
Review panel: 8/11 seats settled, 45s elapsed
```

The number includes reviewers that aren't set up on this computer. They finish at once and don't
count.

The result is one long line of JSON. Each entry in `seats` is a reviewer: `outcome.verdict` is its
verdict and `outcome.text` is what it wrote. `sidecarRunDir` names the folder with one file for each
of them. `panelStatus` only says whether enough reviewers answered, not that they said `SHIP`.
The command exits with 0 on success and 2 if it fails or no reviewer gives a verdict.

Then record what you decided about the findings, even when there are none:

```text
cairn review-panel record my-change-1 --file decisions.json
```

`cairn review-panel --help` shows what goes in the file. Put the pull
request's number in it as `pr`. The answer holds the count and what is still open.

## Let Cairn choose the panel

Use `cairn review-panel --panel auto`. If the host enables panel selection and
knows the pull request, it can choose fewer reviewers or skip a text-only change.
Cairn runs the full panel whenever it cannot verify that a smaller panel applies.

A skipped panel prints `panelStatus: "not-needed"` and records no review verdict.

## Check a repair

If a review passed with findings and you then changed the branch, or if the head commit has a passed
review of its own while serious findings from earlier reviews remain open, another model can check
the repair and answer pass or fail. The review the check rests on must be recorded on the host and
must have passed for the target branch.

1. Push your changes to the pull request.
2. From the top folder of the project, run:

   ```text
   cairn review-repair --pr 12 --pr-repo owner/name --head <full commit> [--target-branch main] --author claude-opus-5-6 --request-id my-repair-1
   ```

`--target-branch` names the pull request's base branch (default: `main`).

`--author` names every model that wrote part of the changes, by its full name. Repeat it for each one,
and use `person` for a person. None of them reads the repair.

If you moved a finding to a ticket, add `--moved <finding>=<ticket>[:<ground>]`. Non-serious findings
take no ground and are treated as closed. Serious findings require one of three grounds (`old`,
`not-live`, or `low`) and stay open so the model can fail `not-fixed` when the ground does not hold.
Critical findings cannot be moved to a ticket.

The command prints one line of JSON. `result` is one of:

- `pass`: the repair is good.
- `fail`: a finding is still open, the changes introduce a new fault, or they include unrelated changes.
  `text` has the reasons, or `receipt` has them for an answer the host
  already had. Push a new commit and check that one.
- `not-needed`: this commit has a passed review of its own and no open serious findings remain.
- `not-checked`: nothing was decided. `cause` says why. Fix that and use a new request ID, unless it says
  to repeat the same request.
- `not-read`: the stored reviews could not be read. `cause` says why.

A commit is checked once per finding list, marks, moves, and target branch. If a finding is added or
changed later, the old receipt stops counting and a new check may start and replace it.
