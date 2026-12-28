/** A person's own Muse keys: no Muse that Cairn starts inherits them. A start may still set its own. */
export const MUSE_INHERITED_KEYS = ["META_API_KEY", "META_AI_KEY"] as const;

/** A child's variables: `base` without the unset names, with the set ones added. */
export function childEnvironment(base: NodeJS.ProcessEnv, set: Readonly<Record<string, string>>, unset: readonly string[],
  platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  // Windows reads names without regard to case, so every spelling of a name has to go.
  const key = (name: string) => platform === "win32" ? name.toUpperCase() : name;
  const replaced = new Set([...unset, ...Object.keys(set)].map(key));
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !replaced.has(key(name)))), ...set };
}
