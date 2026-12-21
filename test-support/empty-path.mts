import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

/** Points PATH at an empty folder until the test ends, so a program started by its bare name cannot be found. */
export async function withEmptyPath(context: TestContext): Promise<void> {
  const empty = await mkdtemp(join(tmpdir(), "cairn-empty-path-"));
  const path = process.env.Path ?? process.env.PATH;
  context.after(async () => {
    if (path === undefined) delete process.env.Path;
    else process.env.Path = path;
    await rm(empty, { recursive: true, force: true });
  });
  process.env.Path = empty;
}
