import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { classifyHarness, harnessRouteFromUrl, harnessVersionIn, isHarnessCliPath, parseHarnessCliReading, parseHarnessReport, type HarnessCliCopy, type HarnessCliReading, type HarnessReport } from "../src/fleet/harness.ts";
import { parseConnectorFrame, serializeHeartbeat } from "../src/fleet/uplink-wire.ts";

const harness: HarnessReport = {
  cairn: { status: "read", value: { version: "0.1.0", build: "f00fbd88d4a1c3c7b5d2d6c0e0f1a2b3c4d5e6f7", generation: 1290 } },
  claudeConfig: { status: "read", value: { commit: "d7e4deab0e9f1c50d19ded295d2795861ca51fd1", generation: 712, dirty: true } },
  claudeCode: { status: "read", value: { version: "2.1.296" } },
  codex: { status: "unknown", reason: "not-installed" },
  codexConfig: { status: "unknown", reason: "not-a-checkout" },
  routing: {
    claude: { status: "read", value: { kind: "not-set" } },
    codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } },
  },
};

const hello = { type: "connector.hello", protocolVersion: 19, forkCommit: "fork", daemonProtocolVersion: 20 };

void test("the harness report survives the hello and heartbeat parsers", () => {
  const parsedHello = parseConnectorFrame(JSON.stringify({ ...hello, harness }));
  assert.deepEqual(parsedHello.type === "connector.hello" ? parsedHello.harness : undefined, harness);
  const parsedHeartbeat = parseConnectorFrame(serializeHeartbeat({ nonce: "1", sentAtMilliseconds: 1, harness }));
  assert.deepEqual(parsedHeartbeat.type === "connector.heartbeat" ? parsedHeartbeat.harness : undefined, harness);
});

void test("an agy reading survives the parsers, and a report without one stays without one", () => {
  const agy = { status: "read", value: { version: "1.6.1" }, source: "pane", path: "C:\\tools\\agy\\bin\\agy.exe", alternates: [] } satisfies HarnessCliReading;
  const parsed = parseConnectorFrame(JSON.stringify({ ...hello, harness: { ...harness, agy } }));
  assert.deepEqual(parsed.type === "connector.hello" ? parsed.harness?.agy : undefined, agy);
  assert.equal("agy" in parseHarnessReport(harness), false);
});

void test("a bad field reads unknown and nothing a sender adds is passed on", () => {
  const parsed = parseHarnessReport({
    ...harness,
    extra: "private-value",
    claudeCode: { status: "read", value: { version: "private-value" } },
    codex: { status: "unknown", reason: "future-reason" },
    codexConfig: { status: "read", value: { commit: "d7e4dea", generation: 1, dirty: false, path: "private-path" } },
    routing: { claude: { status: "read", value: { kind: "endpoint", host: "proxy/v1?key=private", port: 443 } }, codex: harness.routing.codex },
  });
  assert.equal(JSON.stringify(parsed).includes("private"), false);
  assert.deepEqual(parsed.claudeCode, { status: "unknown", reason: "unparsed" });
  assert.deepEqual(parsed.codex, { status: "unknown", reason: "unparsed" });
  assert.deepEqual(parsed.codexConfig, { status: "unknown", reason: "unparsed" });
  assert.deepEqual(parsed.routing.claude, { status: "unknown", reason: "unparsed" });
});

void test("a CLI's version output yields its version, and output with none yields nothing", () => {
  assert.equal(harnessVersionIn("2.1.296 (Claude Code)\n"), "2.1.296");
  assert.equal(harnessVersionIn("codex-cli 0.161.0\n"), "0.161.0");
  // The exact stdout of `agy --version`, read from agy.exe on Windows.
  assert.equal(harnessVersionIn("1.6.1\n"), "1.6.1");
  assert.equal(harnessVersionIn("codex-cli 0.162.0-alpha.3"), "0.162.0-alpha.3");
  assert.equal(harnessVersionIn("error: not logged in"), undefined);
  assert.equal(harnessVersionIn(""), undefined);
  assert.equal(harnessVersionIn("v10.0.0.1"), undefined);
});

void test("a base URL reduces to its host and port only", () => {
  assert.deepEqual(harnessRouteFromUrl("http://127.0.0.1:2455/backend-api/codex"), { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } });
  assert.deepEqual(harnessRouteFromUrl("https://user:secret@api/v1?key=abc"), { status: "read", value: { kind: "endpoint", host: "api", port: 443 } });
  assert.deepEqual(harnessRouteFromUrl("http://[::1]:3456"), { status: "read", value: { kind: "endpoint", host: "[::1]", port: 3456 } });
  assert.deepEqual(harnessRouteFromUrl("not a url"), { status: "unknown", reason: "unparsed" });
  assert.deepEqual(harnessRouteFromUrl("file:///etc/passwd"), { status: "unknown", reason: "unparsed" });
});

void test("a routing value never carries a path, query or credential", () => {
  const secret = fc.stringMatching(/^[A-Za-z0-9]{8,16}$/u);
  fc.assert(fc.property(
    fc.constantFrom("http", "https", "ws"), secret, secret, fc.domain(), fc.option(fc.integer({ min: 1, max: 65_535 }), { nil: undefined }),
    secret, secret,
    (scheme, user, password, host, port, pathPart, queryValue) => {
      const url = `${scheme}://${user}:${password}@${host}${port === undefined ? "" : `:${String(port)}`}/${pathPart}?token=${queryValue}#frag`;
      const reading = harnessRouteFromUrl(url);
      const text = JSON.stringify(reading);
      for (const leaked of [user, password, pathPart, queryValue, "?", "/", "@", "#"]) {
        assert.equal(text.includes(leaked) && !host.includes(leaked), false, `${leaked} leaked from ${url}`);
      }
      if (reading.status === "read") assert.deepEqual(Object.keys(reading.value).sort(), ["host", "kind", "port"]);
    },
  ));
});

const serviceCopy: HarnessCliCopy = { path: "/opt/homebrew/bin/codex", origin: "service", version: { status: "read", value: { version: "0.170.0" } } };
const paneCodex = { status: "read", value: { version: "0.180.0" }, source: "pane", path: "/opt/member/bin/codex", alternates: [serviceCopy] } satisfies HarnessCliReading;

void test("only an absolute install path naming the CLI crosses the wire, judged by its own shape", () => {
  const rows: ReadonlyArray<readonly [string, boolean]> = [
    ["/usr/local/bin/codex", true], ["C:\\tools\\npm\\codex.cmd", true], ["\\\\server\\share\\codex.EXE", true],
    ["relative/codex", false], ["C:codex.exe", false], ["/usr/local/bin/claude", false], ["/usr/bin/codex\nPATH=/evil", false],
    ["C:\\tools\\codex.sh", false], [`/${"a".repeat(1100)}/codex`, false],
  ];
  for (const [path, accepted] of rows) assert.equal(isHarnessCliPath(path, "codex"), accepted, path);
});

void test("a bad alternate voids the alternates and nothing else, and the cap carries the total", () => {
  assert.deepEqual(parseHarnessCliReading(paneCodex, "codex"), paneCodex);
  const badAlternate = { ...paneCodex, alternates: [serviceCopy, { ...serviceCopy, path: "codex" }], alternatesTruncated: { total: 9 } };
  assert.deepEqual(parseHarnessCliReading(badAlternate, "codex"), { status: "read", value: { version: "0.180.0" }, source: "pane", path: paneCodex.path });
  const nine = { ...paneCodex, alternates: Array.from({ length: 9 }, () => serviceCopy) };
  assert.equal(parseHarnessCliReading(nine, "codex").alternates, undefined);
  const capped = { ...paneCodex, alternates: Array.from({ length: 8 }, () => serviceCopy), alternatesTruncated: { total: 11 } };
  assert.deepEqual(parseHarnessCliReading(capped, "codex").alternatesTruncated, { total: 11 });
  assert.deepEqual(parseHarnessCliReading({ ...paneCodex, path: "/usr/bin/claude", cwd: "/private" }, "codex"),
    { status: "read", value: { version: "0.180.0" }, source: "pane", alternates: [serviceCopy] });
});

void test("an old sidecar's copy of a reading drops source, path and alternates, and a reading with no source is judged as service", () => {
  const sent = parseConnectorFrame(serializeHeartbeat({ nonce: "1", sentAtMilliseconds: 1, harness: { ...harness, codex: paneCodex } }));
  const received = sent.type === "connector.heartbeat" ? sent.harness?.codex : undefined;
  assert.deepEqual(received, paneCodex);
  // An old sidecar rebuilds a reading from status and value alone.
  const oldSidecar = { status: received?.status, value: received?.status === "read" ? received.value : undefined };
  assert.deepEqual(parseHarnessCliReading(oldSidecar, "codex"), { status: "read", value: { version: "0.180.0" } });
  const reference = { ...harness, codexConfig: { status: "read", value: { commit: "d".repeat(40), generation: 1, dirty: false } }, codex: paneCodex } satisfies HarnessReport;
  assert.deepEqual(classifyHarness(reference, { ...reference, codex: parseHarnessCliReading(oldSidecar, "codex") }).codex, { state: "current", reason: "service-sourced" });
  assert.deepEqual(classifyHarness(reference, reference).codex, { state: "current" });
});
