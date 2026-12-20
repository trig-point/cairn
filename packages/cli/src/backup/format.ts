import { createHash } from "node:crypto";
import type { BackupRole } from "@cairn/host-service";

/**
 * The backup branch format, version 1. A branch holds one role's members plus three generated
 * files: `manifest.json` (content facts only, so an unchanged source builds an identical tree),
 * `.gitattributes` (bytes round-trip on every platform) and the role's `RESTORE.md`.
 */
export const BACKUP_FORMAT = "cairn-backup";
export const BACKUP_FORMAT_VERSION = 1;

export const MANIFEST_PATH = "manifest.json";
export const GITATTRIBUTES_PATH = ".gitattributes";
export const RESTORE_PATH = "RESTORE.md";
export const GENERATED_PATHS: readonly string[] = [MANIFEST_PATH, GITATTRIBUTES_PATH, RESTORE_PATH];
export const GITATTRIBUTES_TEXT = "* -text -filter -diff\n";

export const INBOX_MEMBER_PREFIX = "inbox/";
const STORE_MEMBER_PREFIX = "stores/";

export type RoleLayout = Readonly<{ stores: readonly string[]; inbox: boolean }>;

/** What each role's branch must hold; `verify` checks these whatever a manifest lists. */
export function roleLayout(role: BackupRole): RoleLayout {
  // Version 1's archive member name stays fixed; its source comes from corpus.databasePath.
  return role === "canonical"
    ? { stores: ["corpus-write-lock.db"], inbox: true }
    : { stores: ["aidb-hub.db"], inbox: false };
}

export function storeMemberPath(storeName: string): string {
  return `${STORE_MEMBER_PREFIX}${storeName}`;
}

export function inboxMemberPath(relativePath: string): string {
  return `${INBOX_MEMBER_PREFIX}${relativePath}`;
}

export function backupBranch(nodeId: string, role: BackupRole): string {
  return `backup/${nodeId}/${role}`;
}

export type ManifestMember = Readonly<{ path: string; size: number; sha256: string; blob: string }>;
export type ManifestStore = Readonly<{ name: string; path: string; integrity: "ok"; migrationVersion: number | null }>;

export type BackupManifest = Readonly<{
  format: typeof BACKUP_FORMAT;
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  role: BackupRole;
  nodeId: string;
  members: readonly ManifestMember[];
  stores: readonly ManifestStore[];
}>;

/** Fixed key order and sorted members, so the same content always renders the same bytes. */
export function renderManifest(manifest: BackupManifest): string {
  const ordered = {
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    role: manifest.role,
    nodeId: manifest.nodeId,
    members: [...manifest.members]
      .sort((first, second) => compareText(first.path, second.path))
      .map((member) => ({ path: member.path, size: member.size, sha256: member.sha256, blob: member.blob })),
    stores: [...manifest.stores]
      .sort((first, second) => compareText(first.name, second.name))
      .map((store) => ({ name: store.name, path: store.path, integrity: store.integrity, migrationVersion: store.migrationVersion })),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export type ManifestReading = Readonly<{ manifest: BackupManifest }> | Readonly<{ problem: string }>;

/** Reads a manifest far enough to trust its shape; anything else is a named problem. */
export function parseManifest(text: string): ManifestReading {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "manifest.json is not JSON" };
  }
  if (!isRecord(value) || value.format !== BACKUP_FORMAT) return { problem: "manifest.json carries no backup format marker" };
  if (value.formatVersion !== BACKUP_FORMAT_VERSION) {
    return { problem: `manifest.json has format version ${String(value.formatVersion)}, which this build does not read` };
  }
  if (value.role !== "canonical" && value.role !== "app-store") return { problem: "manifest.json names no known role" };
  if (typeof value.nodeId !== "string" || value.nodeId.length === 0) return { problem: "manifest.json names no node" };
  if (!Array.isArray(value.members) || !value.members.every(isMember)) return { problem: "manifest.json members are malformed" };
  if (!Array.isArray(value.stores) || !value.stores.every(isStore)) return { problem: "manifest.json stores are malformed" };
  return {
    manifest: {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      role: value.role,
      nodeId: value.nodeId,
      members: value.members,
      stores: value.stores,
    },
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Git's SHA-1 object ID for a blob, computed here so the pushed tree can be checked against it. */
export function gitBlobId(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${String(bytes.byteLength)}\0`).update(bytes).digest("hex");
}

function compareText(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0;
}

const CANONICAL_RESTORE = `# Restoring a Cairn backup: canonical role

This branch holds the canonical host's AIDB inbox (\`inbox/\`) and a consistent copy of
\`corpus-write-lock.db\` (\`stores/\`). Restore it onto the machine that becomes the canonical node.

1. Install Cairn with \`cairn install\`, so that this machine is the canonical node (its
   \`daemon.nodeId\` equals \`corpus.canonicalNodeId\`).
2. Stop the connector, every MCP server, and anything else that opens the write-lock store.
3. Fetch this branch and run
   \`cairn backup verify --source <clone> --branch <this branch> --extract <empty directory>\`.
   Restore only from that directory, and only when verify exits 0.
4. Remove any \`corpus-write-lock.db-wal\` and \`corpus-write-lock.db-shm\` beside the target store.
5. Copy \`stores/corpus-write-lock.db\` to the write-lock path Cairn resolves on this machine, and copy
   \`inbox/\` to \`<AIDB root>/_inbox\`.
6. Start the services, then promote a staged entry to confirm the inbox works.

The write-lock store's one row is kept only for diagnosis, so the restored store is complete as copied.
`;

const APP_STORE_RESTORE = `# Restoring a Cairn backup: app-store role

This optional role holds the SQLite store selected by \`corpus.databasePath\` in Cairn's config.
A normal install does not create this enrichment database. The version 1 archive member is named
\`stores/aidb-hub.db\` regardless of the source filename. It contains no inbox.

1. Stop every process that opens the configured database, including any replication service.
2. Fetch this branch and run
   \`cairn backup verify --source <clone> --branch <this branch> --extract <empty directory>\`.
   Restore only from that directory, and only when verify exits 0.
3. Remove the target database's \`-wal\` and \`-shm\` sidecars.
4. Copy \`stores/aidb-hub.db\` to \`corpus.databasePath\` in the target machine's Cairn config.
5. If you use a replication service, follow its restore procedure before restarting it. Version 1
   backups omit Litestream's internal tables.
6. Start the database's writers and readers.
`;

export function restoreText(role: BackupRole): string {
  return role === "canonical" ? CANONICAL_RESTORE : APP_STORE_RESTORE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMember(value: unknown): value is ManifestMember {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    Number.isSafeInteger(value.size) &&
    typeof value.sha256 === "string" &&
    typeof value.blob === "string"
  );
}

function isStore(value: unknown): value is ManifestStore {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.path === "string" &&
    value.integrity === "ok" &&
    (value.migrationVersion === null || Number.isSafeInteger(value.migrationVersion))
  );
}
