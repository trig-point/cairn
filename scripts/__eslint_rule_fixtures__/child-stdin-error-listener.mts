import { execFile } from "node:child_process";

export function run(input: string): void {
  const child = execFile("powershell.exe", ["-NoProfile"], { windowsHide: true }, () => undefined);
  child.stdin?.end(input);
}
