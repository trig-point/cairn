import { nativeLaunchTarget } from "./managed-pane-launch.ts";

/** Where agy is on Windows, as its resolver finds it on PATH; undefined when it finds none. */
export type WindowsAgyResolver = () => Promise<string | undefined>;

/** The one place agy installs itself, which is also the only one capture recognizes. */
export function isWindowsAgyInstall(path: string): boolean {
  return path.replaceAll("\\", "/").toLowerCase().endsWith("/appdata/local/agy/bin/agy.exe");
}

export async function windowsAgyExecutable(registered: string | undefined, resolve: WindowsAgyResolver | undefined):
  Promise<Readonly<{ executable: string }> | "unavailable" | "elsewhere"> {
  const found = registered === undefined || registered === "" ? await resolve?.() : registered;
  const target = found === undefined ? undefined : await nativeLaunchTarget(found);
  if (target?.kind !== "native") return "unavailable";
  return isWindowsAgyInstall(target.executable) ? { executable: target.executable } : "elsewhere";
}
