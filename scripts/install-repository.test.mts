import assert from "node:assert/strict";
import { test } from "node:test";
import { installRepository, installWorkflowDirectory } from "../ci/install-repository.mts";

void test("the install repository and workflow directory default to this repository and honour their variables", () => {
  for (const unset of [{}, { CAIRN_INSTALL_REPOSITORY: "", CAIRN_INSTALL_WORKFLOW_DIR: "" }]) {
    assert.deepEqual([installRepository(unset), installWorkflowDirectory(unset)], ["trig-point/cairn", ".github/workflows"]);
  }
  const set = { CAIRN_INSTALL_REPOSITORY: "example-org/install-ops", CAIRN_INSTALL_WORKFLOW_DIR: "../ops/workflows" };
  assert.deepEqual([installRepository(set), installWorkflowDirectory(set)], ["example-org/install-ops", "../ops/workflows"]);
});

void test("a malformed install repository is refused by name", () => {
  for (const repository of ["example-org", "example-org/install-ops/extra", " example-org/install-ops", "example-org/..", "-org/name"]) {
    assert.throws(() => installRepository({ CAIRN_INSTALL_REPOSITORY: repository }), /^Error: CAIRN_INSTALL_REPOSITORY must be owner\/name$/u, repository);
  }
});
