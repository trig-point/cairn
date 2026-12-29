/** What every Muse program Cairn runs takes, so that it reaches this machine's gateway and nothing else. */
export function museLaunch(baseUrl: string) {
  const endpoint = `${baseUrl}/v1`;
  // Telemetry would send the key in META_API_KEY to Meta, and either tui question would swallow the brief.
  const settings = ["-c", "telemetry.enabled=false", "-c", "tui.feedback_enabled=false", "-c", "tui.welcome_shown=true"];
  return {
    // For a pane: no quote survives Windows PowerShell 5.1, so no JSON value is typed there.
    flags: ["--base-url", endpoint, ...settings],
    // `muse serve` has no --base-url, and it is started without a shell.
    serveArgs: ["serve", "-c", `endpoint_transport=${JSON.stringify({ base_url: endpoint, auth: "bearer" })}`, ...settings],
    env: {
      META_API_KEY: "cairn-gateway-placeholder",
      MUSE_NO_AUTO_UPDATE: "1",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    },
  } as const;
}

export type MuseLaunch = ReturnType<typeof museLaunch>;

/** Listing reads this machine's files only, so it needs no gateway and no key: Muse's echo provider serves it. */
export const MUSE_LIST_LAUNCH = {
  serveArgs: ["serve", "--provider", "echo", "-c", "telemetry.enabled=false"],
  env: { MUSE_NO_AUTO_UPDATE: "1" },
} as const;
