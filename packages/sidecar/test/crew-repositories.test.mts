import assert from "node:assert/strict";
import test from "node:test";

import { knownCrewRepositories } from "../src/crew-repositories.ts";

const roster = [["ticked-orch", "Acme/Ticked"], ["other-orch", "acme/unticked"]].map(([agentName, githubRepo]) =>
  ({ message: { agentName, githubRepo } }) as never);
const feed = { getRoster: () => roster };

void test("the offered repositories are those of tracked projects and ticked crews, and none when a read fails", () => {
  const tracked = { repositoryReads: (source: string) => source === "merge" ? [{ repository: "acme/tracked", at: "" }] : [] };
  assert.deepEqual(knownCrewRepositories(["ticked-orch"], feed, tracked, error => assert.fail(error.message)), ["acme/ticked", "acme/tracked"]);
  const errors: string[] = [];
  const broken = { repositoryReads: () => { throw new Error("unreadable row"); } };
  assert.deepEqual(knownCrewRepositories(["ticked-orch"], feed, broken, error => errors.push(error.message)), []);
  assert.equal(errors.length, 1);
});
