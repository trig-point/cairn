# Model registry parser contract

Every reader of `models.env` implements this contract: `bin/model-registry.mts` in claude-config, and
the aidb-standalone resolver (CAI-2297), which copies this directory verbatim. The fixtures beside this
file and `expected.json` are the shared test set. When the contract changes, both repos change.

## Where the file is

The first of these that is set and not blank wins:

1. `MODELS_ENV`: the full path to the file.
2. `XDG_CONFIG_HOME`: the file is `$XDG_CONFIG_HOME/cairn/models.env`.
3. `HOME`: the file is `$HOME/.config/cairn/models.env`.

If none is set, resolution fails. A missing file fails with the path it looked at. The installer
(`bin/install-models-env.mts`) writes to the same path, so install and read never disagree.

## Grammar

The file is read as lines split on `\n`. Each line is one of:

- blank, or spaces and tabs only;
- a comment: optional spaces and tabs, then `#`;
- an assignment: `KEY=VALUE` with nothing before `KEY` and nothing after `VALUE`.

`KEY` matches `^[A-Z][A-Z0-9_]*$`. `VALUE` matches `^[A-Za-z0-9._/:@+,=-]+$`: it is never quoted,
so a POSIX shell that sources the file reads exactly the bytes this parser reads. A line containing a
carriage return is refused, because the shell would keep it in the value.

The whole file is refused, naming the line number and key, when any line:

- is not blank, a comment, or an assignment (for example `export KEY=VALUE`, or a key with a space);
- assigns an empty value (`KEY=`): write `default` to omit, never an empty string;
- assigns a value outside the safe set (quotes, spaces, `$`, backticks, `~`, `#`);
- assigns a key already assigned earlier in the file (the error names both lines).

Keys that are not role keys (`GATEWAY_BASE_URL`, `BUDGET_JUDGE`, `MODELS_MEASURED_ON`) follow the same
grammar and are read by their own callers.

## Roles

A role is a workload, not a model. Role `R` is the three keys `MODEL_R`, `EFFORT_R` and `POOL_R`;
`R` matches `^[A-Z][A-Z0-9_]*$`. Resolving a role reads all three:

- A missing key fails, naming the role and the key. It never falls back to a default.
- `MODEL_R` is a model id and cannot be `default`.
- `EFFORT_R` is one of `default`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `default` is
  the explicit omit: the caller sends no effort field or flag at all.
- `POOL_R` is one of `default`, `dollars`, `claude-cap`, `codex-cap`, `grok-subscription`,
  `gateway-budget`. `default` declares no pool.

Two roles may name the same model at different efforts; each resolves on its own keys.

## The omit law

A role whose effort is `default` produces a request or argv with no effort in it, identical to what
that caller sent before the registry carried an effort key for it. A test asserts the real argv or
request body, not only that resolution succeeded.

## Fixtures

| file | case | expected |
| --- | --- | --- |
| `absent.env` | `EFFORT_LANE_X` missing | resolving `LANE_X` fails naming `LANE_X` and `EFFORT_LANE_X` |
| `empty.env` | `EFFORT_LANE_X=` | the file is refused at line 3, and the error says the value is empty |
| `omit.env` | effort and pool `default` | `LANE_X` resolves with no effort and no pool; Codex argv is `-m <model>` only |
| `malformed.env` | quoted value with a space | the file is refused at line 3 |
| `duplicate.env` | `EFFORT_LANE_X` twice | the file is refused at line 5, naming line 3 |
| `shared-slug.env` | one model, two roles, two efforts | each role resolves to its own effort |
