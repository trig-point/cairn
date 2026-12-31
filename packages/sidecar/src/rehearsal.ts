import { once } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config-values";
import { migrateAppSurface } from "./app-surface/store.ts";
import { AgentMessageStore } from "./agent-message-store.ts";
import { openInbox } from "./director-inbox.ts";
import { TurnCheckpointStore } from "./feed/turn-checkpoint.ts";
import { openAsks } from "./operator-asks.ts";
import { openRulingsDatabase } from "./operator-rulings.ts";
import { openReadinessOpenPullsDatabase } from "./readiness-open-pulls-store.ts";
import { openSenderIdentityDatabase } from "./sender-identity.ts";
import { LaneReservations } from "./spawn/reservations.ts";
import { createStaticWebHandler } from "./static-web.ts";
import { TrackedWorkStore } from "./tracked-work-store.ts";
import { WebhookStore } from "./webhook-store.ts";

function migrate(name: string, path: string): void {
  switch (name) {
    case "tracked-work": {
      const result = TrackedWorkStore.open(path);
      if (result.kind !== "opened") throw new Error("Tracked work store is busy");
      return result.store.close();
    }
    case "operator-asks": return openAsks(path).close();
    case "operator-rulings": return openRulingsDatabase(path).close();
    case "readiness": return openReadinessOpenPullsDatabase(path).close();
    case "sender-identity": return openSenderIdentityDatabase(path).close();
    case "director-inbox": return openInbox(path).close();
    case "agent-messages": return new AgentMessageStore(path).close();
    case "lane-attempts": return LaneReservations.open(path, undefined, () => { throw new Error("No fleet in rehearsal"); }, () => undefined).close();
    case "webhooks": return WebhookStore.open(path).close();
    case "turn-completions": {
      const store = new TurnCheckpointStore({ path, onDiagnostic: (message, cause) => { throw new Error(message, { cause }); } });
      try { store.load(); } finally { store.close(); }
      return;
    }
    case "app-surface": {
      const database = new DatabaseSync(path);
      try { migrateAppSurface(database); } finally { database.close(); }
    }
  }
}

function checkStores(stores: string, directory = stores): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { checkStores(stores, path); continue; }
    if (!entry.isFile() || lstatSync(path).nlink !== 1) throw new Error("Invalid rehearsal store");
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error(`Integrity check failed for ${entry.name}`);
    } finally { database.close(); }
    if (directory === stores) migrate(entry.name, path);
  }
}

/** This entry point has no live config, host lock, network clients or background jobs. */
export async function rehearse(root: string | undefined, milliseconds: number): Promise<void> {
  if (root === undefined || !isAbsolute(root) || root !== process.env.HOME || root !== process.env.USERPROFILE
    || !Number.isSafeInteger(milliseconds) || milliseconds <= 0) throw new Error("Rehearsal requires a scratch home and deadline");
  const lifetime = setTimeout(() => process.exit(1), milliseconds);
  lifetime.unref();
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
