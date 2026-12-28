/** A child's variables: `base` without the unset names, with the set ones added. */
export function childEnvironment(base: NodeJS.ProcessEnv, set: Readonly<Record<string, string>>, unset: readonly string[],
  platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  // Windows reads names without regard to case, so every spelling of a name has to go.
  const key = (name: string) => platform === "win32" ? name.toUpperCase() : name;
  const replaced = new Set([...unset, ...Object.keys(set)].map(key));
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !replaced.has(key(name)))), ...set };
}

/** Muse charges a card when this is set, whatever sign-in the machine has, so Cairn never hands it to Muse. */
export const MUSE_API_KEY_NAME = "META_API_KEY";

export function withoutMuseKey(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return childEnvironment(base, {}, [MUSE_API_KEY_NAME], platform);
}
