import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installRepository, installRoutesFile, installWorkflowDirectory } from "../ci/install-repository.mts";

void test("the install repository defaults to the private install repository, the workflow directory to this checkout's, and both honour their variables", () => {
  for (const unset of [{}, { CAIRN_INSTALL_REPOSITORY: "", CAIRN_INSTALL_WORKFLOW_DIR: "" }]) {
    assert.deepEqual([installRepository(unset), installWorkflowDirectory(unset)], ["trig-point/cairn-install-ops", ".github/workflows"]);
  }
  const set = { CAIRN_INSTALL_REPOSITORY: "example-org/install-ops", CAIRN_INSTALL_WORKFLOW_DIR: "../ops/workflows" };
  assert.deepEqual([installRepository(set), installWorkflowDirectory(set)], ["example-org/install-ops", "../ops/workflows"]);
});

void test("a malformed install repository is refused by name", () => {
  for (const repository of ["example-org", "example-org/install-ops/extra", " example-org/install-ops", "example-org/..", "-org/name"]) {
    assert.throws(() => installRepository({ CAIRN_INSTALL_REPOSITORY: repository }), /^Error: CAIRN_INSTALL_REPOSITORY must be owner\/name$/u, repository);
  }
});

void test("the routes file defaults to the one beside the route guard, and an empty setting counts as unset", () => {
  const beside = fileURLToPath(new URL("../ci/install-route-jobs.yml", import.meta.url));
  for (const unset of [{}, { CAIRN_INSTALL_ROUTES: "" }]) assert.equal(installRoutesFile(unset), beside);
  assert.equal(installRoutesFile({ CAIRN_INSTALL_ROUTES: "../ops/install-routes.yml" }), "../ops/install-routes.yml");
});
