import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import type { TranscriptItem } from "@cairn/contract/fleet";
import { CAIRN_CODEX_SESSION_LINE } from "../src/codex-thread.ts";
import { transcriptMask } from "../src/transcript/mask.ts";
import { ClaudeTranscriptReader } from "../src/transcript/claude/mapping.ts";

const SESSION_ID = "00000000-0000-4000-8000-00000000abcd";
const FIXTURES = join(import.meta.dirname, "fixtures", "transcript", "claude");
const SUPPRESSED_FIXTURES = [
  "meta.jsonl",
  "attachment.jsonl",
  "hook-output.jsonl",
  "compact-summary.jsonl",
  "slash-command.jsonl",
  "local-command-stdout.jsonl",
  "interrupt.jsonl",
  "sidechain.jsonl",
  "task-notification.jsonl",
  "bash-input.jsonl",
  "bash-stdout.jsonl",
  "bash-stderr.jsonl",
  "queued-command-task-notification.jsonl",
] as const;

type JsonRecord = Record<string, unknown>;

async function fixture(name: string): Promise<JsonRecord[]> {
  const text = await readFile(join(FIXTURES, name), "utf8");
  return text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as JsonRecord);
}

/** Real record shapes the generator fills in, so generated sessions look like real ones. */
type Templates = Readonly<{
  prompt: JsonRecord;
  reply: JsonRecord;
  toolUse: JsonRecord;
  toolResult: JsonRecord;
  boundary: JsonRecord;
  queued: JsonRecord;
  suppressed: readonly (readonly JsonRecord[])[];
}>;

async function loadTemplates(): Promise<Templates> {
  const turn = await fixture("turn-with-stored-output.jsonl");
  const hasBlock = (record: JsonRecord, type: string): boolean => {
    const content = (record.message as JsonRecord | undefined)?.content;
    return Array.isArray(content) && content.some((block: JsonRecord) => block.type === type);
  };
  const suppressed = await Promise.all(SUPPRESSED_FIXTURES.map(async (name) => await fixture(join("suppressed", name))));
  return {
    prompt: (await fixture("cairn-session-line.jsonl"))[0] as JsonRecord,
    reply: (await fixture("assistant-text.jsonl"))[0] as JsonRecord,
    toolUse: turn.find((record) => hasBlock(record, "tool_use")) as JsonRecord,
    toolResult: turn.find((record) => hasBlock(record, "tool_result") && record.toolUseResult !== undefined
      && !JSON.stringify(record.toolUseResult).includes("persistedOutputPath")) as JsonRecord,
    boundary: (await fixture("compaction.jsonl")).find((record) => record.subtype === "compact_boundary") as JsonRecord,
    queued: (await fixture("queued-prompt.jsonl"))[0] as JsonRecord,
    suppressed: [...suppressed, [{ ...suppressed[1]?.[0], type: "future-kind" }], [{ ...(await fixture("cairn-session-line.jsonl"))[0], message: { role: "user", content: CAIRN_CODEX_SESSION_LINE } }]],
  };
}

type Operation =
  | Readonly<{ op: "prompt" }>
  | Readonly<{ op: "queued" }>
  | Readonly<{ op: "reply"; parts: number }>
  | Readonly<{ op: "tools"; count: number; withText: boolean; order: readonly number[] }>
  | Readonly<{ op: "compact" }>
  | Readonly<{ op: "noise"; which: number }>
  | Readonly<{ op: "rewind"; back: number }>;

const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ op: "prompt" as const }) },
  { weight: 1, arbitrary: fc.constant({ op: "queued" as const }) },
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 3 }).map((parts) => ({ op: "reply" as const, parts })) },
  {
    weight: 2,
    arbitrary: fc.record({ count: fc.integer({ min: 1, max: 3 }), withText: fc.boolean(), order: fc.array(fc.nat(), { minLength: 3, maxLength: 3 }) })
      .map((fields) => ({ op: "tools" as const, ...fields })),
  },
  { weight: 1, arbitrary: fc.constant({ op: "compact" as const }) },
  { weight: 3, arbitrary: fc.nat().map((which) => ({ op: "noise" as const, which })) },
  { weight: 2, arbitrary: fc.nat().map((back) => ({ op: "rewind" as const, back })) },
);

type GeneratedRecord = Readonly<{
  record: JsonRecord;
  /** The expected items this record creates, owned by the record for the abandoned rule. */
  labels: readonly string[];
}>;

type Generated = Readonly<{ records: readonly JsonRecord[]; expected: readonly string[] }>;

/**
 * Builds a session and, independently of the reader, the items a one-pass read must show: a prompt
 * with an earlier prompt sibling gets a rewind divider, and anything below a superseded prompt,
 * found by walking parents, is abandoned.
 */
class SessionBuilder {
  private counter = 0;
  private leaf: string | null = null;
  private readonly generated: GeneratedRecord[] = [];
  private readonly parentOf = new Map<string, string | null>();
  private readonly forkable: Array<Readonly<{ uuid: string; parent: string | null; index: number }>> = [];
  private readonly templates: Templates;

  public constructor(templates: Templates) {
    this.templates = templates;
  }

  public apply(operation: Operation): void {
    switch (operation.op) {
      case "prompt":
        this.prompt(this.leaf);
        return;
      case "queued":
        this.queued();
        return;
      case "reply":
        this.reply(operation.parts);
        return;
      case "tools":
        this.tools(operation);
        return;
      case "compact":
        this.compact();
        return;
      case "noise":
        this.noise(operation.which);
        return;
      case "rewind":
        this.rewind(operation.back);
    }
  }

  public result(): Generated {
    const superseded = new Set<string>();
    const rewindBefore = new Set<number>();
    this.forkable.forEach((entry, position) => {
      const later = this.forkable.slice(position + 1).find((other) => other.parent !== null && other.parent === entry.parent);
      if (later !== undefined) {
        superseded.add(entry.uuid);
        rewindBefore.add(later.index);
      }
    });
    const abandoned = (uuid: string): boolean => {
      for (let node: string | null = uuid; node !== null; node = this.parentOf.get(node) ?? null) {
        if (superseded.has(node)) {
          return true;
        }
      }
      return false;
    };
    const expected = this.generated.flatMap((entry, index) => [
      ...(rewindBefore.has(index) ? ["divider:rewind"] : []),
      ...entry.labels.map((label) => (label.startsWith("divider:") || !abandoned(entry.record.uuid as string) ? label : `${label} (abandoned)`)),
    ]);
    return { records: this.generated.map((entry) => entry.record), expected };
  }

  private nextUuid(): string {
    this.counter += 1;
    return `40000000-0000-4000-8000-${String(this.counter).padStart(12, "0")}`;
  }

  private push(record: JsonRecord, labels: readonly string[], parent: string | null): string {
    const uuid = record.uuid as string;
    this.parentOf.set(uuid, parent);
    this.generated.push({ record, labels });
    return uuid;
  }

  private prompt(parent: string | null): void {
    const uuid = this.nextUuid();
    const text = `prompt ${this.counter}`;
    const content = this.counter % 2 === 0 ? `<pasted_content id="1">${text}</pasted_content id="1">` : text;
    const index = this.generated.length;
    this.push({ ...this.templates.prompt, uuid, parentUuid: parent, message: { role: "user", content } }, [`you:${text}`], parent);
    this.forkable.push({ uuid, parent, index });
    this.leaf = uuid;
  }

  private queued(): void {
    const uuid = this.nextUuid();
    const text = `queued ${this.counter}`;
    const prompt = this.counter % 2 === 0 ? `<pasted_content id="1">${text}</pasted_content id="1">` : text;
    const attachment = { ...(this.templates.queued.attachment as JsonRecord), prompt };
    this.leaf = this.push({ ...this.templates.queued, uuid, parentUuid: this.leaf, attachment }, [`you:${text}`], this.leaf);
  }

  private assistantText(messageId: string, text: string, labels: readonly string[]): number {
    const uuid = this.nextUuid();
    const message = { ...(this.templates.reply.message as JsonRecord), id: messageId, content: [{ type: "text", text }] };
    this.leaf = this.push({ ...this.templates.reply, uuid, parentUuid: this.leaf, message }, labels, this.leaf);
    return this.generated.length - 1;
  }

  private reply(parts: number): void {
    const messageId = `msg_generated_${this.counter}`;
    const texts: string[] = [];
    let first: number | undefined;
    for (let part = 1; part <= parts; part += 1) {
      const text = `reply ${this.counter + 1}`;
      texts.push(text);
      const index = this.assistantText(messageId, text, []);
      first ??= index;
    }
    const firstRecord = this.generated[first as number] as GeneratedRecord;
    this.generated[first as number] = { ...firstRecord, labels: [`agent:${texts.join("\n\n")}`] };
  }

  private tools(operation: Extract<Operation, { op: "tools" }>): void {
    const messageId = `msg_generated_${this.counter}`;
    if (operation.withText) {
      const text = `before tools ${this.counter + 1}`;
      this.assistantText(messageId, text, [`agent:${text}`]);
    }
    const ids: string[] = [];
    for (let call = 0; call < operation.count; call += 1) {
      const uuid = this.nextUuid();
      const toolId = `toolu_generated_${this.counter}`;
      ids.push(toolId);
      const block = { type: "tool_use", id: toolId, name: "Bash", input: { command: `command ${this.counter}` } };
      const message = { ...(this.templates.toolUse.message as JsonRecord), id: messageId, content: [block] };
      this.leaf = this.push({ ...this.templates.toolUse, uuid, parentUuid: this.leaf, message }, [`tool:output of ${toolId}`], this.leaf);
    }
    const order = ids.map((toolId, position) => ({ toolId, key: operation.order[position] ?? 0 })).sort((left, right) => left.key - right.key);
    for (const { toolId } of order) {
      const uuid = this.nextUuid();
      const content = [{ type: "tool_result", tool_use_id: toolId, content: `output of ${toolId}` }];
      this.leaf = this.push({ ...this.templates.toolResult, uuid, parentUuid: this.leaf, toolUseResult: { stdout: "redacted text" }, message: { role: "user", content } }, [], this.leaf);
    }
  }

  private compact(): void {
    const boundary = this.nextUuid();
    this.push({ ...this.templates.boundary, uuid: boundary, parentUuid: null, logicalParentUuid: this.leaf }, ["divider:compaction"], this.leaf);
    const summary = this.nextUuid();
    this.leaf = this.push({ ...this.templates.prompt, uuid: summary, parentUuid: boundary, isCompactSummary: true, message: { role: "user", content: "summary" } }, [], boundary);
  }

  private noise(which: number): void {
    const shapes = this.templates.suppressed[which % this.templates.suppressed.length] as readonly JsonRecord[];
    let parent = this.leaf;
    for (const shape of shapes) {
      const uuid = this.nextUuid();
      this.push({ ...shape, uuid, parentUuid: parent }, [], parent);
      parent = uuid;
      if (shape.isSidechain !== true) {
        this.leaf = uuid;
      }
    }
  }

  private rewind(back: number): void {
    const live = new Set<string>();
    for (let node = this.leaf; node !== null; node = this.parentOf.get(node) ?? null) {
      live.add(node);
    }
    const candidates = this.forkable.filter((entry) => live.has(entry.uuid) && entry.parent !== null);
    const target = candidates[candidates.length - 1 - (back % Math.max(1, candidates.length))];
    if (target !== undefined) {
      this.prompt(target.parent);
    }
  }
}

function generate(templates: Templates, operations: readonly Operation[]): Generated {
  const builder = new SessionBuilder(templates);
  for (const operation of operations) {
    builder.apply(operation);
  }
  return builder.result();
}

function summary(items: readonly TranscriptItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "divider") {
      return `divider:${item.reason}`;
    }
    const text = item.kind === "tool" ? `tool:${item.text ?? "pending"}` : `${item.kind}:${item.text}`;
    return item.abandoned ? `${text} (abandoned)` : text;
  });
}

const signal = new AbortController().signal;

/** A chat that pages its history and follows the file, keeping the highest revision of each item. */
class Consumer {
  public readonly held = new Map<string, TranscriptItem>();
  public pages = 0;
  public followPagesWithRepeats = 0;
  private anchorId: string | undefined;
  private followCursor: string | undefined;
  private readonly limit: number;

  public constructor(limit: number) {
    this.limit = limit;
  }

  public async sync(reader: ClaudeTranscriptReader): Promise<void> {
    if (this.followCursor === undefined) {
      const newest = await reader.read({ sessionId: SESSION_ID, direction: "after", limit: this.limit, signal });
      this.merge(newest.entries.map((entry) => entry.item));
      this.anchorId = newest.entries.at(-1)?.item.itemId;
      this.followCursor = newest.cursor;
      let cursor: string | undefined;
      for (let page = 0; page < 10_000; page += 1) {
        const older = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: this.limit, signal, ...(cursor === undefined ? {} : { cursor }) });
        this.merge(older.entries.map((entry) => entry.item));
        cursor = older.cursor;
        if (older.reachedEnd) {
          return;
        }
      }
      throw new Error("history never reached the start");
    }
    for (let page = 0; page < 10_000; page += 1) {
      const newer = await reader.read({ sessionId: SESSION_ID, direction: "after", limit: this.limit, signal, cursor: this.followCursor });
      this.checkFollowPage(newer.entries.map((entry) => entry.item.itemId));
      this.merge(newer.entries.map((entry) => entry.item));
      this.followCursor = newer.cursor;
      if (newer.reachedEnd) {
        return;
      }
    }
    throw new Error("the follow never reached the newest item");
  }

  // Repeats come first and end with the anchor, the last item the previous follow page showed; every
  // item after it is new, and a page with no repeat holds only new items.
  private checkFollowPage(itemIds: readonly string[]): void {
    const repeated = itemIds.map((itemId) => this.held.has(itemId));
    if (repeated.some(Boolean)) {
      this.followPagesWithRepeats += 1;
      const anchorPosition = this.anchorId === undefined ? -1 : itemIds.indexOf(this.anchorId);
      assert.ok(anchorPosition >= 0, "a follow page that repeats anything carries the anchor");
      assert.ok(repeated.slice(0, anchorPosition + 1).every(Boolean), "nothing new sits before the anchor");
      assert.ok(repeated.slice(anchorPosition + 1).every((isRepeat) => !isRepeat), "every item after the anchor is new");
    }
    this.anchorId = itemIds.at(-1) ?? this.anchorId;
  }

  private merge(items: readonly TranscriptItem[]): void {
    this.pages += 1;
    for (const item of items) {
      const kept = this.held.get(item.itemId);
      if (kept !== undefined && kept.revision === item.revision) {
        assert.deepEqual(item, kept, "one revision of an item always carries the same content");
      }
      if (kept === undefined || item.revision > kept.revision) {
        this.held.set(item.itemId, item);
      }
    }
  }
}

void test("model comparison: paged and followed reads at any page size match one pass and the independent model", async () => {
  const templates = await loadTemplates();
  const claudeHome = await mkdtemp(join(tmpdir(), "cairn-claude-mapping-property-"));
  const projectDirectory = join(claudeHome, "projects", "test-project");
  await mkdir(join(projectDirectory, SESSION_ID, "tool-results"), { recursive: true });
  const sessionPath = join(projectDirectory, `${SESSION_ID}.jsonl`);
  const newReader = (recordPageLimit: number): ClaudeTranscriptReader => new ClaudeTranscriptReader({
    openMask: transcriptMask([]),
    claudeHome,
    inlineClipBytes: 32_768,
    onDiagnostic: () => undefined,
    recordPageLimit,
  });
  const seen = { runs: 0, rewinds: 0, abandoned: 0, compactions: 0, mergedReplies: 0, halfLines: 0, restarts: 0, pages: 0, followPagesWithRepeats: 0 };
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(operationArbitrary, { minLength: 1, maxLength: 24 }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.nat(), { maxLength: 6 }),
        fc.boolean(),
        fc.boolean(),
        async (operations, pageLimit, recordPageLimit, splitSeeds, halfLine, restartMidway) => {
          const { records, expected } = generate(templates, operations);
          seen.runs += 1;
          seen.rewinds += expected.filter((label) => label === "divider:rewind").length;
          seen.abandoned += expected.filter((label) => label.endsWith("(abandoned)")).length;
          seen.compactions += expected.filter((label) => label === "divider:compaction").length;
          seen.mergedReplies += expected.filter((label) => label.startsWith("agent:") && label.includes("\n\n")).length;
          const lines = records.map((record) => `${JSON.stringify(record)}\n`);
          const splits = [...new Set(splitSeeds.map((seed) => seed % (lines.length + 1)))].sort((left, right) => left - right);
          await writeFile(sessionPath, "");
          let reader = newReader(recordPageLimit);
          const consumer = new Consumer(pageLimit);
          let written = 0;
          let heldHalf = "";
          for (const [position, split] of [...splits, lines.length].entries()) {
            const chunk = heldHalf + lines.slice(written, split).join("");
            const next = lines[split];
            // A chunk can end inside a line Claude Code has not finished writing.
            heldHalf = halfLine && next !== undefined ? next.slice(Math.floor(next.length / 2)) : "";
            seen.halfLines += heldHalf === "" ? 0 : 1;
            await appendFile(sessionPath, chunk + (heldHalf === "" || next === undefined ? "" : next.slice(0, Math.floor(next.length / 2))));
            written = heldHalf === "" ? split : split + 1;
            if (restartMidway && position === 1) {
              reader = newReader(recordPageLimit);
              seen.restarts += 1;
            }
            await consumer.sync(reader);
          }
          if (heldHalf !== "") {
            await appendFile(sessionPath, heldHalf + lines.slice(written).join(""));
          }
          await consumer.sync(reader);

          const onePass = await newReader(10_000).read({ sessionId: SESSION_ID, direction: "after", limit: 10_000, signal });
          const onePassItems = onePass.entries.map((entry) => entry.item);
          assert.deepEqual(summary(onePassItems), expected, "one pass matches the independent model");
          assert.deepEqual(onePassItems.map((item) => consumer.held.get(item.itemId)), onePassItems, "the paged and followed view matches one pass");
          assert.equal(consumer.held.size, onePassItems.length, "no item beyond the one-pass items was ever shown");
          seen.pages += consumer.pages;
          seen.followPagesWithRepeats += consumer.followPagesWithRepeats;
        },
      ),
      { numRuns: 150 },
    );
    // A property whose runs never held a rewind or a compaction would pass without testing either.
    for (const [shape, count] of Object.entries(seen)) {
      assert.ok(count > 0, `the generated sessions held at least one ${shape}`);
    }
    process.stdout.write(`# coverage ${JSON.stringify(seen)}\n`);
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
});
