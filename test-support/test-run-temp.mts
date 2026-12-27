import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const guardPrefix = "cairn-test-guard-";
const guardName = new RegExp(`^${guardPrefix}[a-zA-Z0-9]{6}$`, "u");
const staleAgeMs = 24 * 60 * 60 * 1000;
const tempSubdirectory = "t";

function warn(path: string, error: unknown): void {
  const reason = String(error).replace(/[\r\n]+/gu, " ");
  process.stderr.write(`Cairn test guard: could not clean up ${JSON.stringify(path)}: ${reason}\n`);
}

/** Names the folder where the test process guard signs each process it fails. */
export const GUARD_FAILURE_VARIABLE = "CAIRN_TEST_GUARD_FAILURE_DIR";
export const guardFailureSign = (directory: string, pid: number): string => join(directory, `guard-failed-${pid}`);

export function removeRunDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    warn(directory, error);
  }
}

function removeStaleDirectories(parent: string): void {
  const cutoff = Date.now() - staleAgeMs;
  const user = process.getuid?.();
  for (const name of readdirSync(parent)) {
    if (!guardName.test(name)) continue;
    const path = join(parent, name);
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isDirectory() && (user === undefined || entry.uid === user) && entry.mtimeMs < cutoff) {
        removeRunDirectory(path);
      }
    } catch (error) {
      warn(path, error);
    }
  }
}

export function createRunDirectory(): string {
  const temp = tmpdir();
  // The default macOS temp path leaves too little room in the 104-byte Unix socket address.
  const parent = process.platform === "darwin" && /^(?:\/private)?\/var\/folders\//u.test(temp) ? "/private/tmp" : temp;
  removeStaleDirectories(parent);
  const directory = mkdtempSync(join(parent, guardPrefix));
  try {
    mkdirSync(join(directory, tempSubdirectory), { mode: 0o700 });
    return directory;
  } catch (error) {
    removeRunDirectory(directory);
    throw error;
  }
}

export function runTempEnvironment(directory: string): Record<string, string> {
  const temp = join(directory, tempSubdirectory);
  if (process.platform !== "win32") return { TMPDIR: temp };
  const variables = Object.create(null) as Record<string, string>;
  Object.assign(variables, { TEMP: temp, TMP: temp });
  for (const name of Object.keys(process.env)) {
    if (/^(?:TEMP|TMP)$/iu.test(name)) variables[name] = temp;
  }
  return variables;
}

// Vitest starts its workers after global setup, so their first imports already see the run temp.
export default function setup(project: { config: { env?: Record<string, string> } }): void {
  const directory = createRunDirectory();
  project.config.env = { ...project.config.env, ...runTempEnvironment(directory) };
  // Vitest tears down global setup before closing its workers.
  process.once("exit", () => removeRunDirectory(directory));
}
