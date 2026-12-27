import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type test from "node:test";
import { listener } from "./otlp-listener.mts";

type Record = { body: { stringValue: string }; attributes: { key: string; value: { stringValue?: string; intValue?: string } }[] };

/** Collects host outages through the settings file beside a sandbox's config. */
export async function outageCollector(context: test.TestContext, configPath: string) {
  const collector = await listener(context);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(join(dirname(configPath), "grafana-cloud.env"),
    `OTEL_EXPORTER_OTLP_ENDPOINT=${collector.endpoint}\nOTEL_EXPORTER_OTLP_HEADERS=authorization=synthetic\n`);
  return {
    async next() {
      while (collector.received.length === 0) await collector.nextRequest();
      return collector.received.map(({ body }) => {
        const payload = JSON.parse(body) as { resourceLogs: { scopeLogs: { logRecords: Record[] }[] }[] };
        const record = payload.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
        return Object.fromEntries(record.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]));
      });
    },
  };
}
