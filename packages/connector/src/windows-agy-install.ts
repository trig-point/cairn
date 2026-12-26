/** The one place agy installs itself, which is also the only one capture recognizes. */
export function isWindowsAgyInstall(path: string): boolean {
  return path.replaceAll("\\", "/").toLowerCase().endsWith("/appdata/local/agy/bin/agy.exe");
}
