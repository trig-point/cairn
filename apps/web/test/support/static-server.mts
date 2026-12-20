import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

export const contentTypes = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  },
) as Readonly<Record<string, string>>;

export type StaticServer = Readonly<{
  port: number;
  server: Server;
}>;

function getErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const errorWithCode = error as Error & { code?: unknown };
  return typeof errorWithCode.code === "string" ? errorWithCode.code : undefined;
}

export function sendTextResponse(
  response: ServerResponse<IncomingMessage>,
  statusCode: number,
  body: string,
): void {
  response.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(body);
}

export async function serveStaticRequest(
  request: Pick<IncomingMessage, "method" | "url">,
  response: ServerResponse<IncomingMessage>,
  outputDirectory: string,
  cacheBuiltAssets = false,
): Promise<void> {
  if (request.method !== "GET" || request.url === undefined) {
    sendTextResponse(response, request.url === undefined ? 400 : 405, "Invalid request");
    return;
  }

  let requestPathname: string;
  try {
    requestPathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
  } catch {
    sendTextResponse(response, 400, "Invalid request path");
    return;
  }

  const relativeRequestPath = requestPathname === "/" ? "index.html" : requestPathname.slice(1);
  const requestedFilePath = resolve(outputDirectory, relativeRequestPath);
  const outputDirectoryPrefix = outputDirectory.endsWith(sep)
    ? outputDirectory
    : `${outputDirectory}${sep}`;
  if (
    requestedFilePath !== outputDirectory &&
    !requestedFilePath.startsWith(outputDirectoryPrefix)
  ) {
    sendTextResponse(response, 403, "Forbidden");
    return;
  }

  try {
    const fileStats = await stat(requestedFilePath);
    if (!fileStats.isFile()) {
      sendTextResponse(response, 404, "Not found");
      return;
    }
    const fileContents = await readFile(requestedFilePath);
    const contentType = contentTypes[extname(requestedFilePath).toLowerCase()]
      ?? "application/octet-stream";
    const cacheControl = cacheBuiltAssets && relativeRequestPath.startsWith("assets/") ? { "Cache-Control": "public, max-age=31536000, immutable" } : {};
    response.writeHead(200, { "Content-Type": contentType, ...cacheControl });
    response.end(fileContents);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      sendTextResponse(response, 404, "Not found");
      return;
    }
    throw error;
  }
}

function sendServerError(response: ServerResponse<IncomingMessage>, error: unknown): void {
  if (response.headersSent) {
    response.destroy(error instanceof Error ? error : new Error("Static server error"));
    return;
  }
  sendTextResponse(response, 500, "Static server error");
}

export async function startStaticServer(outputDirectory: string, { cacheBuiltAssets = false } = {}): Promise<StaticServer> {
  const server = createServer((request, response) => {
    void serveStaticRequest(request, response, outputDirectory, cacheBuiltAssets).catch((error: unknown) => {
      sendServerError(response, error);
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const handleListening = (): void => {
      server.off("error", handleError);
      resolvePromise();
    };
    const handleError = (error: Error): void => {
      server.off("listening", handleListening);
      rejectPromise(error);
    };
    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Static server did not expose an ephemeral port");
  }
  return { port: address.port, server };
}

export function closeStaticServer(server: Server): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error?: Error) => {
      if (error === undefined) {
        resolvePromise();
        return;
      }
      rejectPromise(error);
    });
  });
}
