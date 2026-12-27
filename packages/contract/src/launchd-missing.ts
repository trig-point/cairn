/** Whether a failed `launchctl print` says the service, or with `missingGui` the user's gui domain, does not exist. */
export function missingLaunchdService(printed: Readonly<{ exitCode: number; stderr: string }>, missingGui: boolean): boolean {
  return (printed.exitCode === 113 && /could not find service/iu.test(printed.stderr))
    || (missingGui && [112, 113, 125].includes(printed.exitCode)
      && /could not find domain for user gui: \d+\s*$|could not print domain: 125: domain does not support specified action\s*$/imu.test(printed.stderr));
}
