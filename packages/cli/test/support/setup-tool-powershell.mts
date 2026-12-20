import { readFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { delimiter, join, win32 } from "node:path";
import type { runToolProcess } from "../../src/setup-tool-process.ts";

export type ToolPowerShellAnswer = { output: string | undefined; scripts: string[] };

/** Native Windows cannot spawn a script as powershell.exe, so there the process runner replies in its place and records the script. */
export function answerToolPowerShell(next: typeof runToolProcess, answer: ToolPowerShellAnswer): typeof runToolProcess {
  return (context, program, argumentsList, environment, options) => {
    if (answer.output === undefined || !program.endsWith("powershell.exe")) return next(context, program, argumentsList, environment, options);
    answer.scripts.push(readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    return Promise.resolve(answer.output);
  };
}

export async function fakeToolPowerShell(home: string, options: { output?: string; capture?: string; script?: string; lookup?: Readonly<{ source: string; path: string; directory: string }> } = {}): Promise<NodeJS.ProcessEnv> {
  const root = "C:\\cairn-powershell-proof";
  const executable = join(home, win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  const source = options.script ?? `process.stdout.write(${JSON.stringify(options.output ?? "")});`;
  const capture = options.capture === undefined ? "" : `require('node:fs').appendFileSync(${JSON.stringify(options.capture)}, require('node:fs').readFileSync(process.argv.at(-1), 'utf8')+'\\n');`;
  await writeFile(executable, `#!${process.execPath}\n${capture}\n${source}\n`);
  await chmod(executable, 0o700);
  if (options.lookup !== undefined) {
    const { directory, source, path } = options.lookup;
    const answer = `cairn-task-result:${JSON.stringify({ status: "resolved", source, path })}`;
    await writeFile(join(directory, "powershell.exe"), `#!${process.execPath}\nconsole.log(${JSON.stringify(answer)});\n`, { mode: 0o700 });
  }
  return { SystemRoot: root, PATH: `${home}${delimiter}${process.env.PATH ?? ""}` };
}
