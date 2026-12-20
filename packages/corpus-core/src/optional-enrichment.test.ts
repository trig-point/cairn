import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {buildInstallConfig} from "@cairn/contract/install-config";
import {resolveConfigFilePath} from "@cairn/contract/config";
import {clearCorpusCache} from "./corpus.ts";
import {getAuditTrail, getDocStatus, resolveDbPath} from "./db-read.ts";
import {getDoc} from "./read.ts";

let home: string;
let configPath: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "cairn-enrichment-"));
	const environment = {HOME: home, XDG_CONFIG_HOME: join(home, "config")};
	configPath = resolveConfigFilePath(environment);
	for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
	vi.stubEnv("CAIRN_DB_PATH", undefined);
	const config = buildInstallConfig({role: "host", nodeId: "fixture", browserOrigin: "http://localhost:8420", tunnelName: "fixture", environment});
	await mkdir(dirname(configPath), {recursive: true});
	await writeFile(configPath, JSON.stringify({...config, corpus: {}}));
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	clearCorpusCache();
	await rm(home, {recursive: true, force: true});
});

it("keeps a readable document when optional enrichment has no configured database", async () => {
	const diagnostics = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const root = join(home, "authoring");
	await mkdir(root);
	await writeFile(join(root, "document-notes.md"), "# Document\n\nReadable corpus content.\n");
	const result = await getDoc({relativePath: "document-notes.md", includeStatus: true, corpus: {aidbRoot: root, forceFresh: true}});
	expect(result.content).toContain("Readable corpus content.");
	expect(result.status).toBeNull();
	expect(result.audit).toEqual([]);
	const warning = diagnostics.mock.calls.map(([message]) => String(message)).join("");
	expect(warning).toContain("db-read unavailable");
	expect(warning).toContain("corpus.databasePath");
	expect(warning).toContain(configPath);
});

it("degrades optional status and audit while direct path resolution still refuses missing settings", () => {
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	expect(() => resolveDbPath()).toThrow("corpus.databasePath");
	expect(getDocStatus("document-notes.md")).toBeNull();
	expect(getAuditTrail("document-notes.md")).toEqual([]);
	expect(getDocStatus("document-notes.md", join(home, "absent.db"))).toBeNull();
	expect(getAuditTrail("document-notes.md", 20, join(home, "absent.db"))).toEqual([]);
});
