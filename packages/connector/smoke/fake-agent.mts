#!/usr/bin/env node
/**
 * Stands in for Claude Code or Codex in the gateway smoke, so the smoke can be proven against echo
 * balancers with no account. It builds its request from its launch line alone, as the real CLI must:
 *
 *   claude mode: `--settings <file> -p <prompt>`; sends a credential-free CONNECT through the settings
 *                file's proxy URL and expects it back carrying the connector's Proxy-Authorization
 *   codex mode:  `exec ... -c model_providers.cairn-gateway.* ... <prompt>`; sends a WebSocket upgrade
 *                with no credential to the provider's base URL and expects it back carrying the
 *                connector's Authorization
 *
 * It prints GATEWAY-SMOKE-OK and exits 0 when the echo comes back as expected.
 */
import { readFileSync } from "node:fs";
import { connect } from "node:net";

const REPLY = "GATEWAY-SMOKE-OK";
const argumentsList = process.argv.slice(2);

function valueAfter(flag: string): string {
  const value = argumentsList[argumentsList.indexOf(flag) + 1];
  if (!argumentsList.includes(flag) || value === undefined) throw new Error(`missing ${flag}`);
  return value;
}

/** One `-c key=value` override; values here are TOML literal strings or arrays of them. */
function override(key: string): string {
  const prefix = `${key}=`;
  const entry = argumentsList.find((argument) => argument.startsWith(prefix));
  if (entry === undefined) throw new Error(`missing -c ${key}`);
  return entry.slice(prefix.length);
}

function literal(value: string): string {
  if (!value.startsWith("'") || !value.endsWith("'")) throw new Error(`not a TOML literal string: ${value}`);
  return value.slice(1, -1);
}

async function echoed(host: string, port: number, request: Buffer): Promise<Buffer> {
  const connection = connect({ host, port, allowHalfOpen: true });
  const received: Buffer[] = [];
  connection.on("data", (bytes: Buffer) => received.push(bytes));
  await new Promise<void>((resolve, reject) => {
    connection.once("connect", resolve);
    connection.once("error", reject);
  });
  connection.end(request);
  await new Promise<void>((resolve, reject) => {
    connection.once("end", resolve);
    connection.once("error", reject);
  });
  connection.destroy();
  return Buffer.concat(received);
}

async function claude(): Promise<boolean> {
  const settings = JSON.parse(readFileSync(valueAfter("--settings"), "utf8")) as { env: Record<string, string> };
  if (process.env.HTTPS_PROXY !== undefined || process.env.NODE_EXTRA_CA_CERTS !== undefined) throw new Error("the route leaked into the environment");
  if ((settings.env.NODE_EXTRA_CA_CERTS ?? "") === "") throw new Error("the settings file names no CA");
  const proxy = new URL(settings.env.HTTPS_PROXY ?? "");
  if (proxy.username !== "" || proxy.password !== "") throw new Error("the proxy URL carries a credential");
  const target = "api.anthropic.com:443";
  const echo = (await echoed(proxy.hostname, Number(proxy.port), Buffer.from(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))).toString("latin1");
  return echo.startsWith(`CONNECT ${target} HTTP/1.1\r\n`) && /\r\nProxy-Authorization: Bearer \S+\r\n/u.test(echo);
}

async function codex(): Promise<boolean> {
  const provider = "model_providers.cairn-gateway";
  if (literal(override("model_provider")) !== "cairn-gateway" || override(`${provider}.supports_websockets`) !== "true") throw new Error("no WebSocket gateway provider");
  if (argumentsList.some((argument) => argument.includes(".auth."))) throw new Error("the provider carries an auth command");
  const base = new URL(literal(override(`${provider}.base_url`)));
  const request = Buffer.from(`GET ${base.pathname}/responses HTTP/1.1\r\nHost: ${base.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
    + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n`);
  return (await echoed(base.hostname, Number(base.port), request)).toString("latin1").includes("\r\nAuthorization: Bearer ");
}

const ok = argumentsList.includes("--settings") ? await claude() : argumentsList[0] === "exec" ? await codex() : false;
if (ok) process.stdout.write(`${REPLY}\n`);
process.exitCode = ok ? 0 : 1;
