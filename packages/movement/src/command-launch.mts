export type CommandLaunch = Readonly<{
  command: string;
  args: string[];
  shell: boolean;
}>;

export function resolveCommandLaunch(
  command: string,
  argumentsList: readonly string[],
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): CommandLaunch {
  if (platform !== "win32") {
    return { command, args: [...argumentsList], shell: false };
  }

  if (/\.(?:mts|mjs|cjs|js)$/iu.test(command)) {
    return { command: process.execPath, args: [command, ...argumentsList], shell: false };
  }

  if (/(?:^|[\\/])pnpm$/iu.test(command)) {
    const packageManagerEntry = environment["npm_execpath"]?.trim();
    if (packageManagerEntry !== undefined && /\.(?:cjs|js)$/iu.test(packageManagerEntry)) {
      return {
        command: process.execPath,
        args: [packageManagerEntry, ...argumentsList],
        shell: false,
      };
    }
  }

  if (/(?:^|[\\/])(?:pnpm|tsx|npx)$/iu.test(command) || /\.(?:cmd|bat)$/iu.test(command)) {
    return {
      command: /\.(?:cmd|bat)$/iu.test(command) ? quoteCommandArgument(command) : `${command}.cmd`,
      args: argumentsList.map(quoteCommandArgument),
      shell: true,
    };
  }

  return { command, args: [...argumentsList], shell: false };
}

function quoteCommandArgument(argument: string): string {
  // cmd.exe expands percent variables even inside quoted arguments.
  if (argument.includes("%") || /[\r\n]/u.test(argument)) {
    throw new Error("Windows cmd arguments with percent expansion or line breaks cannot be quoted safely");
  }

  return `"${argument.replaceAll('"', '""')}"`;
}
