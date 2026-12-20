import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { createCanonicalCorpusInbox } from "../src/corpus/inbox-factory.ts";
import { canonicalCorpus } from "./support/canonical-corpus.mts";

type EntryState = "staged" | "promoted" | "discarded";
type Operation = Readonly<{ kind: "promote" | "discard"; entryIndex: number }>;

const signal = new AbortController().signal;

async function exists(path: string): Promise<boolean> {
  return await access(path).then(() => true, () => false);
}

/** The model: an entry leaves the staged state once, by whichever terminal action reaches it first. */
function nextState(state: EntryState, operation: Operation): EntryState {
  if (state !== "staged") {
    return state;
  }
  return operation.kind === "promote" ? "promoted" : "discarded";
}

const scenario = fc.integer({ min: 3, max: 6 }).chain((entryCount) => fc.record({
  entryCount: fc.constant(entryCount),
  operations: fc.array(
    fc.record({
      kind: fc.constantFrom("promote" as const, "discard" as const),
      entryIndex: fc.integer({ min: 0, max: entryCount - 1 }),
    }),
    { minLength: 1, maxLength: 12 },
  ),
}));

void test("any sequence of promote and discard agrees with the model, and a second terminal action is refused", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, async ({ entryCount, operations }) => {
      const corpus = await canonicalCorpus();
      process.env.AIDB_ROOT = corpus.root;
      try {
        const inbox = createCanonicalCorpusInbox(process.env);
        const promotesTo = Array.from({ length: entryCount }, (_unused, entryIndex) => `_global/personal/model/entry-${entryIndex}.md`);
        const model: EntryState[] = promotesTo.map(() => "staged");
        for (const target of promotesTo) {
          await corpus.stage(target, `# ${target}\n`);
        }
        for (const operation of operations) {
          const target = promotesTo[operation.entryIndex]!;
          const stagedRelativePath = `_inbox/${target}`;
          const before = model[operation.entryIndex]!;
          const result = operation.kind === "promote"
            ? await inbox.promote({ stagedRelativePath, allowWipe: false }, signal)
            : await inbox.discard({ stagedRelativePath }, signal);
          model[operation.entryIndex] = nextState(before, operation);

          if (before === "staged") {
            assert.equal(result.outcome, operation.kind === "promote" ? "promoted" : "discarded");
          } else {
            assert.equal(result.outcome === "inbox-refused" && result.refusal, "entry-not-found");
          }
          // Every entry, not just the one touched: a step must change nothing it was not aimed at.
          for (const [entryIndex, state] of model.entries()) {
            const entry = promotesTo[entryIndex]!;
            assert.equal(await exists(join(corpus.root, "_inbox", entry)), state === "staged", `${entry} staged copy`);
            assert.equal(await exists(join(corpus.root, entry)), state === "promoted", `${entry} live copy`);
          }
        }
      } finally {
        await corpus.dispose();
      }
    }),
    { numRuns: 12 },
  );
});
