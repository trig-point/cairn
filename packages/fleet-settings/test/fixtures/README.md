# Fleet settings fixture pins

The fixtures retained in `model-registry/` are copied verbatim from claude-config commit
`dc0b2e0305d338c88c399ff3b10b044f15f1f38d`.
Its contract covers parsing and role resolution. This package ports only the
pure parser; a missing role field is accepted by parsing, as the contract requires.

The upstream installer test source is referenced at claude-config merge commit
`95c90eb49c1d95260682e84a6e8268f0f5263122:bin/install-models-env.test.mts`, not copied.
The registry baseline is referenced at
`dc0b2e0305d338c88c399ff3b10b044f15f1f38d:bin/fixtures/model-registry/models-env-ea74c2ca.env`, not copied.
The pure merge port uses `95c90eb`, including its install record format.

When grammar, merge decisions, record format or lock interoperability change,
update claude-config and Cairn together, copy these fixtures again from the
approved source commit, and update these pins. Cairn runtime and tests require
no private claude-config checkout. The caller owns schema checks, baseline
identity, absent-record adoption policy and durable writes under the compatible
`<installed>.lock` name.

`models.env.fixture` is the complete registry copied verbatim from claude-config
`dc0b2e0:bin/models.env`. It is read by
`packages/contract/test/model-source-compatibility.test.mts`, which checks every
model, effort and pool family entry; the other namespaces remain outside this family.
