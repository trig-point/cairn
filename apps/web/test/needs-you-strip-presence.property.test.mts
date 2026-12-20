import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  initialStripPresence,
  nextStripPresence,
  stripPresenceDeadline,
  stripPresenceVisible,
  type StripPresenceTiming,
} from "../src/shared/components/NeedsYouStripPresence.ts";

/** One change of the wanted flag at a time in milliseconds; the first entry is at time 0. */
type InputTimeline = readonly (readonly [time: number, wanted: boolean])[];

const timing: StripPresenceTiming = { showDelayMs: 500, minVisibleMs: 700, hideDelayMs: 500 };

function wantedAt(timeline: InputTimeline, time: number): boolean {
  let wanted = false;
  for (const [changeTime, changeWanted] of timeline) {
    if (changeTime > time) {
      break;
    }
    wanted = changeWanted;
  }
  return wanted;
}

/** Drives the presence the way the hook does: at each input change and at each deadline. */
function visibilityByEvents(timeline: InputTimeline, endTime: number): boolean[] {
  let presence = initialStripPresence(wantedAt(timeline, 0), 0);
  const visibility: boolean[] = [];
  for (let time = 0; time <= endTime; time += 1) {
    const wanted = wantedAt(timeline, time);
    const inputChanged = time > 0 && wanted !== wantedAt(timeline, time - 1);
    const deadline = stripPresenceDeadline(presence, timing);
    if (inputChanged || (deadline !== null && time >= deadline)) {
      presence = nextStripPresence(presence, wanted, time, timing);
    }
    visibility.push(stripPresenceVisible(presence));
  }
  return visibility;
}

/** The debounce law written as per-millisecond counters, independently of the phase machine. */
function visibilityByTicks(timeline: InputTimeline, endTime: number): boolean[] {
  let visible = wantedAt(timeline, 0);
  let shownAt = 0;
  let wantedSince = 0;
  let unwantedSince = 0;
  const visibility: boolean[] = [];
  for (let time = 0; time <= endTime; time += 1) {
    const wanted = wantedAt(timeline, time);
    if (time > 0 && wanted !== wantedAt(timeline, time - 1)) {
      if (wanted) {
        wantedSince = time;
      } else {
        unwantedSince = time;
      }
    }
    if (!visible && wanted && time - wantedSince >= timing.showDelayMs) {
      visible = true;
      shownAt = time;
    } else if (visible && !wanted && time - unwantedSince >= timing.hideDelayMs && time - shownAt >= timing.minVisibleMs) {
      visible = false;
    }
    visibility.push(visible);
  }
  return visibility;
}


const inputTimeline = fc
  .array(fc.tuple(fc.integer({ min: 1, max: 900 }), fc.boolean()), { maxLength: 12 })
  .chain((gaps) => fc.boolean().map((startWanted) => {
    let time = 0;
    const timeline: [number, boolean][] = [[0, startWanted]];
    for (const [gap, wanted] of gaps) {
      time += gap;
      timeline.push([time, wanted]);
    }
    return timeline;
  }));

void test("the visible state equals the per-millisecond debounce law over any input timeline", () => {
  fc.assert(fc.property(inputTimeline, (timeline) => {
    const endTime = (timeline.at(-1)?.[0] ?? 0) + 2_000;
    assert.deepEqual(visibilityByEvents(timeline, endTime), visibilityByTicks(timeline, endTime));
  }), { numRuns: 300 });
});
