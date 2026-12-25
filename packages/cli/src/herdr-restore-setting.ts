import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HERDR_CONFIG_BACKUP, isKeptHerdrBackup } from "@cairn/connector";
import { parse, TomlError } from "smol-toml";
import { herdrConfigFile, readHerdrConfig, readNativeRestore, recoverMemberHerdrConfig, sessionTable } from "./member-herdr-restore.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { MemberPaths } from "./member-install-materials.ts";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";

export type HerdrSettingPaths = Pick<MemberPaths, "home" | "herdr" | "configPath">;
export type HerdrRestoreOff = Readonly<{ state: "off"; changed: boolean } | { state: "unchanged"; problem: string }>;

const SETTING = "resume_agents_on_restore = false";
const TOML_READ = { integersAsBigInt: "asNeeded" } as const;

/** The same config with the restore off, comments and line endings kept; undefined where no line edit does that. */
export function herdrConfigWithRestoreOff(text: string): string | undefined {
  const document = parse(text, TOML_READ);
  const session = sessionTable(document);
  if (session?.resume_agents_on_restore === false) return text;
  // Built from the parser's own tables, which a plain object does not compare equal to.
  const wanted = parse(text, TOML_READ);
  wanted.session = Object.assign(sessionTable(wanted) ?? parse(""), { resume_agents_on_restore: false });
  const end = text.includes("\r\n") ? "\r\n" : "\n";
  const gap = text === "" || text.endsWith("\n") ? "" : end;
  const edits = [
    () => text.replace(/^([ \t]*resume_agents_on_restore[ \t]*=[ \t]*)true\b/mu, "$1false"),
    () => text.replace(/^([ \t]*\[[ \t]*session[ \t]*\][^\r\n]*)(\r?\n|$)/mu, (_line, header: string) => `${header}${end}${SETTING}${end}`),
    () => `${text}${gap}[session]${end}${SETTING}${end}`,
  ];
  for (const edit of edits) {
    const edited = edit();
    try {
      if (isDeepStrictEqual(parse(edited, TOML_READ), wanted)) return edited;
    } catch (error) {
      // An edit that no longer parses does not fit this file.
      if (!(error instanceof TomlError)) throw error;
    }
  }
  return undefined;
}

/** Turns Herdr's own restore off for good, keeping the value from before the first time. */
export async function keepHerdrRestoreOff(paths: HerdrSettingPaths, platform: NodeJS.Platform,
  writeOperations: ResolvedMemberContext["writeOperations"]): Promise<HerdrRestoreOff> {
  const unchanged = (problem: string): HerdrRestoreOff => ({ state: "unchanged", problem });
  try {
    // A backup an earlier upgrade left open holds the operator's value, so it is put back first.
    await recoverMemberHerdrConfig(paths, platform, writeOperations);
    const read = await readNativeRestore(paths);
    if (read.native === undefined) return unchanged(read.problem);
    const { path, backup, original, mode } = read.native;
    const disabled = herdrConfigWithRestoreOff(original ?? "");
    if (disabled === undefined) return unchanged("The Herdr config cannot take the restore setting as a line edit.");
    await mkdir(paths.herdr, { recursive: true });
    if (await herdrConfigFile(backup) === undefined) {
      const saved = JSON.stringify({ original, disabled, mode, kept: true });
      await writeConfigFileAtomically(backup, saved, { replaceExisting: false }, writeOperations);
      if (await readHerdrConfig(backup) !== saved) return unchanged("The earlier Herdr setting could not be kept.");
    }
    if (disabled === original) return { state: "off", changed: false };
    if (await readHerdrConfig(path) !== original) return unchanged("The Herdr config changed during the edit.");
    await writeConfigFileAtomically(path, disabled, { replaceExisting: original !== null }, writeOperations);
    // The write leaves the file private; one that was there keeps the mode it had.
    if (platform !== "win32" && original !== null) await chmod(path, mode);
    if (await readHerdrConfig(path) !== disabled) return unchanged("The Herdr restore setting did not read back.");
    return { state: "off", changed: true };
  } catch (error) {
    return unchanged(error instanceof Error ? error.message : String(error));
  }
}

/** Puts the kept value back, for a rollback or an uninstall; nothing kept means nothing to do. */
export async function putHerdrRestoreBack(paths: HerdrSettingPaths, platform: NodeJS.Platform,
  writeOperations: ResolvedMemberContext["writeOperations"]): Promise<void> {
  await recoverMemberHerdrConfig(paths, platform, writeOperations, "restore");
}

/** Whether a value is kept for putting back. */
export async function herdrRestoreKept(paths: HerdrSettingPaths): Promise<boolean> {
  const backup = join(paths.herdr, HERDR_CONFIG_BACKUP);
  return await herdrConfigFile(backup) !== undefined && isKeptHerdrBackup(await readHerdrConfig(backup) ?? "");
}

/** Why the restore cannot be turned off here, which leaves the whole switch unwritten; it never fails the install. */
export async function herdrRestoreOffProblem(paths: HerdrSettingPaths): Promise<string | undefined> {
  try {
    const read = await readNativeRestore(paths);
    if (read.native === undefined) return read.problem;
    return herdrConfigWithRestoreOff(read.native.original ?? "") === undefined ? "The Herdr config cannot take the restore setting as a line edit." : undefined;
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).split("\n")[0];
  }
}

/** Whether the file Herdr loads turns its restore off, read through a link; the error where that cannot be told. */
export async function herdrRestoreReadsOff(paths: HerdrSettingPaths): Promise<boolean | Error> {
  try {
    return sessionTable(parse(await readFile(join(paths.herdr, "config.toml"), "utf8"), TOML_READ))?.resume_agents_on_restore === false;
  } catch (error) { return error as Error; }
}
