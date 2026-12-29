import {execFile} from "node:child_process";
import {constants, existsSync, type BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath, stat} from "node:fs/promises";
import {basename, dirname, isAbsolute, join, parse, relative, sep} from "node:path";
import {promisify} from "node:util";
import {withCorpusWriteLock} from "@cairn/core";
import {shownReason} from "./errors.ts";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertWriteAuthorized, corpusConfigPath, shortHostnameAsync} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";

export const PUBLISH_POLICY_FILENAME = "corpus-publish-policy.json";
export const PUBLISH_FILE_BYTE_LIMIT = 8192;

export interface DirectPublishAdmission {
	readonly root: string;
	readonly identity: Readonly<{dev: bigint; ino: bigint}>;
}

const modeLine = /^[-d][rwxstST-]{9}[+@ ] /u;
const denyAclLine = /^ +[0-9]+: (?:user|group):.+ (?:inherited )?deny [a-z_,]+$/u;

async function policyPathIsPrivate(directory: string, owner: bigint, corpus: DirectPublishAdmission["identity"], file?: string): Promise<boolean> {
	const paths = file === undefined ? [] : [file];
	for (let ancestor = directory; ; ancestor = dirname(ancestor)) {
		const access = await lstat(ancestor, {bigint: true});
		if (access.dev === corpus.dev && access.ino === corpus.ino) return false;
		if (!access.isDirectory() || (access.uid !== owner && access.uid !== 0n)
			|| ((access.mode & 0o022n) !== 0n && (access.mode & 0o1000n) === 0n)) return false;
		paths.push(ancestor);
		if (ancestor === parse(ancestor).root) break;
	}
	if (process.platform !== "darwin") return true;
	const inspect = promisify(execFile);
	const {stdout} = await inspect("/bin/ls", ["-dlenq", ...paths], {
		encoding: "utf8", timeout: 2_000, maxBuffer: 32_768, windowsHide: true,
	});
	const listings = stdout.trimEnd().split("\n");
	return listings.filter((line) => modeLine.test(line)).length === paths.length
		&& listings.every((line) => modeLine.test(line) || denyAclLine.test(line));
}

/** Is the policy folder and file private, and is it the file that was opened. Every method throws unless that is proven. */
export type PublishPrivacy = Readonly<{
	assertDirectory(directory: string, corpus: DirectPublishAdmission["identity"]): Promise<void>;
	assertFile(path: string, info: BigIntStats, corpus: DirectPublishAdmission["identity"]): Promise<void>;
	/** Runs before "approval off" is accepted or stored; `file` is omitted if none exists yet. */
	assertApprovalOff(directory: string, file?: Readonly<{path: string; info: BigIntStats}>): Promise<void>;
}>;

export type PublishPolicyBinding = DirectPublishAdmission & Readonly<{
	directory: string;
	directoryIdentity: DirectPublishAdmission["identity"];
	privacy: PublishPrivacy;
}>;

type FileIdentity = Readonly<{dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint}>;
type PrivateFile = Readonly<{text: string; identity: string; info: BigIntStats}>;

export function publishFileIdentity(info: FileIdentity): string {
	return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":");
}
export type StoredPublishPolicy =
	| Readonly<{kind: "missing"; approvalRequired: true}>
	| Readonly<{kind: "valid"; approvalRequired: boolean; identity: string}>
	| Readonly<{kind: "invalid-policy"; reason?: string}>
	| Readonly<{kind: "wrong-root"}>;

export async function bindPublishPolicy(root: string, env: NodeJS.ProcessEnv = process.env,
	privacy: PublishPrivacy = posixPublishPrivacy): Promise<PublishPolicyBinding> {
	const authorizedRoot = await assertWriteAuthorized(root, env, await shortHostnameAsync());
	const identity = await stat(authorizedRoot, {bigint: true});
	const directory = await realpath(dirname(corpusConfigPath(env)));
	const fold = (path: string) => process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;
	const fromRoot = relative(fold(authorizedRoot), fold(directory));
	if (fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(".." + sep))) {
		throw new Error("The policy directory must be outside the corpus");
	}
	const directoryIdentity = await lstat(directory, {bigint: true});
	await privacy.assertDirectory(directory, identity);
	return {root: authorizedRoot, identity, directory, directoryIdentity, privacy};
}

async function hasInterruptedInstallLink(path: string, identity: FileIdentity): Promise<boolean> {
	const directory = dirname(path);
	const prefix = `.${basename(path)}.`;
	for (const name of await readdir(directory)) {
		if (!name.startsWith(prefix) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/u.test(name.slice(prefix.length))) continue;
		const temporary = await lstat(join(directory, name), {bigint: true}).catch(() => undefined);
		if (temporary?.isFile() && temporary.dev === identity.dev && temporary.ino === identity.ino) return true;
	}
	return false;
}

function posixOwner(): bigint {
	const owner = process.getuid?.();
	if (owner === undefined) throw new Error("The policy directory is unsafe");
	return BigInt(owner);
}

const posixPublishPrivacy: PublishPrivacy = {
	async assertDirectory(directory, corpus) {
		const owner = posixOwner();
		const access = await lstat(directory, {bigint: true});
		if (access.uid !== owner || (access.mode & 0o022n) !== 0n
			|| !await policyPathIsPrivate(directory, owner, corpus)) throw new Error("The policy directory is unsafe");
	},
	async assertFile(path, info, corpus) {
		const owner = posixOwner();
		if (info.uid !== owner || (info.mode & 0o022n) !== 0n) throw new Error("The policy file is unsafe");
		if (info.nlink !== 1n && (info.nlink !== 2n || !await hasInterruptedInstallLink(path, info))) {
			throw new Error("The policy file has an unexpected hard link");
		}
		if (!await policyPathIsPrivate(dirname(path), owner, corpus, path)) throw new Error("The policy file has unsafe permissions");
	},
	async assertApprovalOff() {},
};

export async function readPrivatePublishFile(binding: PublishPolicyBinding, path: string): Promise<PrivateFile | undefined> {
	if (dirname(path) !== binding.directory) throw new Error("The policy file left its directory");
	const directory = await lstat(binding.directory, {bigint: true});
	if (directory.dev !== binding.directoryIdentity.dev || directory.ino !== binding.directoryIdentity.ino) {
		throw new Error("The policy directory changed");
	}
	const entry = await lstat(path, {bigint: true}).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	});
	if (entry === undefined) return undefined;
	if (!entry.isFile()) throw new Error("The policy file is unsafe");
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await handle.stat({bigint: true});
		if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino || info.size > PUBLISH_FILE_BYTE_LIMIT) {
			throw new Error("The policy file is unsafe");
		}
		await binding.privacy.assertFile(path, info, binding.identity);
		const checked = await lstat(path, {bigint: true});
		if (checked.dev !== info.dev || checked.ino !== info.ino) throw new Error("The policy file changed");
		const buffer = Buffer.alloc(PUBLISH_FILE_BYTE_LIMIT + 1);
		const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
		if (BigInt(bytesRead) !== info.size) throw new Error("The policy file changed");
		return {text: buffer.toString("utf8", 0, bytesRead), identity: publishFileIdentity(info), info};
	} finally {
		await handle.close();
	}
}

export async function readBoundPublishPolicy(binding: PublishPolicyBinding): Promise<StoredPublishPolicy> {
	try {
		const path = join(binding.directory, PUBLISH_POLICY_FILENAME);
		const file = await readPrivatePublishFile(binding, path);
		if (file === undefined) return {kind: "missing", approvalRequired: true};
		const policy: unknown = JSON.parse(file.text);
		if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return {kind: "invalid-policy"};
		const {version, authoringRoot, approvalRequired} = policy as Record<string, unknown>;
		if (Object.keys(policy).length !== 3 || version !== 1 || typeof approvalRequired !== "boolean"
			|| typeof authoringRoot !== "string") return {kind: "invalid-policy"};
		if (authoringRoot !== binding.root) return {kind: "wrong-root"};
		if (!approvalRequired) {
			await binding.privacy.assertApprovalOff(binding.directory, {path, info: file.info});
			if (publishFileIdentity(await lstat(path, {bigint: true})) !== file.identity) throw new Error("The policy file changed");
		}
		return {kind: "valid", approvalRequired, identity: file.identity};
	} catch (error) {
		return {kind: "invalid-policy", reason: error instanceof Error ? error.message : String(error)};
	}
}

/** How long a rights check may take before the answer is "approval required". */
export const RIGHTS_CHECK_MILLISECONDS = 10_000;

/** `refused` hears why a stored setting did not admit; a missing one is the default and says nothing. */
export async function readDirectPublishAdmission(root = resolveAidbRoot(), privacy?: PublishPrivacy,
	refused: (reason: string) => void = () => undefined): Promise<DirectPublishAdmission | undefined> {
	const report = (reason: string) => {
		console.error("[cairn] approval off could not be confirmed:", reason);
		refused(reason);
	};
	try {
		const binding = await bindPublishPolicy(root, process.env, privacy);
		const policy = await readBoundPublishPolicy(binding);
		if (policy.kind === "wrong-root") report("the approval setting belongs to another corpus folder");
		if (policy.kind === "invalid-policy") report(policy.reason ?? "the approval setting file is damaged");
		return policy.kind === "valid" && !policy.approvalRequired ? {root: binding.root, identity: binding.identity} : undefined;
	} catch (error) {
		return refusedWhenStored(error, report);
	}
}

/** With no setting stored there is nothing to explain. */
function refusedWhenStored(error: unknown, refused: (reason: string) => void): undefined {
	if (existsSync(join(dirname(corpusConfigPath(process.env)), PUBLISH_POLICY_FILENAME))) {
		refused(error instanceof Error ? error.message : String(error));
	}
	return undefined;
}

export function approvalWaitLine(reason: string): string {
	return `Waiting for approval, because Cairn could not confirm that approval is off: ${shownReason(reason)}`;
}

export function withDocumentWriteLock<Result>(
	path: string, write: () => Promise<Result>, onReleaseFailure: (error: unknown) => void,
): Promise<Result> {
	return withCorpusWriteLock(new NodeCorpusWriteLock(), path.normalize("NFC").toLowerCase(), write, onReleaseFailure);
}
