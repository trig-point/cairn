import { HERDR_SIGNING_OPENSSL_PROGRAM } from "@cairn/contract/config";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { createMacToolRunner, type ToolRunner } from "../../src/herdr-signing/mac-tools.ts";

// Stock Windows lacks OpenSSL; Git for Windows ships an MSYS build under its install root.
export function findGitOpenssl(searchPath: string | undefined): string {
  for (const entry of (searchPath ?? "").split(delimiter).filter(Boolean)) {
    if (!existsSync(join(entry, "git.exe"))) continue;
    for (let directory = entry;; directory = dirname(directory)) {
      const candidate = join(directory, "usr", "bin", "openssl.exe");
      if (existsSync(candidate)) return candidate;
      if (dirname(directory) === directory) break;
    }
  }
  throw new Error("signing-fixture-openssl-unavailable: no usr\\bin\\openssl.exe above any git.exe on PATH");
}

export function signingFixtureTools(): ToolRunner {
  const run = createMacToolRunner();
  // Resolved here, outside identity generation, which would hide this error behind identity-import-failed.
  const program = process.platform === "win32" ? findGitOpenssl(process.env.PATH) : undefined;
  return async request => {
    if (program === undefined || request.program !== HERDR_SIGNING_OPENSSL_PROGRAM) return run(request);
    const index = request.arguments.indexOf("-config");
    const config = index === -1 ? undefined : request.arguments[index + 1];
    if (config === undefined) return run({ ...request, program });
    // The MSYS build treats backslashes in the config as escapes; the expired-identity ca.cnf embeds Windows paths.
    const converted = `${config}.${randomUUID()}.msys`;
    try {
      await writeFile(converted, (await readFile(config, "utf8")).replaceAll("\\", "/"));
      return await run({ ...request, program, arguments: request.arguments.map((argument, position) => position === index + 1 ? converted : argument) });
    } finally {
      await rm(converted, { force: true });
    }
  };
}
