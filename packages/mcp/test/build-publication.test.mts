import assert from "node:assert/strict";
import { spawnSync} from "node:child_process";
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {test} from "node:test";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

async function fixture() {
	await mkdir(join(packageDirectory, "dist"), {recursive: true});
	const directory = await mkdtemp(join(packageDirectory, "dist/publication-"));
	await mkdir(join(directory, "build"));
	await mkdir(join(directory, "src"));
	await copyFile(join(packageDirectory, "build.mjs"), join(directory, "build.mjs"));
	await copyFile(join(packageDirectory, "build/bundle-identity.ts"), join(directory, "build/bundle-identity.ts"));
	const preload = join(directory, "windows.mjs");
	await writeFile(preload, `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {build} from "esbuild";
await build({stdin: {contents: ""}, write: false});
Object.defineProperty(process, "platform", {value: "win32"});
fs.symlinkSync = () => {throw Object.assign(new Error("symlink privilege denied"), {code: "EPERM"});};
syncBuiltinESMExports();
`);
	return {directory, preload, args: ["--import", pathToFileURL(preload).href, join(directory, "build.mjs")]};
}

function load(directory: string): string {
	const loaded = spawnSync(process.execPath, [join(directory, "dist/server.mjs")], {encoding: "utf8", windowsHide: true });
	assert.equal(loaded.status, 0, loaded.stderr);
	return loaded.stdout.trim();
}

void test("build publishes a complete replaceable Windows entry without symlink privilege", async () => {
	const host = await fixture();
	try {
		for (const marker of ["first-complete-bundle", "replacement-complete-bundle"]) {
			await writeFile(join(host.directory, "src/server.ts"), `console["log"](${JSON.stringify(marker)});\n`);
			const built = spawnSync(process.execPath, host.args, {encoding: "utf8", windowsHide: true });
			assert.equal(built.status, 0, built.stdout + built.stderr);
			assert.equal(load(host.directory), marker);
			assert.ok((await readFile(join(host.directory, "dist/server.mjs"))).length > 0);
		}
	} finally {
		await rm(host.directory, {recursive: true, force: true});
	}
});
