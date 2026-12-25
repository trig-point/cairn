import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AGY_ACP_FOLDER_NAME, agyAcpFolder } from "@cairn/host-service";
import { writeFileDurably } from "./durable-write.ts";
import { powershellPrivacy, type WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

/** agy takes the gateway's API key from a settings file on disk; `agy acp` has no `--settings` option. */
const SETTINGS = `${JSON.stringify({ modelProvider: "gemini" })}\n`;
/** agy writes one log for every `acp` run and never removes one. */
const KEPT_LOGS = 5;
const HELP_DEADLINE_MS = 10_000;

export const GEMINI_ACP_FOLDER_OPTION = "--cli_dir_name";
export const GEMINI_ACP_FOLDER_ARGUMENT = `${GEMINI_ACP_FOLDER_OPTION}=${AGY_ACP_FOLDER_NAME}`;

function code(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
}

function pruneLogs(folder: string, onDiagnostic: (message: string, error?: unknown) => void): void {
  try {
    // The names carry the run's time, so they sort oldest first.
    for (const name of readdirSync(folder).sort().slice(0, -KEPT_LOGS)) rmSync(join(folder, name), { force: true });
  } catch (error) {
    if (code(error) !== "ENOENT") onDiagnostic(`Gemini gateway: agy's old logs were not removed (${code(error)})`, error);
  }
}

function settingsStand(path: string): boolean {
  try {
    return readFileSync(path, "utf8") === SETTINGS && (process.platform === "win32" || (statSync(path).mode & 0o777) === 0o600);
  } catch (error) {
    // A folder where the file belongs is left to the write, which fails and says so.
    if (code(error) !== "ENOENT" && code(error) !== "EISDIR") throw error;
    return false;
  }
}

export type AcpFolderPrivacy = Pick<WindowsPrivacy, "makePrivateDirectory" | "fileIsPrivate">;

/** Folders whose access lists this connector has proven since it started. */
const provenFolders = new Set<string>();

/** Writes Cairn's own agy settings folder, in the home the agy child will have; false when it could not be written. */
export async function prepareGeminiAcpFolder(environment: NodeJS.ProcessEnv, onDiagnostic: (message: string, error?: unknown) => void,
  windowsPrivacy?: AcpFolderPrivacy): Promise<boolean> {
  const home = (process.platform === "win32" ? environment.USERPROFILE : environment.HOME) || homedir();
  const folder = agyAcpFolder(home);
  const settings = join(folder, "settings.json");
  try {
    if (process.platform === "win32") {
      // The person's own folders above are made as usual; Cairn's is left for the access list call to create.
      mkdirSync(dirname(folder), { recursive: true });
    } else {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      chmodSync(folder, 0o700);
    }
    if (!settingsStand(settings)) {
      // Windows has no mode bits. The call creates the folder owner-only, and refuses one that is not.
      if (process.platform === "win32" && !await (windowsPrivacy ?? powershellPrivacy()).makePrivateDirectory(folder)) {
        onDiagnostic(`Gemini gateway: agy's settings folder could not be made private: ${folder}`);
        return false;
      }
      const written = writeFileDurably(settings, SETTINGS, 0o600);
      if (!written.written) {
        onDiagnostic(`Gemini gateway: agy's settings were not written in ${folder} (${written.error})`);
        return false;
      }
    } else if (process.platform === "win32" && !provenFolders.has(folder)) {
      const privacy = windowsPrivacy ?? powershellPrivacy();
      if (!await privacy.makePrivateDirectory(folder) || !await privacy.fileIsPrivate(settings)) {
        onDiagnostic(`Gemini gateway: agy's settings are not private in ${folder}`);
        return false;
      }
    }
    if (process.platform === "win32") provenFolders.add(folder);
  } catch (error) {
    onDiagnostic(`Gemini gateway: agy's settings folder ${folder} could not be prepared (${code(error)})`, error);
    return false;
  }
  pruneLogs(join(folder, "log"), onDiagnostic);
  return true;
}

/** `agy acp --help`. A run that failed or was cut off rejects even when it printed, because its text says nothing about the options. */
export async function readAgyAcpHelp(executable: string, environment: NodeJS.ProcessEnv): Promise<string> {
  return await new Promise((resolve, reject) => {
    execFile(executable, ["acp", "--help"], { env: environment, timeout: HELP_DEADLINE_MS, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
      const text = `${stdout}${stderr}`;
      if (error === null && text !== "") resolve(text);
      else reject(error ?? new Error("agy acp --help printed nothing"));
    });
  });
}
