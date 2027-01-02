import {spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {mkdir, readFile, rename, rm, stat, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {resolveFleetStatePath} from "@cairn/contract/config";

export type DetachedRepairStatus = "running" | "done" | "failed";
export type DetachedRepairErrorCode = "failed" | "request-id-conflict" | "invalid";
export type LockState = "held" | "free";
export type DetachedRepairState = Readonly<{
	requestId: string; pid: number; startedAt: string; argsHash: string; status: DetachedRepairStatus;
	exitCode?: number | null; stdoutPath: string; result?: string; error?: string;
}>;
export type DetachedRepairPaths = Readonly<{claimPath: string; statePath: string; lockPath: string; stdoutPath: string; stderrPath: string}>;
export type WorkerLaunchSpec = DetachedRepairPaths & Readonly<{cliPath: string; args: readonly string[]; requestId: string; argsHash: string; startedAt: string}>;
export type DetachedRepairRequest = Readonly<{requestId: string; args: readonly string[]; environment: NodeJS.ProcessEnv}>;
export type DetachedRepairRuntime = Readonly<{
	stateDir?: string; cliPath?: string; pollIntervalMs?: number; startupTimeoutMs?: number;
	spawnWorker?: (spec: WorkerLaunchSpec, environment: NodeJS.ProcessEnv) => Promise<void>;
	probeLock?: (lockPath: string) => Promise<LockState>;
	isStarterAlive?: (pid: number) => boolean;
	wait?: (milliseconds: number) => Promise<void>;
	now?: () => number;
}>;
type RepairClaim = Readonly<{requestId: string; argsHash: string; starterPid: number; startedAt: string}>;

export class DetachedRepairError extends Error {
	readonly code: DetachedRepairErrorCode;
	constructor(code: DetachedRepairErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "DetachedRepairError";
		this.code = code;
	}
}

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const SQLITE_BUSY_CODE = 5;
const CONFLICT_MESSAGE = "requestId is already in use with different review_repair arguments.";
const NEW_TRY_HINT = "Start a new try with a new requestId.";

// Static ESM worker bootstrap: holds a SQLite write lock while alive and atomically writes final state before releasing it.
const DETACHED_WORKER_SOURCE = `
import {spawn} from "node:child_process";
import {closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
function writeAtomic(statePath, state) {
	const tempPath = statePath + "." + String(process.pid) + "." + String(Date.now()) + ".tmp";
	try { writeFileSync(tempPath, JSON.stringify(state) + "\\n", {encoding: "utf8", mode: 0o600}); renameSync(tempPath, statePath); }
	catch (error) { try { rmSync(tempPath, {force: true}); } catch (cleanupError) { void cleanupError; } throw error; }
}
function isJsonObject(text) {
	if (text === "") return false;
	try { const parsed = JSON.parse(text); return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed); }
	catch (parseError) { void parseError; return false; }
}
function notify(message) {
	if (!process.connected || typeof process.send !== "function") return;
	try { process.send(message, () => { if (process.connected) process.disconnect(); }); } catch (ipcError) { void ipcError; }
}
process.once("message", spec => {
	let database; let held = false;
	const release = () => {
		if (database === undefined) return;
		if (held) { try { database.exec("ROLLBACK"); } catch (rollbackError) { void rollbackError; } held = false; }
		try { database.close(); } catch (closeError) { void closeError; }
		database = undefined;
	};
	const base = {requestId: spec.requestId, pid: process.pid, startedAt: spec.startedAt, argsHash: spec.argsHash, stdoutPath: spec.stdoutPath};
	try {
		database = new DatabaseSync(spec.lockPath);
		database.exec("PRAGMA busy_timeout = 0"); database.exec("BEGIN IMMEDIATE"); held = true;
		writeAtomic(spec.statePath, {...base, status: "running"});
		const outFd = openSync(spec.stdoutPath, "w", 0o600);
		const errFd = openSync(spec.stderrPath, "w", 0o600);
		const repairChild = spawn(process.execPath, [spec.cliPath, ...spec.args], {env: process.env, stdio: ["ignore", outFd, errFd], windowsHide: true});
		closeSync(outFd); closeSync(errFd); notify({ready: true});
		const forwardStop = signal => { try { repairChild.kill(signal); } catch (killError) { void killError; } };
		process.on("SIGTERM", forwardStop); process.on("SIGINT", forwardStop);
		let settled = false;
		const finish = nextState => {
			if (settled) return;
			settled = true;
			process.off("SIGTERM", forwardStop); process.off("SIGINT", forwardStop);
			try { writeAtomic(spec.statePath, nextState); } finally { release(); }
			process.exit(0);
		};
		repairChild.once("error", error => finish({...base, status: "failed", exitCode: null, error: "Detached review-repair failed to launch: " + error.message}));
		repairChild.once("close", (exitCode, signal) => {
			let stdout = "";
			try { stdout = readFileSync(spec.stdoutPath, "utf8").trim(); } catch (readError) { void readError; }
			if (signal === null && isJsonObject(stdout)) { finish({...base, status: "done", exitCode, result: stdout}); return; }
			const detail = signal !== null ? "terminated by signal " + signal : "exited with code " + String(exitCode) + " without a valid JSON answer";
			finish({...base, status: "failed", exitCode, error: "Detached review-repair " + detail + ". Start a new try with a new requestId."});
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		try { writeAtomic(spec.statePath, {...base, status: "failed", exitCode: null, error: message}); } catch (writeError) { void writeError; }
		notify({error: message}); release(); process.exit(1);
	}
});
`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const errorCode = (error: unknown): string | undefined => isRecord(error) && typeof error.code === "string" ? error.code : undefined;
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function isSqliteBusy(error: unknown): boolean {
	if (!isRecord(error)) return false;
	if (typeof error.errcode === "number" && (error.errcode & 0xff) === SQLITE_BUSY_CODE) return true;
	return error.code === "ERR_SQLITE_ERROR" && typeof error.message === "string" && /locked|busy/iu.test(error.message);
}

/** Resolves Cairn's per-request detached repair state directory under the runtime state root. */
export const resolveDetachedRepairDir = (environment: NodeJS.ProcessEnv): string =>
	join(dirname(resolveFleetStatePath(undefined, environment)), "review-repair");

/** Hashes requestId into fixed-length hex filenames so arbitrary IDs cannot escape stateDir. */
export function detachedRepairPaths(stateDir: string, requestId: string): DetachedRepairPaths {
	const key = createHash("sha256").update(requestId).digest("hex");
	return {
		claimPath: join(stateDir, `${key}.claim.json`), statePath: join(stateDir, `${key}.state.json`),
		lockPath: join(stateDir, `${key}.lock.db`), stdoutPath: join(stateDir, `${key}.stdout.log`), stderrPath: join(stateDir, `${key}.stderr.log`),
	};
}

export const hashRepairArgs = (args: readonly string[]): string =>
	createHash("sha256").update(JSON.stringify(args)).digest("hex");

async function writeJsonAtomic(targetPath: string, payload: unknown): Promise<void> {
	const tempPath = `${targetPath}.${String(process.pid)}.${randomUUID()}.tmp`;
	try {
		await writeFile(tempPath, `${JSON.stringify(payload)}\n`, {encoding: "utf8", mode: 0o600});
		await rename(tempPath, targetPath);
	} catch (error) {
		await rm(tempPath, {force: true}).catch(cleanupError => {
			console.error("[cairn-mcp] detached repair temp cleanup failed:", errorMessage(cleanupError));
		});
		throw error;
	}
}

async function tryCreateClaim(claimPath: string, claim: RepairClaim): Promise<boolean> {
	try { await writeFile(claimPath, `${JSON.stringify(claim)}\n`, {encoding: "utf8", flag: "wx", mode: 0o600}); return true; }
	catch (error) { if (errorCode(error) === "EEXIST") return false; throw error; }
}

async function readJsonFile(filePath: string): Promise<unknown> {
	try { return JSON.parse(await readFile(filePath, "utf8")) as unknown; }
	catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw new DetachedRepairError("failed", `Detached review-repair metadata could not be read: ${errorMessage(error)}`, {cause: error});
	}
}

const isDetachedRepairState = (value: unknown): value is DetachedRepairState =>
	isRecord(value) && typeof value.requestId === "string" && typeof value.pid === "number" && typeof value.startedAt === "string"
	&& typeof value.argsHash === "string" && typeof value.stdoutPath === "string"
	&& (value.status === "running" || value.status === "done" || value.status === "failed");

const isRepairClaim = (value: unknown): value is RepairClaim =>
	isRecord(value) && typeof value.requestId === "string" && typeof value.argsHash === "string"
	&& typeof value.starterPid === "number" && typeof value.startedAt === "string";

async function readRepairState(statePath: string): Promise<DetachedRepairState | undefined> {
	const parsed = await readJsonFile(statePath);
	if (parsed === undefined) return undefined;
	if (!isDetachedRepairState(parsed)) throw new DetachedRepairError("failed", `Detached review-repair state file is invalid. ${NEW_TRY_HINT}`);
	return parsed;
}

async function readRepairClaim(claimPath: string): Promise<RepairClaim | undefined> {
	const parsed = await readJsonFile(claimPath);
	return parsed !== undefined && isRepairClaim(parsed) ? parsed : undefined;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) {
		if (errorCode(error) === "EPERM") return true;
		if (errorCode(error) === "ESRCH") return false;
		throw error;
	}
}

/** Probes the worker's SQLite lock without waiting so PID reuse cannot mask a dead worker. */
export async function probeSqliteLock(lockPath: string): Promise<LockState> {
	try { await stat(lockPath); }
	catch (error) { if (errorCode(error) === "ENOENT") return "free"; throw error; }
	const {DatabaseSync} = await import("node:sqlite");
	const database = new DatabaseSync(lockPath);
	try {
		database.exec("PRAGMA busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
		database.exec("ROLLBACK");
		return "free";
	} catch (error) {
		if (isSqliteBusy(error)) return "held";
		throw error;
	} finally { database.close(); }
}

function spawnDetachedWorker(spec: WorkerLaunchSpec, environment: NodeJS.ProcessEnv, startupTimeoutMs: number): Promise<void> {
	return new Promise<void>((resolveStart, rejectStart) => {
		const child = spawn(process.execPath, ["--input-type=module", "--eval", DETACHED_WORKER_SOURCE], {
			env: environment, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
		});
		child.unref();
		let settled = false;
		const timer = setTimeout(() => settle(new Error(`detached worker did not report ready within ${String(startupTimeoutMs)}ms`)), startupTimeoutMs);
		timer.unref();
		const settle = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.removeAllListeners("message").removeAllListeners("error").removeAllListeners("exit");
			if (child.connected) child.disconnect();
			if (error === undefined) resolveStart();
			else rejectStart(error);
		};
		child.once("error", error => settle(error));
		child.once("exit", (code, signal) => settle(new Error(`detached worker exited during startup (code=${String(code)}, signal=${String(signal)})`)));
		child.once("message", message => {
			if (isRecord(message) && message.ready === true) { settle(); return; }
			settle(new Error(isRecord(message) && typeof message.error === "string" ? message.error : "unexpected startup reply"));
		});
		child.send(spec, sendError => { if (sendError !== null) settle(sendError); });
	});
}

async function writeFailedState(statePath: string, fields: Omit<DetachedRepairState, "status" | "exitCode">, error: string): Promise<void> {
	await writeJsonAtomic(statePath, {...fields, status: "failed", exitCode: null, error} satisfies DetachedRepairState);
}

async function claimAndLaunch(spec: WorkerLaunchSpec, environment: NodeJS.ProcessEnv, spawnWorker: NonNullable<DetachedRepairRuntime["spawnWorker"]>): Promise<void> {
	if (!await tryCreateClaim(spec.claimPath, {requestId: spec.requestId, argsHash: spec.argsHash, starterPid: process.pid, startedAt: spec.startedAt})) return;
	try { await spawnWorker(spec, environment); }
	catch (error) {
		const message = `Failed to start detached review-repair worker: ${errorMessage(error)}`;
		const existing = await readRepairState(spec.statePath);
		if (existing === undefined || existing.status === "running") {
			await writeFailedState(spec.statePath, {requestId: spec.requestId, pid: existing?.pid ?? process.pid, startedAt: spec.startedAt, argsHash: spec.argsHash, stdoutPath: spec.stdoutPath}, message);
		}
		throw new DetachedRepairError("failed", message, {cause: error});
	}
}

async function checkStartupWindow(
	spec: WorkerLaunchSpec,
	options: Readonly<{probeLock: (lockPath: string) => Promise<LockState>; isStarterAlive: (pid: number) => boolean; now: () => number; startupTimeoutMs: number}>,
): Promise<void> {
	const claim = await readRepairClaim(spec.claimPath);
	if (claim !== undefined && claim.argsHash !== spec.argsHash) throw new DetachedRepairError("request-id-conflict", CONFLICT_MESSAGE);
	const starterDead = claim !== undefined && !options.isStarterAlive(claim.starterPid);
	const startExpired = claim !== undefined && options.now() - Date.parse(claim.startedAt) > options.startupTimeoutMs;
	if (!starterDead && !startExpired && claim !== undefined) return;
	if (await options.probeLock(spec.lockPath) === "held" || await readRepairState(spec.statePath) !== undefined) return;
	const message = `Detached review-repair worker failed to start before its starter exited. ${NEW_TRY_HINT}`;
	await writeFailedState(spec.statePath, {requestId: spec.requestId, pid: claim?.starterPid ?? 0, startedAt: claim?.startedAt ?? spec.startedAt, argsHash: claim?.argsHash ?? spec.argsHash, stdoutPath: spec.stdoutPath}, message);
	throw new DetachedRepairError("failed", message);
}

function settledOutcome(state: DetachedRepairState, argsHash: string): string | undefined {
	if (state.argsHash !== argsHash) throw new DetachedRepairError("request-id-conflict", CONFLICT_MESSAGE);
	if (state.status === "done") {
		if (typeof state.result === "string" && state.result.trim() !== "") return state.result;
		throw new DetachedRepairError("failed", `Detached review-repair completed without a saved result. ${NEW_TRY_HINT}`);
	}
	if (state.status === "failed") throw new DetachedRepairError("failed", state.error ?? `Detached review-repair worker failed. ${NEW_TRY_HINT}`);
	return undefined;
}

async function markDeadWorkerFailed(state: DetachedRepairState, paths: DetachedRepairPaths, probeLock: (lockPath: string) => Promise<LockState>): Promise<boolean> {
	if (await probeLock(paths.lockPath) === "held") return false;
	// Re-read after lock release so a worker that just wrote "done" is never marked failed.
	const latest = await readRepairState(paths.statePath);
	if (latest !== undefined && latest.status !== "running") return true;
	const current = latest ?? state;
	const message = `Detached review-repair worker (pid ${String(current.pid)}) died before writing a result. ${NEW_TRY_HINT}`;
	await writeFailedState(paths.statePath, current, message);
	throw new DetachedRepairError("failed", message);
}

/**
 * Runs `cairn review-repair` in a detached worker keyed by `requestId` so MCP server restarts never
 * kill the check, concurrent or repeated calls never launch a second worker, and dead workers fail clearly.
 */
export async function runDetachedRepair(request: DetachedRepairRequest, runtime: DetachedRepairRuntime = {}): Promise<string> {
	const requestId = request.requestId.trim();
	if (requestId === "") throw new DetachedRepairError("invalid", "requestId is required.");
	const stateDir = runtime.stateDir ?? resolveDetachedRepairDir(request.environment);
	await mkdir(stateDir, {recursive: true, mode: 0o700});
	const paths = detachedRepairPaths(stateDir, requestId);
	const argsHash = hashRepairArgs(request.args);
	const {pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS, now = Date.now, probeLock = probeSqliteLock, isStarterAlive = isProcessAlive} = runtime;
	const wait = runtime.wait ?? (milliseconds => delay(milliseconds));
	const spawnWorker = runtime.spawnWorker ?? ((spec, env) => spawnDetachedWorker(spec, env, startupTimeoutMs));
	const cliPath = runtime.cliPath ?? fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
	const spec: WorkerLaunchSpec = {cliPath, args: request.args, requestId, argsHash, startedAt: new Date(now()).toISOString(), ...paths};

	await claimAndLaunch(spec, request.environment, spawnWorker);
	while (true) {
		const state = await readRepairState(paths.statePath);
		if (state === undefined) {
			await checkStartupWindow(spec, {probeLock, isStarterAlive, now, startupTimeoutMs});
			await wait(pollIntervalMs);
			continue;
		}
		const finished = settledOutcome(state, argsHash);
		if (finished !== undefined) return finished;
		if (await markDeadWorkerFailed(state, paths, probeLock)) continue;
		await wait(pollIntervalMs);
	}
}
