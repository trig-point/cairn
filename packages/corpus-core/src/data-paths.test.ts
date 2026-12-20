import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {buildInstallConfig} from "@cairn/contract/install-config";
import {parseExistingConfig, resolveConfigFilePath} from "@cairn/contract/config";
import {resolveAidbRoot} from "./aidb-root.ts";
import {resolveDbPath} from "./db-read.ts";

let home: string;
let environment: NodeJS.ProcessEnv;
let configPath: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "cairn-data-paths-"));
	environment = {HOME: home, XDG_CONFIG_HOME: join(home, "config")};
	configPath = resolveConfigFilePath(environment);
	mkdirSync(dirname(configPath), {recursive: true});
});
afterEach(() => rmSync(home, {recursive: true, force: true}));

function save(corpus?: Record<string, unknown>): void {
	const config = buildInstallConfig({role: "host", nodeId: "fixture", browserOrigin: "http://localhost:8420", tunnelName: "fixture", environment});
	writeFileSync(configPath, JSON.stringify({...config, corpus}));
}

describe("configured corpus data paths", () => {
	it("uses caller-provided config without reopening a file or falling back to another config", () => {
		const base = buildInstallConfig({role: "host", nodeId: "fixture", browserOrigin: "http://localhost:8420", tunnelName: "fixture", environment});
		const root = join(home, "caller-root");
		const config = parseExistingConfig(JSON.stringify({...base, corpus: {authoringRoot: root}}), configPath);
		expect(resolveAidbRoot(environment, config)).toBe(root);
		expect(resolveAidbRoot({...environment, AIDB_ROOT: join(home, "override")}, config)).toBe(join(home, "override"));
		save({authoringRoot: join(home, "unrelated-file-root")});
		const missing = parseExistingConfig(JSON.stringify({...base, corpus: {}}), configPath);
		expect(() => resolveAidbRoot(environment, missing)).toThrow("corpus.authoringRoot");
	});
	for (const [key, resolver] of [["authoringRoot", resolveAidbRoot], ["databasePath", resolveDbPath]] as const) {
		it(`names corpus.${key} and the config file when absent`, () => {
			save();
			expect(() => resolver(environment)).toThrow(`Missing "corpus.${key}" in Cairn config file "${configPath}".`);
		});
		it(`reads corpus.${key}, rereads changes, and rejects a reset`, () => {
			const first = join(home, "first");
			save({[key]: first});
			expect(resolver(environment)).toBe(first);
			const second = join(home, "second");
			save({[key]: second});
			expect(resolver(environment)).toBe(second);
			save({});
			expect(() => resolver(environment)).toThrow(`corpus.${key}`);
		});
		for (const value of ["", "  ", null, 42, "relative/path"]) {
			it(`rejects invalid corpus.${key}: ${String(value)}`, () => {
				save({[key]: value});
				expect(() => resolver(environment)).toThrow(`corpus.${key}`);
				expect(() => resolver(environment)).toThrow(configPath);
			});
		}
	}
	it("preserves explicit environment overrides without loading a config", () => {
		expect(resolveAidbRoot({...environment, AIDB_ROOT: home})).toBe(home);
		expect(resolveDbPath({...environment, CAIRN_DB_PATH: join(home, "override.db")})).toBe(join(home, "override.db"));
	});
	it("blank overrides still require saved paths", () => {
		save();
		for (const value of ["", "  "]) {
			expect(() => resolveAidbRoot({...environment, AIDB_ROOT: value})).toThrow("corpus.authoringRoot");
			expect(() => resolveDbPath({...environment, CAIRN_DB_PATH: value})).toThrow("corpus.databasePath");
		}
	});
	it("names an absent or malformed config instead of selecting a personal path", () => {
		expect(() => resolveAidbRoot(environment)).toThrow(configPath);
		expect(() => resolveDbPath(environment)).toThrow(configPath);
		expect(() => resolveAidbRoot(environment)).toThrow("corpus.authoringRoot");
		expect(() => resolveDbPath(environment)).toThrow("corpus.databasePath");
		writeFileSync(configPath, "{");
		expect(() => resolveAidbRoot(environment)).toThrow("not valid JSON");
		expect(() => resolveDbPath(environment)).toThrow("not valid JSON");
	});
});
