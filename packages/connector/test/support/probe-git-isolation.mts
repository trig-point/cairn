import { access, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";

// Call before building an env that copies process.env so a live connector's lane relay shim never answers the test's Git.
export async function isolateProbeGit(context: TestContext, directory: string, globalConfig: string): Promise<void> {
  const global = join(directory, "probe-global-gitconfig");
  await writeFile(global, globalConfig, { mode: 0o600 });
  const entries = (process.env.PATH ?? "").split(delimiter);
  const relayShim = await Promise.all(entries.map(async entry =>
    await access(join(entry, "gitconfig")).then(() => true, () => false)));
  const pinned = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1",
    PATH: entries.filter((_entry, index) => relayShim[index] !== true).join(delimiter) };
  const saved = Object.fromEntries(Object.keys(pinned).map(key => [key, process.env[key]]));
  Object.assign(process.env, pinned);
  context.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
