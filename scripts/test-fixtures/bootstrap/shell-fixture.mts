import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function shellFixture(context: { after(cleanup: () => void): void }, nodeSource?: string) {
  const root = mkdtempSync(join(tmpdir(), "cairn-shell-"));
  const home = join(root, "home with spaces");
  const tools = join(home, ".local/share/cairn/tools");
  const bin = join(root, "bin");
  const source = join(root, "zip-source");
  mkdirSync(bin); mkdirSync(join(source, "scripts"), { recursive: true });
  cpSync(resolve("install.sh"), join(source, "install.sh"));
  writeFileSync(join(source, "scripts/bootstrap-tools.mts"), "");
  writeFileSync(join(source, "scripts/bootstrap-copy-files.txt"), "scripts/bootstrap-tools.mts\n");
  writeFileSync(join(bin, "uname"), "#!/bin/sh\n[ \"$1\" = -s ] && echo Darwin || echo arm64\n", { mode: 0o755 });
  if (nodeSource !== undefined) {
    const nodeBin = join(tools, "node-v22.23.4/bin");
    mkdirSync(nodeBin, { recursive: true });
    writeFileSync(join(nodeBin, "node"), nodeSource, { mode: 0o755 });
  }
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  return { root, home, tools, bin, source, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } };
}
