# PR review service release notes

These notes record what each version of the PR review service includes: the model roster, the risk rules that pick the panel, panel behavior, and bug fixes that change what a review records.

Every stored review round and panel run carries the service version that produced it. A historical verdict can be read next to the exact version and models that ran it. Runs stored before version stamping have no version recorded.

## v0.1.0

The first versioned release of the PR review service.

- Model roster: reviewer seats set up on the machine run the panel. Each stored seat records the model it was asked for, the model that answered when it differs, and the effort it was asked for.
- Risk rules: a risk level of none, quick, or full picks the panel. Code at level none gets the quick panel. When the host cannot answer the risk question, the full panel runs.
- Panel behavior: seats review one commit each and give a SHIP or HOLD verdict in their answer text. A run that stops early is stored as incomplete with a stop code instead of a verdict. Findings are recorded after the run, from the stored run.
- Version stamping: stored rounds and panel runs record this version. Panel run envelopes written by the CLI carry it too. Older stored runs have no version.

## When to bump the version

Bump the version and add an entry at the top of these notes when any of these change:

- The model roster: seats added or removed, or the model a seat asks for.
- The risk rules: what level a change gets, or which panel a level picks.
- Panel behavior: how seats are picked, how verdicts are read, or what a stored run keeps.
- A bug fix that changes what new reviews record or decide.

Use semantic versioning. Raise the major number when a change can change past verdicts or break how stored results are read. Raise the minor number for added behavior that keeps old results readable the same way. Raise the patch number for fixes that change neither.

The version lives in one place, `REVIEW_SERVICE_VERSION` in `packages/review-store/src/version.ts`. The CLI and the review store both read it from there, so stored receipts always name the same version the code carries.
