// PowerShell reads the four typographic single quotes as quotes too.
export function quotePowerShell(value: string): string { return `'${value.replaceAll(/['\u2018\u2019\u201A\u201B]/gu, "$&$&")}'`; }

export function shellCommandLine(platform: NodeJS.Platform, words: readonly string[]): string {
  // A bare comma makes an array in PowerShell, and a leading at sign splats a variable.
  const bareWord = platform === "win32" ? /^[\w%+=:./\\-]+$/u : /^[\w@%+=:,./-]+$/u;
  return words.map(word => bareWord.test(word) ? word
    : platform === "win32" ? quotePowerShell(word) : `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}
