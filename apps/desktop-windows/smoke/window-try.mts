import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
const folder = process.argv[2]!;
const PORT = 47813;
const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><title>${request.url}</title><body style="font:20px sans-serif"><h1>Window test ${request.url}</h1><p><a id=plain href="/asks/1">ask</a></p><p><a id=blank target=_blank href="/board">board</a></p><p><a id=foreign target=_blank href="ftp://elsewhere.invalid/">other site</a></p>`);
}).listen(47812, "127.0.0.1");
type Target = { type: string; url: string; id: string; webSocketDebuggerUrl: string };
const pages = async (): Promise<Target[]> => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json() as Target[]).filter((target) => target.type === "page");
async function until<Value>(name: string, read: () => Promise<Value | undefined | false>): Promise<Value> {
  const end = Date.now() + 12_000;
  while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch { /* not up yet */ } await new Promise((done) => setTimeout(done, 200)); }
  throw new Error("never happened: " + name);
}
async function send(target: Target, method: string, params: object = {}): Promise<any> {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  const reply = await new Promise<any>((done) => { socket.onmessage = (event) => { const message = JSON.parse(String(event.data)); if (message.id === 1) done(message); }; socket.send(JSON.stringify({ id: 1, method, params })); });
  socket.close(); return reply.result;
}
const evaluate = async (target: Target, expression: string) => (await send(target, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
async function click(target: Target, selector: string, button: "left" | "middle"): Promise<void> {
  await until(selector + " on the page", () => evaluate(target, `document.readyState === "complete" && !!document.querySelector("${selector}")`));
  const box = await evaluate(target, `(()=>{window.seen=[];for(const kind of ["mousedown","mouseup","click","auxclick"])addEventListener(kind,(event)=>seen.push(kind+event.button),{once:true});const r=document.querySelector("${selector}").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((done) => { socket.onopen = done; });
  let id = 0; for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) { const mine = ++id; await new Promise<void>((done) => { socket.onmessage = (event) => { if (JSON.parse(String(event.data)).id === mine) done(); }; socket.send(JSON.stringify({ id: mine, method: "Input.dispatchMouseEvent", params: { type, ...box, button: type === "mouseMoved" ? "none" : button, buttons: type === "mousePressed" ? (button === "middle" ? 4 : 1) : 0, clickCount: type === "mouseMoved" ? 0 : 1 } })); }); }
  socket.close(); console.log("clicked", selector, button, await evaluate(target, "seen.join()").catch(() => "page changed"));
}
const windows = (pid: number, action = "list", title = ""): string[] => execFileSync("powershell", ["-NoProfile", "-File", `${folder}/../window-list.ps1`, "-ProcessId", String(pid), "-Action", action, "-Title", title], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
let failed = 0;
const check = (name: string, good: boolean, seen: unknown) => { if (!good) failed++; console.log(`${good ? "ok" : "NOT OK"} - ${name}: ${JSON.stringify(seen)}`); };
const app = spawn(`${folder}/HarborwallTest.exe`, { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: "ignore" });
try {
  const main = await until("main page", async () => (await pages()).find((page) => page.url.endsWith(":47812/")));
  await click(main, "#plain", "middle");
  const ask = await until("window from a middle click", async () => (await pages()).find((page) => page.url.endsWith("/asks/1")));
  check("a middle click opens the link in a new app window and leaves the first page alone", (await evaluate(main, "location.pathname")) === "/", (await pages()).map((page) => page.url));
  await click(ask, "#blank", "left");
  const board = await until("window from the second window", async () => (await pages()).find((page) => page.url.endsWith("/board")));
  await click(main, "#foreign", "left"); await new Promise((done) => setTimeout(done, 1500));
  check("another site's link opens no app window", (await pages()).length === 3, (await pages()).length);
  check("the new window may show notifications", (await evaluate(ask, "Notification.requestPermission()")) === "granted", await evaluate(ask, "Notification.permission"));
  await evaluate(main, "localStorage.setItem('signedIn','yes')");
  check("windows share the sign-in storage", (await evaluate(board, "localStorage.getItem('signedIn')")) === "yes", await evaluate(board, "localStorage.getItem('signedIn')"));
  const open = windows(app.pid!); check("three windows are on screen", open.length === 3, open);
  const closed = windows(app.pid!, "close", "newest");
  await until("one page gone", async () => (await pages()).length === 2);
  check("closing an extra window really closes it", true, closed);
  windows(app.pid!, "close", "oldest"); await new Promise((done) => setTimeout(done, 1000));
  const left = windows(app.pid!); check("closing the first window only hides it", left.length === 1 && (await pages()).length === 2 && app.exitCode === null, { left, pages: (await pages()).length });
  check("the first page knows it is hidden", (await evaluate(main, "document.visibilityState")) === "hidden", await evaluate(main, "document.visibilityState"));
  const extra = (await pages()).find((page) => !page.url.endsWith(":47812/"))!;
  await send(extra, "Runtime.evaluate", { expression: "window.focus()" }); await new Promise((done) => setTimeout(done, 800));
  check("a notification click in an extra window doesn't bring up the first one", windows(app.pid!).length === 1, windows(app.pid!));
  await send(main, "Runtime.evaluate", { expression: "window.focus()" });
  await until("first window back", async () => windows(app.pid!).length === 2); check("one in the first window brings it back", true, windows(app.pid!));
} catch (error) { failed++; console.log("NOT OK -", String(error)); console.log(await pages().catch(() => "no debugging port")); }
finally { app.kill(); server.close(); server.closeAllConnections(); }
console.log(failed === 0 ? "all passed" : `${failed} failed`); process.exitCode = failed === 0 ? 0 : 1;
