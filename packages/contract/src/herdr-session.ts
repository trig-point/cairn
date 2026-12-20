/**
 * herdr keeps a named session's sockets in `<herdr directory>/sessions/<name>/` and the default
 * session's sockets in `<herdr directory>/` itself (herdr 0.9.1, `herdr session list --json`).
 */
const HERDR_SESSIONS_DIRECTORY_NAME = "sessions";

/** herdr lists its unnamed session as "default"; config leaves the key unset for it instead. */
export const HERDR_DEFAULT_SESSION_LABEL = "default";

export const HERDR_SESSION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** The dot in a Windows named pipe's `\\.\pipe\` device prefix names the local machine, not a directory. */
const WINDOWS_PIPE_PREFIX_PATTERN = /^[\\/]{2}\.[\\/]pipe[\\/]/iu;

/**
 * The socket path the connector dials, decoded exactly as `decodeUnixSocketPath` decodes it and
 * without a named pipe's device prefix; "malformed" when a percent escape does not decode.
 */
function socketPathSegments(socketUrl: string): string[] | "malformed" | undefined {
  if (!URL.canParse(socketUrl)) {
    return undefined;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(new URL(socketUrl).pathname);
  } catch {
    return "malformed";
  }
  return decodedPath
    .replace(WINDOWS_PIPE_PREFIX_PATTERN, "")
    .split(/[\\/]/u)
    .filter((segment) => segment.length > 0);
}

/**
 * The herdr session a socket path belongs to, read from herdr's directory layout; undefined is
 * herdr's default session. The marker ignores case because macOS resolves `Sessions/` to `sessions/`.
 */
function herdrSessionOfSocketPath(segments: readonly string[]): string | undefined {
  const sessionsSegment = segments.at(-3);
  return sessionsSegment?.toLowerCase() === HERDR_SESSIONS_DIRECTORY_NAME ? segments.at(-2) : undefined;
}

export function describeHerdrSession(session: string | undefined): string {
  return session === undefined ? "herdr's default session" : `herdr session "${session}"`;
}

/**
 * Why a socket URL does not belong to the configured session, or undefined when it does. A socket
 * in any other session would feed that session's agents to the fleet, so the mismatch is refused.
 * A decoded dot segment is refused outright: the kernel resolves it at dial time, and through a
 * symlink it can land somewhere a string rewrite here would not predict. Symlinks are not followed.
 */
export function herdrSessionSocketMismatch(
  configuredSession: string | undefined,
  configKey: string,
  socketUrl: string,
): string | undefined {
  const segments = socketPathSegments(socketUrl);
  if (segments === undefined) {
    return undefined;
  }
  if (segments === "malformed") {
    return `${configKey} is not a decodable socket path: a percent escape in it is malformed`;
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return `${configKey} must name the socket by its plain path, with no "." or ".." segment once decoded`;
  }
  const socketSession = herdrSessionOfSocketPath(segments);
  if (socketSession === configuredSession) {
    return undefined;
  }
  return `${configKey} is a socket of ${describeHerdrSession(socketSession)}, but daemon.session selects ${describeHerdrSession(configuredSession)}; point the socket at that session's directory or change daemon.session`;
}
