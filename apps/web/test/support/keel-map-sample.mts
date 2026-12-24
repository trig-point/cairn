import type { MapInput, MapTask } from "../../src/shared/keel-map/keelMap.ts";
import { alpha, beta } from "./keel-map-fixture.mts";

const task = (id: string, section: MapTask["section"], wave: number, state: MapTask["state"], dependsOn: readonly string[], ticket: string | null = null): MapTask =>
  ({ task: id, name: `Step ${id}`, ticket, dependsOn, wave, state, section });

/**
 * Alpha spans waves 1 and 2; 1.1 and 1.2 both feed 2.1; 1.1 to 2.2 skips the critical path; 2.3 names a
 * dependency the keel does not hold, so it has no link; only 2.1 has a ticket.
 */
export const mapFixture: MapInput = {
  criticalPath: ["1.1", "2.1", "2.2"],
  tasks: [
    task("1.1", alpha, 1, "done", []), task("1.2", alpha, 1, "done", []), task("1.3", alpha, 2, "in-flight", ["1.1"]),
    task("2.1", beta, 2, "ready", ["1.1", "1.2"], "CAI-1"), task("2.2", beta, 3, "waiting", ["2.1", "1.1"]), task("2.3", beta, 3, "waiting", ["9.9"]),
  ],
};
