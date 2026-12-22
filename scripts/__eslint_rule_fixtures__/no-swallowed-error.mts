export function readOptional(load: () => string): string | undefined {
  try { return load(); } catch { return undefined; }
}

export function cleanUp(remove: () => Promise<void>): void {
  void remove().catch(() => undefined);
}

export function readCode(load: () => string): string | null {
  try { return load(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "unreadable";
  }
}

export function readOrReport(load: () => string, onDiagnostic: (message: string, error: unknown) => void): string | undefined {
  try { return load(); } catch (error) {
    onDiagnostic("load failed", error);
    return undefined;
  }
}
