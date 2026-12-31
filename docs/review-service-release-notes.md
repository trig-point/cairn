# PR review service release notes

These notes record what each version of the PR review service includes: the model roster, the risk rules that pick the panel, panel behavior, and bug fixes that change what a review records.

Panel runs from this release carry the service version that produced them when the host accepts it. Older producers, direct round imports, and retries sent to an older host stay unversioned, with no version recorded.

## v0.1.0

The first versioned release of the PR review service.

- Model roster: without `--include`, the default seats run. Each stored seat records the model it was asked for, the model that answered whenever it is known, and the effort it was asked for.
- Risk rules: risk selects the panel only with `--panel auto` and the host switch on. At level none, `harmless-text` runs no review and `very-low-score` runs the quick panel; any other reason runs the full panel. When the host cannot answer the risk question, the full panel runs.
- Panel behavior: seats review one commit each and give a SHIP or HOLD verdict in their answer text. A run that stops early is stored as incomplete with a stop code instead of a verdict. Findings are recorded after the run, from the stored run.
- Version stamping: panel runs and envelopes written by the CLI carry this version, and a panel run keeps it when the host accepts it. A retry sent without it to an older host, an older producer's run, and a direct round import with no version supplied stay unversioned.

## When to bump the version

Bump the version and add an entry at the top of these notes when any of these change:

- The model roster: seats added or removed, or the model a seat asks for.
- The risk rules: what level a change gets, or which panel a level picks.
- Panel behavior: how seats are picked, how verdicts are read, or what a stored run keeps.
- A bug fix that changes what new reviews record or decide.

Use semantic versioning. Raise the major number when a change can change past verdicts or break how stored results are read. Raise the minor number for added behavior that keeps old results readable the same way. Raise the patch number for fixes that change neither.

The version lives in one place, `REVIEW_SERVICE_VERSION` in `packages/review-store/src/version.ts`. The CLI reads it from there, so a stamped receipt names the same version the code carries.
