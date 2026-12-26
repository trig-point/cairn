import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import type test from "node:test";

type Record = { body: { stringValue: string }; attributes: { key: string; value: { stringValue?: string; intValue?: string } }[] };

/** Collects host outages through the settings file beside a sandbox's config. */
export async function outageCollector(context: test.TestContext, configPath: string) {
  const received: { [key: string]: string | undefined }[] = [];
  let arrived = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { resourceLogs: { scopeLogs: { logRecords: Record[] }[] }[] };
      const record = payload.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
      received.push(Object.fromEntries(record.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue])));
      response.end("{}");
      arrived.resolve();
      arrived = Promise.withResolvers<void>();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address() as { port: number };
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(join(dirname(configPath), "grafana-cloud.env"),
    `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${address.port}\nOTEL_EXPORTER_OTLP_HEADERS=authorization=synthetic\n`);
  return {
    async next() {
      while (received.length === 0) await arrived.promise;
      return received;
    },
  };
}
