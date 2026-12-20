import {randomBytes} from "node:crypto";
import {mkdir, realpath, rm, writeFile} from "node:fs/promises";
import {basename, dirname, resolve, sep} from "node:path";
import {resolveCurrent} from "./snapshot/current-pointer.mts";
import {ReadError} from "./errors.ts";

export interface CorpusLease {
	root: string;
	commit: string | null;
	release: () => Promise<void>;
}

interface PointerState {
	root: string;
	commit: string | null;
	isSnapshot: boolean;
	corpusHome: string | null;
}

function snapshotCorpusHome(root: string): string | null {
	const absoluteRoot = resolve(root);
	const marker = `${sep}snapshots${sep}`;
	const markerIndex = absoluteRoot.lastIndexOf(marker);
	if (markerIndex < 0) return null;
	const corpusHome = absoluteRoot.slice(0, markerIndex);
	const snapshotName = absoluteRoot.slice(markerIndex + marker.length);
	return snapshotName.length > 0 && !snapshotName.includes(sep) ? corpusHome : null;
}

async function readPointer(aidbRoot: string): Promise<PointerState> {
	const requestedRoot = resolve(aidbRoot);
	if (basename(requestedRoot) === "current") {
		const corpusHome = dirname(requestedRoot);
		try {
			const resolvedCurrent = await resolveCurrent(corpusHome, process.platform);
			const resolvedRoot = await realpath(resolvedCurrent.path);
			const snapshotHome = snapshotCorpusHome(resolvedRoot);
			const canonicalCorpusHome = await realpath(corpusHome);
			const leaseHome = snapshotHome === canonicalCorpusHome ? corpusHome : snapshotHome;
			return {
				root: resolvedRoot,
				commit: basename(resolvedRoot),
				isSnapshot: snapshotHome !== null,
				corpusHome: leaseHome,
			};
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? `${String(error.code)}: ` : "";
			throw new ReadError("IO_ERROR", `current snapshot cannot be resolved: ${code}${(error as Error).message}`);
		}
	}

	const lexicalSnapshotHome = snapshotCorpusHome(requestedRoot);
	let resolvedRoot: string;
	try {
		resolvedRoot = await realpath(requestedRoot);
	} catch (error) {
		if (lexicalSnapshotHome === null) return {root: requestedRoot, commit: null, isSnapshot: false, corpusHome: null};
		throw new ReadError("IO_ERROR", `snapshot root cannot be resolved: ${(error as Error).message}`);
	}
	const snapshotHome = snapshotCorpusHome(resolvedRoot);
	if (snapshotHome === null) {
		return {root: lexicalSnapshotHome === null ? requestedRoot : resolvedRoot, commit: null, isSnapshot: false, corpusHome: null};
	}
	return {root: resolvedRoot, commit: basename(resolvedRoot), isSnapshot: true, corpusHome: snapshotHome};
}

async function createLease(corpusHome: string, pointer: PointerState): Promise<CorpusLease> {
	if (!pointer.isSnapshot || pointer.commit === null || pointer.corpusHome === null) {
		return {root: pointer.root, commit: null, release: async () => {}};
	}
	const leaseDirectory = resolve(corpusHome, "leases", pointer.commit);
	const leasePath = resolve(leaseDirectory, `${process.pid}-${randomBytes(8).toString("hex")}`);
	try {
		await mkdir(leaseDirectory, {recursive: true});
		await writeFile(leasePath, `${new Date().toISOString()}\n`, {flag: "wx"});
	} catch (error) {
		throw new ReadError("SNAPSHOT_LEASE_UNAVAILABLE", `cannot create snapshot lease ${leasePath}: ${(error as Error).message}`);
	}
	let released = false;
	return {
		root: pointer.root,
		commit: pointer.commit,
		release: async () => {
			if (released) return;
			await rm(leasePath, {force: true});
			released = true;
		},
	};
}

export async function pinCorpusRoot(aidbRoot: string): Promise<CorpusLease> {
	const firstPointer = await readPointer(aidbRoot);
	const corpusHome = firstPointer.corpusHome;
	const firstLease = await createLease(corpusHome ?? dirname(firstPointer.root), firstPointer);
	if (!firstPointer.isSnapshot || corpusHome === null) return firstLease;
	let retainFirstLease = false;
	try {
		const secondPointer = await readPointer(aidbRoot);
		if (secondPointer.root === firstPointer.root) {
			retainFirstLease = true;
			return firstLease;
		}
		await firstLease.release();
		return createLease(secondPointer.corpusHome ?? corpusHome, secondPointer);
	} finally {
		if (!retainFirstLease) await firstLease.release();
	}
}
