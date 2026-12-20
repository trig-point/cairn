import assert from "node:assert/strict";
import test from "node:test";
import fastCheck from "fast-check";
import { SerialDispatcher } from "../src/router/index.ts";

type GeneratedFrame = Readonly<{
  connectionIndex: 0 | 1;
  frameId: number;
  yieldCount: number;
}>;

void test("property: two connections preserve their own arrival order exactly once", async () => {
  await fastCheck.assert(
    fastCheck.asyncProperty(
      fastCheck.array(
        fastCheck.record({
          connectionIndex: fastCheck.constantFrom(0 as const, 1 as const),
          yieldCount: fastCheck.integer({ min: 0, max: 3 }),
        }),
        { minLength: 1, maxLength: 100 },
      ),
      async (generatedInputs) => {
        const generatedFrames: GeneratedFrame[] = generatedInputs.map((input, frameId) => ({
          ...input,
          frameId,
        }));
        const dispatchers = [new SerialDispatcher(), new SerialDispatcher()] as const;
        const observedByConnection: number[][] = [[], []];
        const dispatchPromises = generatedFrames.map((frame) =>
          dispatchers[frame.connectionIndex].dispatch(async () => {
            for (let yieldIndex = 0; yieldIndex < frame.yieldCount; yieldIndex += 1) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            observedByConnection[frame.connectionIndex].push(frame.frameId);
          }),
        );

        await Promise.all(dispatchPromises);

        for (const connectionIndex of [0, 1] as const) {
          assert.deepEqual(
            observedByConnection[connectionIndex],
            generatedFrames
              .filter((frame) => frame.connectionIndex === connectionIndex)
              .map((frame) => frame.frameId),
          );
        }
      },
    ),
    { numRuns: 100 },
  );
});
