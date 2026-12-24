export function quotePowerShell(value: string): string { return `'${value.replaceAll("'", "''")}'`; }

export function shellCommandLine(platform: NodeJS.Platform, words: readonly string[]): string {
  const bareWord = platform === "win32" ? /^[\w@%+=:,./\\-]+$/u : /^[\w@%+=:,./-]+$/u;
  return words.map(word => bareWord.test(word) ? word
    : platform === "win32" ? quotePowerShell(word) : `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}
