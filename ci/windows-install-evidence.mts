export const windowsDesktopCodes = Object.freeze({
  sessionZero: "WINDOWS_DESKTOP_SESSION_ZERO",
  wrongOwner: "WINDOWS_DESKTOP_WRONG_OWNER",
  noShell: "WINDOWS_DESKTOP_NO_SHELL",
  queryFailed: "WINDOWS_DESKTOP_QUERY_FAILED",
});

export type WindowsDesktopCode = typeof windowsDesktopCodes[keyof typeof windowsDesktopCodes];

export function isWindowsDesktopCode(value: unknown): value is WindowsDesktopCode {
  return Object.values(windowsDesktopCodes).some(code => code === value);
}

export const windowsSecurityCodes = Object.freeze({
  baselineMissing: "DEFENDER_BASELINE_MISSING",
  stateUnreadable: "DEFENDER_STATE_UNREADABLE",
  protectionDrift: "DEFENDER_PROTECTION_DRIFT",
});

export type WindowsSecurityCode = typeof windowsSecurityCodes[keyof typeof windowsSecurityCodes];
export type WindowsReadinessCode = WindowsDesktopCode | WindowsSecurityCode;

export function isWindowsReadinessCode(check: unknown, value: unknown): value is WindowsReadinessCode {
  if (check === "desktop-session") return isWindowsDesktopCode(value);
  return check === "security-state" && Object.values(windowsSecurityCodes).some(code => code === value);
}

const windowsEditions = new Map([
  ["2", "Windows Server"],
  ["3", "Windows Server"],
  ["10", "Windows 10"],
  ["11", "Windows 11"],
]);

export function windowsEditionLabel(code: string | undefined): string | undefined {
  return windowsEditions.get(code ?? "");
}
