/*
 * Test fixture for the corpus write guard.
 *
 * The guard authorizes positively, so a suite that exercises any corpus mutator
 * declares which root it may write. That declaration is a real config file, the
 * same one production reads, written into the temporary HOME the vitest setup
 * already redirects. There is deliberately no bypass flag, so a test and
 * production take the identical path to authorization.
 */
import {mkdir, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {corpusConfigPath, shortHostname, type CorpusConfig} from "./corpus-write-guard.ts";

export interface FixtureOptions {
	/** Defaults to this machine's short hostname, which authorizes writes. */
	host?: string;
	/** Defaults to `<authoringRoot>/../corpus-home`. */
	corpusHome?: string;
}

/**
 * Write the canonical config that authorizes `authoringRoot` on this host and
 * return the config path. Later calls replace it, so one test file can move the
 * authorized root between cases.
 */
export async function authorizeRoot(authoringRoot: string, options: FixtureOptions = {}): Promise<string> {
	const corpusHome = options.corpusHome ?? join(dirname(authoringRoot), "corpus-home");
	const config: CorpusConfig = {
		corpusHome,
		remoteUrl: "git@github.com:operator/aidb-corpus.git",
		fetchIntervalMinutes: 5,
		freshnessWindowMinutes: 15,
		canonical: {host: options.host ?? shortHostname(), authoringRoot},
	};
	const path = corpusConfigPath(process.env);
	await mkdir(dirname(path), {recursive: true});
	await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	return path;
}
