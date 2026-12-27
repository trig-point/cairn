import assert from "node:assert/strict";
import { normalize } from "node:path";
import test from "node:test";

import { activeRunDirectory } from "../src/active-runs.ts";
import { reviewRoundDirectory } from "../src/review-round-destination.ts";
import { adapterConfigPath, alertStatePath } from "../src/yo-adapter/paths.ts";

void test("connector folders on each system, with and without the variables that move them", () => {
  for (const home of ["/fixture/mac", "/fixture/linux", "/fixture/windows"]) {
    const state = normalize(`${home}/.local/state/cairn`);
    assert.equal(activeRunDirectory({}, home), normalize(`${state}/run-and-notify`));
    assert.equal(activeRunDirectory({ XDG_STATE_HOME: "/moved/state" }, home), normalize("/moved/state/cairn/run-and-notify"));
    assert.equal(reviewRoundDirectory({ XDG_STATE_HOME: "/moved/state" }, home), normalize(`${state}/review-round-overrides`));
    assert.equal(reviewRoundDirectory({ CAIRN_REVIEW_ROUND_TOKEN_DIR: "/moved/tokens" }, home), "/moved/tokens");
    assert.equal(alertStatePath(home), normalize(`${state}/review-adapter-yo-login.json`));
    assert.equal(adapterConfigPath(home), normalize(`${home}/.config/cairn/review/adapter.json`));
  }
});
