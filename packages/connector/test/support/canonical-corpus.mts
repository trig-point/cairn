import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";

export type CanonicalCorpus = Readonly<{
  scratch: string;
  root: string;
  stage(promotesTo: string, content: string): Promise<string>;
  putLive(relativePath: string, content: string): Promise<string>;
  authorize(host?: string): Promise<void>;
  dispose(): Promise<void>;
}>;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A temporary canonical machine whose OS-specific home lookup and corpus stores stay in scratch. */
export async function canonicalCorpus(): Promise<CanonicalCorpus> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-inbox-")));
  const root = join(scratch, "authoring");
  const home = join(scratch, "home");
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousAidbRoot = process.env.AIDB_ROOT;
  const previousCorpusConfig = process.env.AIDB_CORPUS_CONFIG;
  await mkdir(root, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.AIDB_CORPUS_CONFIG;
  const put = async (relativePath: string, content: string): Promise<string> => {
    const absolute = join(root, ...relativePath.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    return absolute;
  };
  const authorize = async (host: string = shortHostname()): Promise<void> => {
    const configPath = join(home, ".config", "aidb-corpus", "config.json");
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify({
      corpusHome: join(scratch, "corpus-home"),
      remoteUrl: ["git@cairn", "invalid:corpus", "git"].join("."),
      fetchIntervalMinutes: 5,
      freshnessWindowMinutes: 15,
      canonical: { host, authoringRoot: root },
    })}\n`, "utf8");
  };
  await authorize();
  return {
    scratch,
    root,
    stage: (promotesTo, content) => put(`_inbox/${promotesTo}`, content),
    putLive: put,
    authorize,
    dispose: async () => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousAidbRoot === undefined) delete process.env.AIDB_ROOT;
      else process.env.AIDB_ROOT = previousAidbRoot;
      if (previousCorpusConfig === undefined) delete process.env.AIDB_CORPUS_CONFIG;
      else process.env.AIDB_CORPUS_CONFIG = previousCorpusConfig;
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
