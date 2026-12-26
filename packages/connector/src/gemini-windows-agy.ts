import { nativeLaunchTarget } from "./managed-pane-launch.ts";
import { isWindowsAgyInstall } from "./windows-agy-install.ts";

/** Where agy is on Windows, as its resolver finds it on PATH; undefined when it finds none. */
export type WindowsAgyResolver = () => Promise<string | undefined>;

export async function windowsAgyExecutable(registered: string | undefined, resolve: WindowsAgyResolver | undefined):
  Promise<Readonly<{ executable: string }> | "unavailable" | "elsewhere"> {
  const found = registered === undefined || registered === "" ? await resolve?.() : registered;
  const target = found === undefined ? undefined : await nativeLaunchTarget(found);
  if (target?.kind !== "native") return "unavailable";
  return isWindowsAgyInstall(target.executable) ? { executable: target.executable } : "elsewhere";
}
