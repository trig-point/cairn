type ParentEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * PowerShell's module cache path from the parent, unchanged when it is set and non-empty, otherwise nothing.
 * Windows CI images point it at a prebuilt cache; a child without it rescans every module on each start (CAI-6382).
 */
export function inheritedModuleCachePath(parent: ParentEnvironment): { PSModuleAnalysisCachePath?: string } {
  const value = parent.PSModuleAnalysisCachePath;
  return value === undefined || value === "" ? {} : { PSModuleAnalysisCachePath: value };
}

/** The Windows variables a child environment built from scratch keeps from its parent: the system root and the module cache path. */
export function windowsChildVariables(parent: ParentEnvironment): { SystemRoot?: string; PSModuleAnalysisCachePath?: string } {
  const systemRoot = parent.SystemRoot || parent.SYSTEMROOT;
  return { ...(systemRoot === undefined || systemRoot === "" ? {} : { SystemRoot: systemRoot }), ...inheritedModuleCachePath(parent) };
}
