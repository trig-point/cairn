import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFile, mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

import {publishedBundle} from "./support.mts";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = join(packageDirectory, "../..");
// The bin entry is a Node script; launching it through Node avoids the Windows command shim.
const turbo = createRequire(join(repositoryRoot, "package.json")).resolve("turbo/bin/turbo");

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
	const result = spawnSync(command, args, {cwd, encoding: "utf8", env: {...process.env, TURBO_TELEMETRY_DISABLED: "1", ...env}, windowsHide: true });
	assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}${result.stderr}`);
	return result.stdout.trim();
}

// A one-package workspace carrying the real build script and the real Turbo
// configuration, so the cache decision under test is the repository's own.
async function workspace(): Promise<{root: string; mcp: string}> {
	const root = await mkdtemp(join(tmpdir(), "mcp-stamp-cache-"));
	const mcp = join(root, "packages/mcp");
	await mkdir(join(mcp, "build"), {recursive: true});
	await mkdir(join(mcp, "src"));
	await mkdir(join(mcp, "node_modules"));
	await writeFile(join(root, "package.json"), JSON.stringify({name: "stamp-fixture", private: true, packageManager: "pnpm@11.2.2"}));
	await writeFile(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
	await writeFile(join(root, ".gitignore"), "node_modules\n.turbo\ndist\n");
	await copyFile(join(repositoryRoot, "turbo.json"), join(root, "turbo.json"));
	await writeFile(join(mcp, "package.json"), JSON.stringify({name: "@cairn/mcp", private: true, type: "module", scripts: {build: "node build.mjs"}}));
	await copyFile(join(packageDirectory, "build.mjs"), join(mcp, "build.mjs"));
	await copyFile(join(packageDirectory, "build/bundle-identity.ts"), join(mcp, "build/bundle-identity.ts"));
	if (existsSync(join(packageDirectory, "turbo.json"))) await copyFile(join(packageDirectory, "turbo.json"), join(mcp, "turbo.json"));
	await symlink(join(packageDirectory, "node_modules/esbuild"), join(mcp, "node_modules/esbuild"), process.platform === "win32" ? "junction" : undefined);
	await writeFile(join(mcp, "src/server.ts"), 'console["log"]("stamp fixture");\n');
	return {root, mcp};
}

async function stampedCommit(mcp: string): Promise<string> {
	const bundle = await publishedBundle(join(mcp, "dist"));
	const stamp = /^server-([^-]+)-/.exec(bundle);
	assert.ok(stamp, `unexpected bundle name ${bundle}`);
	return stamp[1];
}

function commit(root: string, message: string): string {
	run("git", ["add", "-A"], root);
	run("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--no-verify", "-m", message], root);
	return run("git", ["rev-parse", "--short", "HEAD"], root);
}

void test("a commit outside packages/mcp gives the next Turbo build the new head's stamp (CAI-2767)", async () => {
	const {root, mcp} = await workspace();
	try {
		run("git", ["init", "-q"], root);
		// pnpm writes a lockfile on its first run. Committing it before the measured
		// builds keeps it from changing Turbo's global hash and causing a false miss.
		run(process.execPath, [turbo, "run", "build", "--filter=@cairn/mcp"], root);
		const firstHead = commit(root, "first");
		run(process.execPath, [turbo, "run", "build", "--filter=@cairn/mcp"], root);
		assert.equal(await stampedCommit(mcp), firstHead);

		await writeFile(join(root, "unrelated.txt"), "outside the MCP package\n");
		const secondHead = commit(root, "second");
		run(process.execPath, [turbo, "run", "build", "--filter=@cairn/mcp"], root);
		assert.notEqual(secondHead, firstHead);
		assert.equal(await stampedCommit(mcp), secondHead);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

void test("a build outside any git repository stamps unknown", async () => {
	const {root, mcp} = await workspace();
	try {
		run(process.execPath, ["build.mjs"], mcp, {GIT_CEILING_DIRECTORIES: tmpdir(), GIT_DIR: join(root, "no-repository")});
		assert.equal(await stampedCommit(mcp), "unknown");
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});
