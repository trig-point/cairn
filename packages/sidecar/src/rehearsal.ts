import { once } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config-values";
import { migrateAppSurface } from "./app-surface/store.ts";
import { AgentMessageStore } from "./agent-message-store.ts";
import { openDesignDecisionProofs } from "./design-decision-candidate-store.ts";
import { openInbox } from "./director-inbox.ts";
import { TurnCheckpointStore } from "./feed/turn-checkpoint.ts";
import { openAsks } from "./operator-asks.ts";
import { openRulingsDatabase } from "./operator-rulings.ts";
import { openReadinessOpenPullsDatabase } from "./readiness-open-pulls-store.ts";
import { openSenderIdentityDatabase } from "./sender-identity.ts";
import { upgradeLaneAttempts } from "./spawn/reservations.ts";
import { createStaticWebHandler } from "./static-web.ts";
import { TrackedWorkStore } from "./tracked-work-store.ts";
import { WebhookStore } from "./webhook-store.ts";

const migrations = new Map<string, (path: string) => void>([
  ["tracked-work", path => {
    const result = TrackedWorkStore.open(path);
    if (result.kind !== "opened") throw new Error("Tracked work store is busy");
    result.store.close();
  }],
  ["operator-asks", path => openAsks(path).close()],
  ["operator-rulings", path => openRulingsDatabase(path).close()],
  ["readiness", path => openReadinessOpenPullsDatabase(path).close()],
  ["sender-identity", path => openSenderIdentityDatabase(path).close()],
  ["director-inbox", path => openInbox(path).close()],
  ["design-decision-proofs", path => openDesignDecisionProofs(path).close()],
  ["agent-messages", path => new AgentMessageStore(path).close()],
  ["lane-attempts", upgradeLaneAttempts],
  ["webhooks", path => WebhookStore.open(path).close()],
  ["turn-completions", path => {
    let failure: Error | undefined;
    const store = new TurnCheckpointStore({ path, onDiagnostic: (message, cause) => {
      if (cause !== undefined) failure = new Error(message, { cause });
    } });
    try { store.load(); } finally { store.close(); }
    if (failure !== undefined) throw failure;
  }],
  ["app-surface", path => {
    const database = new DatabaseSync(path);
    try { migrateAppSurface(database); } finally { database.close(); }
  }],
]);
const integrityOnly = new Set([
  "reset-news", "design-decision-notices", "workflow-changes", "pull-request-agents", "session-tickets",
  "readiness-starts", "lifted-stops", "pinned-sizes", "terminals", "start-attempts", "lane-copies", "corpus-operations",
  "notifications", "review-places", "review-history", "verification-packets",
]);
export const rehearsesStore = (name: string): boolean => migrations.has(name) || integrityOnly.has(name);
function checkStores(stores: string, storeName?: string): void {
  for (const entry of readdirSync(stores, { withFileTypes: true })) {
    const path = join(stores, entry.name), name = storeName ?? entry.name;
    if (!rehearsesStore(name)) throw new Error(`Unknown rehearsal store: ${name}`);
    if (entry.isDirectory() && storeName === undefined && (name === "start-attempts" || name === "lane-copies")) { checkStores(path, name); continue; }
    if (!entry.isFile() || lstatSync(path).nlink !== 1) throw new Error("Invalid rehearsal store");
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error(`Integrity check failed for ${name}`);
    } finally { database.close(); }
    migrations.get(name)?.(path);
  }
}
export async function rehearse(root: string | undefined, milliseconds: number): Promise<void> {
  if (root === undefined || !isAbsolute(root) || root !== process.env.HOME || root !== process.env.USERPROFILE
    || !Number.isSafeInteger(milliseconds) || milliseconds <= 0) throw new Error("Rehearsal requires a scratch home and deadline");
  const lifetime = setTimeout(() => process.exit(1), milliseconds);
  const stores = join(root, "stores");
  if (!lstatSync(root).isDirectory() || !lstatSync(stores).isDirectory()) throw new Error("Invalid rehearsal root");
  checkStores(stores);
  const web = await createStaticWebHandler(join(process.cwd(), "apps", "web", "dist"));
  const server = createServer((request, response) => {
    if (request.method !== "GET" || (request.url !== "/" && request.url !== SOURCE_REVISION_URL_PATH)) {
      response.writeHead(404).end();
      return;
    }
    void web(request, response);
  });
  const stop = () => { server.close(); server.closeAllConnections(); };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Rehearsal did not bind a port");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.on("error", stop);
  process.stdout.write(`rehearsal listening ${address.port}\n`);
  try { await once(server, "close"); }
  finally {
    clearTimeout(lifetime);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.stdout.off("error", stop);
  }
}
