import { snooze } from "../../test-support/__eslint_rule_fixtures__/timer-helper.mts";
import { scheduler } from "node:timers/promises";

await snooze();
await scheduler.wait(1);
