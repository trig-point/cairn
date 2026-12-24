import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { AdmissionClock } from "./admission-probe.ts";
import { withinGatewayReadiness } from "./model-gateway-dashboard.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const LOGIN_SETUP_MILLISECONDS = 60_000;
/** codex-lb counts refused logins over one minute, so a longer answer is not its limit. */
const LONGEST_LOGIN_WAIT_SECONDS = 120;

type UserLogin = Readonly<{ username: string; password: string }>;
type SavedLogins = Readonly<{ admin: UserLogin; operator: UserLogin; guest: Readonly<{ password: string }> }>;
type LoginState = "ok" | "refused";
type LoginReply = Readonly<{ admin?: LoginState; operator?: LoginState; guest?: LoginState; wait?: number; failed?: string }>;

/** Its message is safe to print: it never holds a password or a codex-lb reply. */
export class CodexLoginsProblem extends Error {}

/** `saved` holds all three logins and is written before codex-lb gets them; the other two are what the connector reads. */
export function codexLoginPaths(stateDirectory: string) {
  const inFolder = (name: string) => join(stateDirectory, "model-gateway", name);
  return { saved: inFolder("codex-lb-logins.json"), operator: inFolder("codex-lb-operator.json"), guest: inFolder("codex-lb-guest.json") };
}

/**
 * Runs in the container, where codex-lb lets a local caller set the first password. It repeats safely after a stop, and
 * prints only states. The guest password comes before guest access, which without one is open to anyone who reaches the port.
 */
const CODEX_LOGINS_SCRIPT = String.raw`
import http.cookiejar, json, sys, urllib.error, urllib.request
given = json.loads(sys.stdin.readline())
result = {}
class Stop(Exception):
    pass
def client():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def call(session, method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request("http://127.0.0.1:2455/api/" + path, method=method, data=data, headers={"content-type": "application/json"})
    try:
        with session.open(request, timeout=20) as reply:
            raw = reply.read()
            return reply.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        if error.code == 429:
            result["wait"] = int(error.headers.get("retry-after") or 60)
            raise Stop()
        return error.code, None
def need(step, reply):
    if reply[0] not in (200, 201):
        result["failed"] = step + " " + str(reply[0])
        raise Stop()
    return reply[1]
def login(who, path, body):
    session = client()
    status = call(session, "POST", "dashboard-auth/" + path, body)[0]
    if status not in (200, 401):
        need(who + " login", (status, None))
    result[who] = "ok" if status == 200 else "refused"
    return session
def make_operator(admin):
    name, password = given["operator"]["username"], given["operator"]["password"]
    user = next((row for row in need("users", call(admin, "GET", "dashboard-users")) if row["username"] == name), None)
    invite = None
    if user is None:
        role = next(row["id"] for row in need("roles", call(admin, "GET", "dashboard-roles")) if row["slug"] == "operator")
        invite = need("new user", call(admin, "POST", "dashboard-users", {"username": name, "roleId": role}))["invite"]
    elif user["status"] == "invited":
        invite = need("invite", call(admin, "POST", "dashboard-users/" + user["id"] + "/invite"))
    if invite is not None:
        need("user password", call(client(), "POST", "dashboard-auth/invite/accept", {"token": invite["token"], "password": password}))
    login("operator", "password/login", given["operator"])
def make_guest(admin):
    settings = need("settings", call(admin, "GET", "settings"))
    if not (settings["guestAccessEnabled"] and settings["guestPasswordConfigured"]):
        need("guest password", call(admin, "POST", "dashboard-auth/guest/password", given["guest"]))
        need("guest access", call(admin, "PUT", "settings", {"guestAccessEnabled": True}))
    login("guest", "guest/login", given["guest"])
try:
    first = client()
    if need("session", call(first, "GET", "dashboard-auth/session"))["localPasswordConfigured"] is False:
        reply = call(first, "POST", "dashboard-auth/password/setup", {"password": given["admin"]["password"]})
        if reply[0] != 409:
            need("first password", reply)
    admin = login("admin", "password/login", given["admin"])
    if result["admin"] == "ok":
        if "operator" in given["missing"]:
            make_operator(admin)
        if "guest" in given["missing"]:
            make_guest(admin)
except Stop:
    pass
except Exception as error:
    result["failed"] = type(error).__name__
print(json.dumps(result))
`;

function makeLogins(): SavedLogins {
  const password = () => randomBytes(32).toString("base64url");
  return { admin: { username: "admin", password: password() }, operator: { username: "cairn-settings", password: password() }, guest: { password: password() } };
}

async function readSavedLogins(path: string, platform: NodeJS.Platform): Promise<SavedLogins | undefined> {
  if (!existsSync(path)) return undefined;
  const entry = await lstat(path);
  // On Windows the folder, made private before this read, decides who can open the file.
  const open = platform !== "win32" && ((entry.mode & 0o077) !== 0 || entry.uid !== process.getuid?.());
  if (!entry.isFile() || open) throw new CodexLoginsProblem(`${path} is not private to this user.`);
  let saved: Partial<SavedLogins> | null;
  try { saved = JSON.parse(await readFile(path, "utf8")) as Partial<SavedLogins> | null; }
  catch (cause) { throw new CodexLoginsProblem(`${path} cannot be read.`, { cause: (cause as NodeJS.ErrnoException).code }); }
  const fields = [saved?.admin?.username, saved?.admin?.password, saved?.operator?.username, saved?.operator?.password, saved?.guest?.password];
  if (!fields.every((field) => typeof field === "string" && field !== "")) throw new CodexLoginsProblem(`${path} cannot be read.`);
  return saved as SavedLogins;
}

type CodexLoginInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  containerId: string;
  stateDirectory: string;
  platform: NodeJS.Platform;
  /** Whether codex-lb already has a password. */
  passwordSet: boolean;
  clock: AdmissionClock;
  signal: AbortSignal;
  print: (line: string) => void;
  writeOperations?: ConfigWriteOperations | undefined;
  makeFolderPrivate: () => Promise<string | undefined>;
  recordFile: (path: string) => Promise<void>;
}>;

/**
 * Makes Cairn's logins in a codex-lb that Cairn created, or finishes them after a stop. A login whose file exists is done
 * and never touched again. A password Cairn did not save is a person's, so that codex-lb stays as it is. Returns the
 * Operator's file once it exists.
 */
export async function ensureCodexLogins(inputs: CodexLoginInputs): Promise<string | undefined> {
  const paths = codexLoginPaths(inputs.stateDirectory);
  const missing = () => (["operator", "guest"] as const).filter((who) => !existsSync(paths[who]));
  if (inputs.passwordSet && !existsSync(paths.saved)) return undefined;
  if (inputs.passwordSet && missing().length === 0) return paths.operator;
  const folderProblem = await inputs.makeFolderPrivate();
  if (folderProblem !== undefined) throw new CodexLoginsProblem(folderProblem);
  const save = async (path: string, login: object) => {
    await inputs.recordFile(path);
    await writeConfigFileAtomically(path, `${JSON.stringify(login)}\n`, { replaceExisting: true }, inputs.writeOperations);
  };
  // Without a password, this is a different codex-lb from the one these files were written for.
  if (!inputs.passwordSet) for (const path of [paths.operator, paths.guest]) await rm(path, { force: true });
  let logins = await readSavedLogins(paths.saved, inputs.platform);
  if (logins === undefined) {
    logins = makeLogins();
    await save(paths.saved, logins);
  }
  const saved = logins;
  const attempt = async () => {
    const reply = await setUpLogins(inputs, saved, missing());
    for (const who of missing()) if (reply[who] === "ok") await save(paths[who], saved[who]);
    return reply;
  };
  let reply = await attempt();
  if (reply.wait !== undefined && reply.wait <= LONGEST_LOGIN_WAIT_SECONDS) {
    await waitForLoginLimit(inputs, reply.wait);
    reply = await attempt();
  }
  if (reply.wait !== undefined) throw new CodexLoginsProblem("codex-lb still limits logins. Try again in a few minutes.");
  if ([reply.admin, reply.operator, reply.guest].includes("refused")) inputs.print("codex-lb refused Cairn's saved password. That user was left unchanged.");
  else if (missing().length > 0) throw new CodexLoginsProblem(`codex-lb logins could not be made (${reply.failed ?? "no answer"}).`);
  return existsSync(paths.operator) ? paths.operator : undefined;
}

/** codex-lb rounds its answer down, so its limit ends within the second after it. */
async function waitForLoginLimit({ clock, print, signal }: CodexLoginInputs, asked: number): Promise<void> {
  print(`codex-lb accepts logins again in ${asked + 1} seconds. Waiting.`);
  await clock.wait((asked + 1) * 1_000, signal);
  signal.throwIfAborted();
}

async function setUpLogins({ adapter, containerId, clock, signal }: CodexLoginInputs, logins: SavedLogins, missing: readonly string[]): Promise<LoginReply> {
  if (adapter.runWithInput === undefined) throw new Error("This Docker adapter cannot pass a login over standard input.");
  let answer = "";
  const result = await withinGatewayReadiness(clock, clock.now() + LOGIN_SETUP_MILLISECONDS, (operationSignal) =>
    adapter.runWithInput!(["exec", "-i", containerId, "python3", "-c", CODEX_LOGINS_SCRIPT], () => Promise.resolve(JSON.stringify({ ...logins, missing })),
      operationSignal, (chunk, stream) => { if (stream === "stdout") answer += chunk; }), true, signal);
  if (result.exitCode !== 0) return { failed: `exit ${result.exitCode}` };
  try { return JSON.parse(answer) as LoginReply; }
  catch (error) { return { failed: error instanceof Error ? error.name : "no answer" }; }
}
