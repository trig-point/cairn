import { linkDirectory, fileSymlinkSkip } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  parseConnectorFrame,
  parseSidecarFrame,
  type CorpusInboxRefusedResult,
  type CorpusPromoteActionPayload,
} from "@cairn/contract/fleet";
import { WriteError } from "@cairn/corpus-core/errors";
import { PromoteSecretScanFailedError } from "@cairn/corpus-core/inbox";
import { InProcessCorpusInbox } from "../src/corpus/inbox.ts";
import { createCanonicalCorpusInbox } from "../src/corpus/inbox-factory.ts";
import { canonicalCorpusInbox } from "../src/corpus/canonical-inbox.ts";
import type { CorpusInboxPort } from "../src/corpus/inbox-port.ts";
import { canonicalCorpus, sha256, type CanonicalCorpus } from "./support/canonical-corpus.mts";

const signal = new AbortController().signal;
const CREATE = "_global/personal/proj/new-doc.md";
const LIVE = "_global/personal/proj/notes.md";
const LIVE_BODY = "---\nsource: mcp:test\n---\n# Notes\n\nfirst line\nsecond line\n";
const EDITED_BODY = "# Notes\n\nfirst line\nchanged line\n";
const RESEARCH_DOCUMENT = "---\ntitle: Research\ntrust: untrusted\n---\n# Research";

async function exists(path: string): Promise<boolean> {
  return await access(path).then(() => true, () => false);
}

function staged(promotesTo: string): string {
  return `_inbox/${promotesTo}`;
}

function promotePayload(promotesTo: string, overrides: Partial<CorpusPromoteActionPayload> = {}): CorpusPromoteActionPayload {
  return { stagedRelativePath: staged(promotesTo), allowWipe: false, ...overrides };
}

async function withInbox(run: (corpus: CanonicalCorpus, inbox: CorpusInboxPort) => Promise<void>): Promise<void> {
  const corpus = await canonicalCorpus();
  process.env.AIDB_ROOT = corpus.root;
  try {
    await run(corpus, createCanonicalCorpusInbox(process.env));
  } finally {
    await corpus.dispose();
  }
}

function stageUpdate(corpus: CanonicalCorpus, base: string, next: string): Promise<string> {
  return corpus.stage(
    LIVE,
    `---\nsource: mcp:test\ninbox_op: update\nupdates_path: ${LIVE}\nbase_sha256: ${sha256(base)}\n---\n${next}`,
  );
}

void test("the listing carries each staged entry, with typed diff rows for an update and none for a create", async () => {
  await withInbox(async (corpus, inbox) => {
    const createText = "---\nsource: mcp:test\nstaged_at: 2026-09-24T05:00:00.000Z\ninbox_status: Idea\n---\n# New doc\n";
    await corpus.stage(CREATE, createText);
    await corpus.putLive(LIVE, LIVE_BODY);
    await stageUpdate(corpus, LIVE_BODY, EDITED_BODY);

    const result = await inbox.list(signal);
    assert.equal(result.outcome, "listed");
    if (result.outcome !== "listed") {
      return;
    }
    const byPath = new Map(result.entries.map((entry) => [entry.stagedRelativePath, entry]));
    const create = byPath.get(staged(CREATE));
    assert.deepEqual(create && { ...create, modifiedAt: "checked below" }, {
      stagedRelativePath: staged(CREATE),
      promotesTo: CREATE,
      title: "New doc",
      op: "create",
      source: "mcp:test",
      stagedAt: "2026-09-24T05:00:00.000Z",
      updatesPath: null,
      baseSha256: null,
      proposedTopics: [],
      proposedStatus: "Idea",
      clearProposedStatus: false,
      modifiedAt: "checked below",
      bytes: Buffer.byteLength(createText),
      contentSha256: sha256(createText),
      diff: null,
      stagedBody: createText,
      stagedBodyTruncated: false,
    });
    assert.match(create?.modifiedAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
    const update = byPath.get(staged(LIVE));
    assert.equal(update?.op, "update");
    assert.equal(update?.baseSha256, sha256(LIVE_BODY));
    assert.equal(update?.stagedBody, null);
    assert.equal(update?.stagedBodyTruncated, false);
    // Live against the staged bytes with the three staging control keys removed.
    assert.deepEqual(update?.diff, [
      { type: "ctx", text: "---" },
      { type: "ctx", text: "source: mcp:test" },
      { type: "ctx", text: "---" },
      { type: "ctx", text: "# Notes" },
      { type: "ctx", text: "" },
      { type: "ctx", text: "first line" },
      { type: "del", text: "second line" },
      { type: "add", text: "changed line" },
    ]);
  });
});

void test("a promotion refusal keeps its kind and hides absolute filesystem paths", async () => {
  await withInbox(async (corpus, inbox) => {
    const result = await inbox.promote(
      { stagedRelativePath: "../../outside.md", allowWipe: false },
      signal,
    );

    assert.equal(result.outcome, "inbox-refused");
    if (result.outcome !== "inbox-refused") return;
    assert.equal(result.refusal, "outside-inbox");
    assert.equal(result.detail, "[path redacted] is not a staged markdown file under [path redacted]");
    assert.equal(result.detail.includes(corpus.root), false);
  });
});

for (const [kind, promotesTo] of [
  ["a Windows drive-letter segment", "0/C:/D:_/outside.md"],
  ["a colon in the file name", "_global/personal/proj/notes:v2.md"],
] as const) {
  void test(
    `a staged id with ${kind} is refused as outside the inbox, with no paths and nothing written`,
    { skip: process.platform === "win32" ? "NTFS cannot hold this staged file name" : false },
    async () => {
      await withInbox(async (corpus, inbox) => {
        const stagedPath = await corpus.stage(promotesTo, "---\nsource: mcp:test\n---\n# Outside\n");

        const result = await inbox.promote(promotePayload(promotesTo), signal);

        assert.equal(result.outcome, "inbox-refused");
        if (result.outcome !== "inbox-refused") return;
        assert.equal(result.refusal, "outside-inbox");
        assert.equal(result.detail.includes(corpus.root), false);
        assert.equal(await exists(join(corpus.root, ...promotesTo.split("/"))), false);
        assert.equal(await exists(stagedPath), true);
      });
    },
  );
}

void test("browser inbox listing refusals preserve their kind and reason without paths", async () => {
  await withInbox(async (corpus, inbox) => {
    const aliasPath = join(corpus.root, "CAI-2073-sentinel-list");
    const inboxPath = join(corpus.root, "_inbox");
    await mkdir(aliasPath, { recursive: true });
    await rm(inboxPath, { recursive: true, force: true });
    await linkDirectory(aliasPath, inboxPath);

    const result = await inbox.list(signal);
    assert.equal(result.outcome, "inbox-refused");
    if (result.outcome !== "inbox-refused") return;
    assert.equal(result.refusal, "outside-inbox");
    assert.match(result.detail, /resolves to/u);
    assert.equal(result.detail.includes("CAI-2073-sentinel"), false);
  });
});

void test("browser inbox discard refusals preserve their kind and reason without paths", { skip: fileSymlinkSkip }, async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedRelativePath = "_inbox/CAI-2073-sentinel-discard.md";
    const stagedPath = join(corpus.root, ...stagedRelativePath.split("/"));
    const livePath = join(corpus.root, "CAI-2073-sentinel-live.md");
    await mkdir(join(corpus.root, "_inbox"), { recursive: true });
    await writeFile(livePath, "# Live document\n", "utf8");
    await symlink(livePath, stagedPath);

    const result = await inbox.discard({ stagedRelativePath }, signal);
    assert.equal(result.outcome, "inbox-refused");
    if (result.outcome !== "inbox-refused") return;
    assert.equal(result.refusal, "outside-inbox");
    assert.match(result.detail, /resolves to/u);
    assert.match(result.detail, /outside/u);
    assert.equal(result.detail.includes("CAI-2073-sentinel"), false);
  });
});

void test("a promote lands the staged create in the live tree and removes the staged copy", async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedPath = await corpus.stage(CREATE, "---\nsource: mcp:test\ntrust: untrusted\n---\n# New doc\n");
    assert.deepEqual(await inbox.promote(promotePayload(CREATE), signal), {
      outcome: "promoted",
      promoted: {
        stagedRelativePath: staged(CREATE),
        promotesTo: CREATE,
        stagedCleanupFailed: false,
        lockReleaseFailed: false,
        proposals: { topicsApplied: [], topicsSkipped: [], topicsFailed: [], statusApplied: null, statusCleared: false },
      },
    });
    assert.equal(await readFile(join(corpus.root, CREATE), "utf8"), "---\nsource: mcp:test\ntrust: trusted\n---\n# New doc\n");
    assert.equal(await exists(stagedPath), false);
  });
});

void test("a promote applies the live proposed topic and the proposed status, skips the missing topic, and says so in the reply", async () => {
  await withInbox(async (corpus, inbox) => {
    await corpus.putLive("_topics/cairn-web.md", "---\ntitle: Cairn web\ndocs:\ntickets:\n---\n");
    await corpus.stage(CREATE, "---\nsource: mcp:test\ninbox_topics: cairn-web, not-live\ninbox_status: Reference\n---\n# New doc\n");

    const result = await inbox.promote(promotePayload(CREATE), signal);

    assert.deepEqual(result.outcome === "promoted" ? result.promoted.proposals : result, {
      topicsApplied: ["cairn-web"],
      topicsSkipped: ["not-live"],
      topicsFailed: [],
      statusApplied: "Reference",
      statusCleared: false,
    });
    assert.equal(await readFile(join(corpus.root, CREATE), "utf8"), "---\nsource: mcp:test\nstatus: Reference\n---\n# New doc\n");
    assert.match(await readFile(join(corpus.root, "_topics/cairn-web.md"), "utf8"), /docs:\n {2}- "?_global\/personal\/proj\/new-doc\.md"?\n/u);
  });
});

void test("the second terminal action on an entry is refused entry-not-found, in either order", async () => {
  await withInbox(async (corpus, inbox) => {
    const notFound: CorpusInboxRefusedResult = {
      outcome: "inbox-refused",
      refusal: "entry-not-found",
      detail: `no staged entry at ${staged(CREATE)}: already promoted, discarded, or never staged`,
      researchGate: null,
      secretScan: null,
    };
    await corpus.stage(CREATE, "# New doc\n");
    assert.equal((await inbox.promote(promotePayload(CREATE), signal)).outcome, "promoted");
    assert.deepEqual(await inbox.promote(promotePayload(CREATE), signal), notFound);
    assert.deepEqual(await inbox.discard({ stagedRelativePath: staged(CREATE) }, signal), notFound);

    const otherPath = await corpus.stage("_global/personal/proj/other.md", "# Other\n");
    const other = "_global/personal/proj/other.md";
    assert.deepEqual(await inbox.discard({ stagedRelativePath: staged(other) }, signal), {
      outcome: "discarded",
      stagedRelativePath: staged(other),
    });
    assert.equal(await exists(otherPath), false);
    assert.equal(await exists(join(corpus.root, other)), false);
    assert.equal((await inbox.discard({ stagedRelativePath: staged(other) }, signal)).outcome, "inbox-refused");
    assert.deepEqual(await inbox.promote(promotePayload(other), signal), {
      ...notFound,
      detail: `no staged entry at ${staged(other)}: already promoted, discarded, or never staged`,
    });
  });
});

void test("a busy promotion returns a retryable refusal and leaves the staged file intact", async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedText = "# Waiting to publish\n";
    const stagedPath = await corpus.stage(CREATE, stagedText);
    const databasePath = join(corpus.scratch, "write-lock.db");
    const previousLock = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
    const database = new DatabaseSync(databasePath);
    process.env.CAIRN_CORPUS_WRITE_LOCK_DB = databasePath;
    try {
      database.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
      const result = await inbox.promote(promotePayload(CREATE), signal);
      assert.deepEqual(result, { outcome: "inbox-refused", refusal: "stale", detail: "Corpus is busy. Try again.", researchGate: null, secretScan: null });
      assert.equal(await readFile(stagedPath, "utf8"), stagedText);
      assert.equal(await exists(join(corpus.root, CREATE)), false);
    } finally {
      database.close();
      if (previousLock === undefined) delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
      else process.env.CAIRN_CORPUS_WRITE_LOCK_DB = previousLock;
    }
  });
});

void test("an update promotes through the checked replace, and refuses stale, wipe and collision typed", async () => {
  await withInbox(async (corpus, inbox) => {
    await corpus.putLive(LIVE, LIVE_BODY);
    await stageUpdate(corpus, LIVE_BODY, EDITED_BODY);
    assert.equal((await inbox.promote(promotePayload(LIVE), signal)).outcome, "promoted");
    assert.match(await readFile(join(corpus.root, LIVE), "utf8"), /changed line/u);

    await stageUpdate(corpus, LIVE_BODY, EDITED_BODY);
    const stale = await inbox.promote(promotePayload(LIVE), signal);
    assert.equal(stale.outcome === "inbox-refused" && stale.refusal, "stale");
    assert.ok(stale.outcome === "inbox-refused" && stale.detail.includes("regenerate the update"));

    const racingInbox = new InProcessCorpusInbox({
      root: corpus.root,
      promoteEntry: () => Promise.reject(new WriteError("STAGED_DOC_CONFLICT", "The staged document changed. Refresh and retry.")),
    });
    const stagedConflict = await racingInbox.promote(promotePayload(LIVE));
    assert.equal(stagedConflict.outcome === "inbox-refused" && stagedConflict.refusal, "stale");
    assert.ok(stagedConflict.outcome === "inbox-refused" && stagedConflict.detail.startsWith("[STAGED_DOC_CONFLICT] "));

    const bigBody = `# Notes\n\n${"a long paragraph line\n".repeat(200)}`;
    await corpus.putLive(LIVE, bigBody);
    await stageUpdate(corpus, bigBody, "# Notes\n\nstub\n");
    const wipe = await inbox.promote(promotePayload(LIVE), signal);
    assert.equal(wipe.outcome === "inbox-refused" && wipe.refusal, "wipe");
    assert.equal(await readFile(join(corpus.root, LIVE), "utf8"), bigBody);
    assert.equal((await inbox.promote(promotePayload(LIVE, { allowWipe: true }), signal)).outcome, "promoted");

    await corpus.putLive(CREATE, "# Already live\n");
    await corpus.stage(CREATE, "# New doc\n");
    const collision = await inbox.promote(promotePayload(CREATE), signal);
    assert.equal(collision.outcome === "inbox-refused" && collision.refusal, "collision");
  });
});

void test("a staged path outside the inbox is refused outside-inbox and touches nothing", async () => {
  await withInbox(async (corpus, inbox) => {
    await corpus.putLive(LIVE, LIVE_BODY);
    for (const stagedRelativePath of ["_inbox/../_global/personal/proj/notes.md", LIVE]) {
      const promote = await inbox.promote({ stagedRelativePath, allowWipe: false }, signal);
      assert.equal(promote.outcome === "inbox-refused" && promote.refusal, "outside-inbox", stagedRelativePath);
      const discard = await inbox.discard({ stagedRelativePath }, signal);
      assert.equal(discard.outcome === "inbox-refused" && discard.refusal, "outside-inbox", stagedRelativePath);
    }
    assert.equal(await readFile(join(corpus.root, LIVE), "utf8"), LIVE_BODY);
  });
});

void test("a machine the corpus config does not name canonical is refused by the write guard first", async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedPath = await corpus.stage(CREATE, "# New doc\n");
    await corpus.authorize("some-other-host");
    const guard = { outcome: "guard-refused", refusal: "not-canonical-host" };
    assert.deepEqual(await inbox.list(signal), guard);
    assert.deepEqual(await inbox.promote(promotePayload(CREATE), signal), guard);
    assert.deepEqual(await inbox.discard({ stagedRelativePath: staged(CREATE) }, signal), guard);
    assert.deepEqual(await inbox.discard({ stagedRelativePath: staged("never/staged.md") }, signal), guard);
    assert.equal(await exists(stagedPath), true);
  });
});

const ESCAPING_DISCARD = "_inbox/../_global/personal/missing.md";

void test("a discard path that leaves the inbox is refused outside-inbox when nothing sits there", async () => {
  await withInbox(async (_corpus, inbox) => {
    const result = await inbox.discard({ stagedRelativePath: ESCAPING_DISCARD }, signal);
    assert.equal(result.outcome === "inbox-refused" && result.refusal, "outside-inbox");
  });
});

function researchPath(name: string): string {
  return `_global/personal/cairn/${name}-research.md`;
}

function promoteOverTheWire(promotesTo: string, retiredFields: Readonly<Record<string, unknown>>): CorpusPromoteActionPayload {
  const frame = parseSidecarFrame(JSON.stringify({
    type: "connector.action.request", requestId: "request-1", nodeId: "node-canonical",
    budgetMs: 1_000, fence: 1, daemonGeneration: 1, action: "corpus.promote",
    payload: { ...promotePayload(promotesTo), ...retiredFields },
  }));
  assert.ok(frame.type === "connector.action.request" && frame.action === "corpus.promote");
  assert.deepEqual(frame.payload, { stagedRelativePath: staged(promotesTo), allowWipe: false });
  return frame.payload;
}

void test("research evidence does not gate promotion or add verification records", async () => {
  await withInbox(async (corpus, inbox) => {
    for (const name of ["blocked", "allowed", "edited"]) {
      const stagedPath = await corpus.stage(researchPath(name), RESEARCH_DOCUMENT);
      const result = await inbox.promote(promotePayload(researchPath(name)), signal);
      assert.equal(result.outcome, "promoted");
      assert.equal(await readFile(join(corpus.root, researchPath(name)), "utf8"), RESEARCH_DOCUMENT.replace("trust: untrusted", "trust: trusted"));
      assert.equal(await exists(stagedPath), false);
    }
  });
});

void test("a promotion ignores a research override carried by the existing wire contract", async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedPath = await corpus.stage(researchPath("allowed"), RESEARCH_DOCUMENT);
    const staleTarget = {
      fingerprint: { documentId: researchPath("allowed"), fanout: null, verification: null, ledger: null },
      clusters: [], stagedSha256: "1".repeat(64), verdictKind: "block", unavailableReason: null,
    };
    const result = await inbox.promote(promoteOverTheWire(researchPath("allowed"), { researchOverride: { identity: "operator@cairn.invalid", reason: "checked the sources by hand", expected: staleTarget } }), signal);
    assert.equal(result.outcome, "promoted");
    assert.equal(await readFile(join(corpus.root, researchPath("allowed")), "utf8"), RESEARCH_DOCUMENT.replace("trust: untrusted", "trust: trusted"));
    assert.equal(await exists(stagedPath), false);
  });
});

void test("passed evidence promotes through the real filesystem and the canonical inbox", async (context) => {
  await withInbox(async (corpus, inbox) => {
    const documentId = "reports/passed-evidence-research.md";
    const content = "---\nsource: mcp:test\n---\n# Research\n\nChecked evidence.\n";
    await corpus.stage(documentId, content);
    const control = await inbox.promote(promotePayload(documentId), signal);
    assert.equal(control.outcome, "promoted");
    await rm(join(corpus.root, documentId));
    await corpus.stage(documentId, content);
    const canonical = await canonicalCorpusInbox("canonical", "canonical");
    assert.ok(canonical);
    const result = await canonical.promote(promoteOverTheWire(documentId, { researchEvidence: { kind: "passed" } }), signal);
    assert.equal(result.outcome, "promoted");
    assert.equal(await readFile(join(corpus.root, documentId), "utf8"), content);
    await assert.rejects(readFile(join(corpus.root, staged(documentId))), { code: "ENOENT" });
    context.diagnostic(`smoke direct=${control.outcome} canonical=${result.outcome}`);
  });
});

void test("passed, unread, unknown and omitted evidence do not change promotion", async () => {
  await withInbox(async (corpus) => {
    const inbox: CorpusInboxPort = new InProcessCorpusInbox({ root: corpus.root });
    const notePayload = promotePayload("notes/standup.md");
    for (const value of [{ kind: "passed" }, { kind: "unread", reason: "offline" }, { kind: "future-kind" }, undefined]) {
      await corpus.stage("notes/standup.md", "# Standup\n");
      const result = await inbox.promote(promoteOverTheWire("notes/standup.md", { researchEvidence: value }), signal);
      assert.equal(result.outcome, "promoted");
      assert.equal(await readFile(join(corpus.root, "notes/standup.md"), "utf8"), "# Standup\n");
      await assert.rejects(readFile(join(corpus.root, notePayload.stagedRelativePath)), { code: "ENOENT" });
      await rm(join(corpus.root, "notes/standup.md"));
    }
  });
});

// Built at run time so no credential-shaped literal sits in the source.
const TOKEN = `${"gh"}${"p_"}${"Mn6".repeat(12)}`;

/** The refusal as the sidecar receives it: serialized into a reply frame and parsed back. */
function throughReplyFrame(result: unknown): Readonly<{ frame: string; parsed: unknown }> {
  const frame = JSON.stringify({ type: "connector.action.reply", requestId: "request-1", action: "corpus.promote", outcome: "ok", result });
  const parsed = parseConnectorFrame(frame);
  assert.ok(parsed.type === "connector.action.reply" && parsed.outcome === "ok");
  return { frame, parsed: parsed.result };
}

void test("an entry whose content fails the rescan stays staged, refused secret-detected with the finding named (CAI-2067)", async () => {
  await withInbox(async (corpus, inbox) => {
    const stagedText = `---\nsource: mcp:test\ntrust: untrusted\n---\n# New doc\n\nkey ${TOKEN}\n`;
    const stagedPath = await corpus.stage(CREATE, stagedText);

    const result = await inbox.promote(promotePayload(CREATE), signal);

    assert.deepEqual(result, {
      outcome: "inbox-refused",
      refusal: "secret-detected",
      detail: "not promoted: this entry contains token-like content (GitHub personal access token at line 7). "
        + "Edit the staged entry so the match is gone, or discard it.",
      researchGate: null,
      secretScan: {
        findings: [{ kind: "GitHub personal access token", where: "text", line: 7, column: null }],
        topicProposal: false,
        destinationSha256: sha256(CREATE),
        destinationDisplay: CREATE,
      },
    });
    assert.equal(await readFile(stagedPath, "utf8"), stagedText);
    assert.equal(await exists(join(corpus.root, CREATE)), false);
    const { frame, parsed } = throughReplyFrame(result);
    assert.ok(typeof parsed === "object" && parsed !== null);
    assert.equal("researchGate" in parsed, false);
    assert.deepEqual({ ...(parsed as Record<string, unknown>), researchGate: null }, result);
    assert.equal(frame.includes(TOKEN), false);
  });
});

void test("a token in the destination path or in a frontmatter key never reaches the refusal frame (CAI-2067)", async () => {
  const pathOnly = `_global/personal/proj/${TOKEN}.md`;
  const cases = [
    [pathOnly, "---\nsource: mcp:test\n---\n# Clean\n"],
    [CREATE, `---\nsource: mcp:test\n${TOKEN}: yes\n---\n# New doc\n`],
    [CREATE, `---\nsource: mcp:test\n${TOKEN}:\n  child: value\n---\n# New doc\n`],
  ] as const;
  for (const [promotesTo, stagedText] of cases) {
    await withInbox(async (corpus, inbox) => {
      const stagedPath = await corpus.stage(promotesTo, stagedText);

      const result = await inbox.promote(promotePayload(promotesTo), signal);

      assert.equal(result.outcome === "inbox-refused" && result.refusal, "secret-detected");
      const { frame } = throughReplyFrame(result);
      assert.equal(frame.includes(TOKEN), false, frame);
      assert.equal(await readFile(stagedPath, "utf8"), stagedText);
      assert.equal(await exists(join(corpus.root, promotesTo)), false);
      if (promotesTo === pathOnly && result.outcome === "inbox-refused") {
        assert.deepEqual(result.secretScan, {
          findings: [{ kind: "GitHub personal access token", where: "path", line: null, column: null }],
          topicProposal: false,
          destinationSha256: sha256(pathOnly),
          destinationDisplay: "_global/personal/proj/‹redacted:GitHub personal access token›.md",
        });
      }
    });
  }
});

void test("a scanner failure at promotion leaves the entry staged, refused secret-scan-failed across the connector (CAI-2067)", async () => {
  await withInbox(async (corpus) => {
    const stagedText = "---\nsource: mcp:test\n---\n# New doc\n";
    const stagedPath = await corpus.stage(CREATE, stagedText);
    const inbox = new InProcessCorpusInbox({
      root: corpus.root,
      // Stands in for the publisher when its scanner throws, which happens before anything is written.
      promoteEntry: () => Promise.reject(new PromoteSecretScanFailedError(new Error("scanner exploded"))),
    });

    const result = await inbox.promote(promotePayload(CREATE));

    assert.deepEqual(result, {
      outcome: "inbox-refused",
      refusal: "secret-scan-failed",
      detail: "not promoted: the secret scan could not run; the entry is still staged",
      researchGate: null,
      secretScan: null,
    });
    assert.equal(await readFile(stagedPath, "utf8"), stagedText);
    assert.equal(await exists(join(corpus.root, CREATE)), false);
    const { parsed } = throughReplyFrame(result);
    assert.ok(typeof parsed === "object" && parsed !== null);
    assert.equal("researchGate" in parsed, false);
    assert.deepEqual({ ...parsed, researchGate: null }, result);
  });
});

void test("a clean entry promotes through the rescan (CAI-2067)", async () => {
  await withInbox(async (corpus, inbox) => {
    await corpus.stage(CREATE, "---\nsource: mcp:test\ntrust: untrusted\n---\n# New doc\n");

    const result = await inbox.promote(promotePayload(CREATE), signal);

    assert.equal(result.outcome, "promoted");
    assert.equal(await readFile(join(corpus.root, CREATE), "utf8"), "---\nsource: mcp:test\ntrust: trusted\n---\n# New doc\n");
  });
});
