import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

// Run by the credential owner with the handoff in its environment; argv[2] stands in for the account home.
const account = os.userInfo();
os.userInfo = () => ({ ...account, homedir: process.argv[2] });
syncBuiltinESMExports();
const { openSeatTransport, providerEndpoint, windowsCurlDirectory } = await import("../../src/seat-transport.ts");
const route = {
  kind: "gateway",
  baseUrl: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL,
  credentialHeaderFile: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE,
};
const endpoint = providerEndpoint(route);
const send = openSeatTransport(route, endpoint, new AbortController().signal, async action => await action(() => {}), undefined, false,
  undefined, { cwd: windowsCurlDirectory(), deadline: Date.now() + Number(process.argv[3]) });
const response = await send(endpoint.href, { method: "POST", body: "{}" });
console.log(JSON.stringify({ status: response.status, ...await response.json() }));
