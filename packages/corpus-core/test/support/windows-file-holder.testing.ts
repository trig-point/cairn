import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../../vitest.config.ts";

export async function holdWithoutDeleteSharing(path: string): Promise<() => Promise<void>> {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$file = [IO.File]::Open($env:CAIRN_TEST_HOLD_PATH, 'Open', 'Read', 'ReadWrite')",
		"try { [Console]::WriteLine('held'); [void][Console]::ReadLine() } finally { $file.Dispose() }",
	].join("\n");
	const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
		env: {...process.env, CAIRN_TEST_HOLD_PATH: path},
		stdio: ["pipe", "pipe", "pipe"],
		timeout: CORPUS_CORE_TEST_HANG_CEILING_MS,
		killSignal: "SIGKILL",
		windowsHide: true,
	});
	let failure: Error | undefined;
	child.on("error", (error) => { failure = error; });
	child.stdin.on("error", (error) => { failure ??= error; });
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
	const closed = new Promise<void>((resolve, reject) => {
		child.once("close", (code, signal) => {
			if (code === 0 && !failure) resolve();
			else reject(new Error(`File holder exited (${signal ?? code}): ${stderr.trim()}`, {cause: failure}));
		});
	});
	const lines = createInterface({input: child.stdout});
	const release = async () => {
		if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end();
		await closed;
	};
	try {
		const result = await Promise.race([
			new Promise<string>((resolve) => lines.once("line", (line) => resolve(line))),
			closed.then(() => { throw new Error(`File holder exited before opening ${path}: ${stderr.trim()}`); }),
		]);
		if (result !== "held") throw new Error(`Unexpected file holder output: ${result}`);
		return release;
	} catch (error) {
		await release();
		throw error;
	} finally {
		lines.close();
	}
}
