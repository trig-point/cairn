export function decodeUnixSocketPath(stateFeedUrlValue: string): string {
  const stateFeedUrl = new URL(stateFeedUrlValue);
  if (stateFeedUrl.protocol !== "unix:") {
    throw new Error("daemon.stateFeedUrl must use the unix: scheme");
  }
  if (stateFeedUrl.hostname.length > 0 || !stateFeedUrl.pathname.startsWith("/")) {
    throw new Error("daemon.stateFeedUrl must name an absolute Unix socket path");
  }
  return decodeURIComponent(stateFeedUrl.pathname);
}
