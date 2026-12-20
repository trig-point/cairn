import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortHostname as productShortHostname } from "@cairn/corpus-core/corpus-write-guard";
import type { CorpusWriteActionPayload } from "@cairn/contract/fleet";
import type { PublisherCommand } from "../src/corpus/mcp-stdio.ts";

/** The publisher's own environment interface: its root override and its corpus config path. */
const PUBLISHER_ROOT_ENV = "AIDB_ROOT";
const PUBLISHER_CONFIG_ENV = "AIDB_CORPUS_CONFIG";
const SNAPSHOT_MARKER_FILENAME = ".snapshot.json";

export type PublisherSandbox = Readonly<{
  authoringRoot: string;
  environment: NodeJS.ProcessEnv;
  remove(): void;
}>;

export type SandboxOptions = Readonly<{
  canonicalHost?: string;
  snapshotMarker?: boolean;
}>;

/** Resolves the bundle named on the command line, refusing to run without a real one. */
export function publisherCommandFrom(argv: readonly string[]): PublisherCommand {
  const serverPath = argv[2];
  if (serverPath === undefined || serverPath.length === 0) {
    throw new Error("usage: <script> <path-to-installed-publisher-server.mjs>");
  }
  if (!existsSync(serverPath)) {
    throw new Error(`the publisher bundle ${serverPath} does not exist`);
  }
  return { nodePath: process.execPath, serverPath: realpathSync(serverPath) };
}

export function shortHostname(): string {
  return productShortHostname();
}

/**
 * A temporary authoring root and corpus config that make this machine the canonical pair, so a
 * real bundle writes into a directory the run owns and deletes. One live note is seeded so an
 * update of a live document has something to stage against.
 */
export function createPublisherSandbox(options: SandboxOptions = {}): PublisherSandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cairn-publisher-sandbox-")));
  const authoringRoot = join(base, "authoring");
  const corpusHome = join(base, "corpus-home");
  mkdirSync(join(authoringRoot, "_topics"), { recursive: true });
  mkdirSync(join(authoringRoot, "_global", "personal", "cairn"), { recursive: true });
  mkdirSync(join(corpusHome, "snapshots"), { recursive: true });
  writeFileSync(
    join(authoringRoot, "_global", "personal", "cairn", "2026-09-23-seed-notes.md"),
    "# Seed\n\n## Summary\n\nThe live note an update stages against.\n",
  );
  if (options.snapshotMarker === true) {
    writeFileSync(join(authoringRoot, SNAPSHOT_MARKER_FILENAME), "{}\n");
  }
  const configPath = join(base, "corpus-config.json");
  writeFileSync(configPath, JSON.stringify({
    corpusHome,
    remoteUrl: `file://${join(base, "remote")}`,
    fetchIntervalMinutes: 5,
    freshnessWindowMinutes: 60,
    canonical: { host: options.canonicalHost ?? shortHostname(), authoringRoot },
  }));
  return {
    authoringRoot,
    environment: {
      ...process.env,
      [PUBLISHER_ROOT_ENV]: authoringRoot,
      [PUBLISHER_CONFIG_ENV]: configPath,
    },
    remove: () => rmSync(base, { recursive: true, force: true }),
  };
}

export const SANDBOX_SOURCE = "cairn-plane:owner:sandbox-owner";

const HANDOFF_CONTENT = [
  "---",
  "ConventionVersion: 1",
  "Author: cairn-publisher-sandbox",
  "Written: 2026-09-23",
  "Branch: none",
  "PR: none",
  "Verified: 2026-09-23",
  "Expires: 2026-10-23",
  "Modality: human-to-human",
  "Supersedes: none",
  "AuthoritativeSrc: this-doc",
  "DataClass: internal",
  "---",
  "# Sandbox handoff",
  "",
  "A handoff published by the sandbox run.",
  "",
].join("\n");

/** One payload per kind, in an order where each later call finds what the earlier one staged. */
export const SANDBOX_PAYLOADS = {
  write: {
    kind: "write",
    relativePath: "_global/personal/cairn/2026-09-23-sandbox-notes.md",
    content: "# Sandbox\n\n## Summary\n\nA note staged by the sandbox run.\n",
    source: SANDBOX_SOURCE,
  },
  updateInPlace: {
    kind: "update",
    relativePath: "_inbox/_global/personal/cairn/2026-09-23-sandbox-notes.md",
    mode: "replace-section",
    section: "Summary",
    content: "The staged note, revised in place.\n",
    source: SANDBOX_SOURCE,
  },
  updateStaged: {
    kind: "update",
    relativePath: "_global/personal/cairn/2026-09-23-seed-notes.md",
    mode: "append-section",
    section: "Summary",
    content: "An appended line staged against the live note.\n",
    source: SANDBOX_SOURCE,
  },
  topicProposal: {
    kind: "topic-proposal",
    slug: "sandbox-topic",
    title: "Sandbox topic",
    description: "A topic proposed by the sandbox run.",
    source: SANDBOX_SOURCE,
  },
  handoffCreate: {
    kind: "handoff-create",
    relativePath: "_global/personal/cairn/handoffs/2026-09-23-sandbox-handoff.md",
    content: HANDOFF_CONTENT,
    scope: "subject:cairn-publisher-sandbox",
    summary: "Sandbox handoff",
    source: SANDBOX_SOURCE,
  },
  unknownTopic: {
    kind: "write",
    relativePath: "_global/personal/cairn/2026-09-23-sandbox-topic-notes.md",
    content: "# Sandbox\n",
    source: SANDBOX_SOURCE,
    topics: ["no-such-topic"],
  },
  missingSection: {
    kind: "update",
    relativePath: "_inbox/_global/personal/cairn/2026-09-23-sandbox-notes.md",
    mode: "replace-section",
    section: "Absent heading",
    content: "Nothing to replace.\n",
    source: SANDBOX_SOURCE,
  },
} as const satisfies Readonly<Record<string, CorpusWriteActionPayload>>;
