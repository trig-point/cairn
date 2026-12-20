import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { serializeConfig } from "@cairn/contract/config-writer";
import { planMemberConfig } from "../src/member-install-config.ts";
import { setScheduledReviewRepository } from "../src/member-review-runtime.ts";
import { resolveMemberContext } from "../src/install-member.ts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";

void test("the member install writes, keeps, leaves unset and refuses the scheduled review repository", async () => {
  const fixture = await memberFixture();
  try {
    const plan = async (scheduledReviewRepository?: string, overwrite = false) => {
      const problems: string[] = [];
      const request = { ...memberRequest, overwrite, ...(scheduledReviewRepository === undefined ? {} : { scheduledReviewRepository }) };
      const planned = await planMemberConfig(request, resolveMemberContext(fixture.context), problems);
      return { problems, planned, repository: planned?.config.connector?.scheduledReviewRepository };
    };
    assert.equal((await plan()).repository, undefined);
    assert.deepEqual((await plan("example-owner")).problems, ["invalid --scheduled-review-repository (expected owner/repo)"]);
    const explicit = await plan("Example-Owner/Example-Repo");
    assert.equal(explicit.repository, "example-owner/example-repo");
    await mkdir(dirname(fixture.paths.configPath), { recursive: true, mode: 0o700 });
    await writeFile(fixture.paths.configPath, serializeConfig(explicit.planned!.config, fixture.paths.configPath), { mode: 0o600 });
    assert.equal((await plan(undefined, true)).repository, "example-owner/example-repo");
    const saved = { scheduledReviewRepository: "example-owner/example-repo" }, conflict: string[] = [];
    setScheduledReviewRepository(saved, "other-owner/other-repo", false, conflict);
    assert.deepEqual(conflict, ["connector.scheduledReviewRepository requires --overwrite"]);
  } finally { await fixture.close(); }
});
