import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import type { AdmissionClock } from "./admission-probe.ts";
import { withinGatewayReadiness } from "./model-gateway-dashboard.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

/** Where codex-lb listens inside its container; the host's port can differ. */
export const CODEX_LB_CONTAINER_PORT = 2455;
export const CODEX_LB_VOLUME = MODEL_GATEWAY_VOLUME_NAMES.codex;
const LOGIN_SETUP_MILLISECONDS = 60_000;
/** codex-lb counts refused logins over one minute, so a longer answer is not its limit. */
const LONGEST_LOGIN_WAIT_SECONDS = 120;

type UserLogin = Readonly<{ username: string; password: string }>;
type SavedLogins = Readonly<{ admin: UserLogin; operator: UserLogin; guest: Readonly<{ password: string }> }>;
type LoginState = "ok" | "refused";
/** `check` only tries an Operator login that is already made; `admin` sets up codex-lb and makes the `missing` logins. */
type LoginRequest = Partial<SavedLogins> & Readonly<{ check?: UserLogin | undefined; missing: readonly ("operator" | "guest")[] }>;
type LoginReply = Readonly<{ admin?: LoginState; operator?: LoginState; guest?: LoginState; wait?: number; failed?: string; cause?: unknown }>;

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
    request = urllib.request.Request("http://127.0.0.1:${CODEX_LB_CONTAINER_PORT}/api/" + path, method=method, data=data, headers={"content-type": "application/json"})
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
def set_up():
    first = client()
    if need("session", call(first, "GET", "dashboard-auth/session"))["localPasswordConfigured"] is False:
        reply = call(first, "POST", "dashboard-auth/password/setup", {"password": given["admin"]["password"]})
        if reply[0] != 409:
            need("first password", reply)
    admin = login("admin", "password/login", given["admin"])
    for who, make, path in (("operator", make_operator, "password/login"), ("guest", make_guest, "guest/login")):
        if who in given["missing"]:
            if result["admin"] == "ok":
                make(admin)
            else:
                login(who, path, given[who])
try:
    if "check" in given:
        login("operator", "password/login", given["check"])
    if "admin" in given:
        set_up()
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

async function readPrivateJson(path: string): Promise<unknown> {
  const entry = await lstat(path);
  const user = process.getuid?.();
  // Windows has no user ID or mode to compare: there the folder, made private before this file was written, decides who can open it.
  const open = user !== undefined && ((entry.mode & 0o077) !== 0 || entry.uid !== user);
  if (!entry.isFile() || open) throw new CodexLoginsProblem(`${path} is not private to this user.`);
  try { return JSON.parse(await readFile(path, "utf8")) as unknown; }
  catch (cause) { throw new CodexLoginsProblem(`${path} cannot be read.`, { cause: (cause as NodeJS.ErrnoException).code }); }
}

function requireText(path: string, fields: readonly unknown[]): void {
  if (!fields.every((field) => typeof field === "string" && field !== "")) throw new CodexLoginsProblem(`${path} cannot be read.`);
}

async function readSavedLogins(path: string): Promise<SavedLogins | undefined> {
  if (!existsSync(path)) return undefined;
  const saved = await readPrivateJson(path) as Partial<SavedLogins> | null;
  requireText(path, [saved?.admin?.username, saved?.admin?.password, saved?.operator?.username, saved?.operator?.password, saved?.guest?.password]);
  return saved as SavedLogins;
}

async function readOperatorLogin(path: string): Promise<UserLogin | undefined> {
  if (!existsSync(path)) return undefined;
  const login = await readPrivateJson(path) as Partial<UserLogin> | null;
  requireText(path, [login?.username, login?.password]);
  return login as UserLogin;
}

/** A login file for a person to use, and the entry in it when it holds more than one. `works` is true only when codex-lb just accepted it. */
export type CodexSignIn = Readonly<{ file: string; entry?: "admin"; works: boolean }>;

/** For a codex-lb that Cairn does not sign in to: a file it may still accept. */
export function untriedCodexSignIn(stateDirectory: string): CodexSignIn | undefined {
  const { operator, saved } = codexLoginPaths(stateDirectory);
  if (existsSync(operator)) return { file: operator, works: false };
  return existsSync(saved) ? { file: saved, entry: "admin", works: false } : undefined;
}

export function codexSignInStep(signIn: CodexSignIn | undefined): string {
  if (signIn === undefined) return "Sign in with your dashboard password.";
  const place = `${signIn.entry === undefined ? "" : `under "${signIn.entry}" `}in ${signIn.file}`;
  return signIn.works ? `Sign in with the user name and password ${place}.` : `Sign in with your dashboard password, or try the one ${place}.`;
}

type CodexLoginInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  containerId: string;
  stateDirectory: string;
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
 * Makes Cairn's logins in a codex-lb that Cairn created, or finishes them after a stop. A login whose file exists is never
 * made again. A password Cairn did not save is a person's, so that codex-lb stays as it is. Returns the login for
 * the person: one codex-lb just accepted, one it could not be asked about, or none.
 */
export async function ensureCodexLogins(inputs: CodexLoginInputs): Promise<CodexSignIn | undefined> {
  const paths = codexLoginPaths(inputs.stateDirectory);
  const missing = () => (["operator", "guest"] as const).filter((who) => !existsSync(paths[who]));
  if (inputs.passwordSet && (missing().length === 0 || !existsSync(paths.saved))) return tryFinishedLogins(inputs, paths);
  const folderProblem = await inputs.makeFolderPrivate();
  if (folderProblem !== undefined) throw new CodexLoginsProblem(folderProblem);
  const save = async (path: string, login: object) => {
    await inputs.recordFile(path);
    await writeConfigFileAtomically(path, `${JSON.stringify(login)}\n`, { replaceExisting: true }, inputs.writeOperations);
  };
  const found = await readSavedLogins(paths.saved);
  // Without a password, this is a different codex-lb from the one these files were written for.
  if (!inputs.passwordSet) for (const path of [paths.operator, paths.guest]) await rm(path, { force: true });
  const saved = found ?? makeLogins();
  if (found === undefined) await save(paths.saved, saved);
  const attempt = async () => {
    const reply = await askCodexLb(inputs, { ...saved, check: await readOperatorLogin(paths.operator), missing: missing() });
    for (const who of missing()) if (reply[who] === "ok") await save(paths[who], saved[who]);
    return reply;
  };
  let reply = await attempt();
  if (reply.wait !== undefined && reply.wait <= LONGEST_LOGIN_WAIT_SECONDS) {
    await waitForLoginLimit(inputs, reply.wait);
    reply = await attempt();
  }
  reportMissing(inputs, paths, reply, missing());
  if (reply.operator === "ok") return { file: paths.operator, works: true };
  return reply.admin === "ok" ? { file: paths.saved, entry: "admin", works: true } : undefined;
}

type CodexLoginPaths = ReturnType<typeof codexLoginPaths>;

const refusedFile = (path: string): string => `codex-lb refused the password in ${path}.`;

/** Logins made earlier: a person may have changed a password since, so only an answer from codex-lb says which file still works. */
async function tryFinishedLogins(inputs: CodexLoginInputs, paths: CodexLoginPaths): Promise<CodexSignIn | undefined> {
  const check = await readOperatorLogin(paths.operator);
  if (check === undefined) return undefined;
  const { operator } = await askCodexLb(inputs, { check, missing: [] });
  if (operator !== "refused") return { file: paths.operator, works: operator === "ok" };
  inputs.print(refusedFile(paths.operator));
  const saved = await readSavedLogins(paths.saved);
  if (saved === undefined) return undefined;
  const { admin } = await askCodexLb(inputs, { admin: saved.admin, missing: [] });
  return admin === "refused" ? undefined : { file: paths.saved, entry: "admin", works: admin === "ok" };
}

const missingLogins = (logins: readonly ("operator" | "guest")[]): string =>
  `Missing: ${logins.map((who) => who === "operator" ? "Operator" : who).join(" and ")} login${logins.length === 1 ? "" : "s"}`;

/** A refusal is a person's change, so it is named and the install goes on. Any other missing login stops this step. */
function reportMissing(inputs: CodexLoginInputs, paths: CodexLoginPaths, reply: LoginReply, missing: readonly ("operator" | "guest")[]): void {
  if (reply.operator === "refused" && !missing.includes("operator")) inputs.print(refusedFile(paths.operator));
  const refused = missing.filter((who) => reply.admin === "refused" || reply[who] === "refused");
  for (const who of reply.admin === "refused" && refused.length > 0 ? ["admin"] as const : refused) {
    const without = who === "admin" ? refused : [who];
    inputs.print(`codex-lb refused Cairn's saved ${who === "operator" ? "Operator" : who} password. ${missingLogins(without)}.`);
  }
  const failed = missing.filter((who) => !refused.includes(who));
  if (failed.length === 0) return;
  const reason = reply.wait === undefined ? reply.failed ?? "no answer" : "codex-lb still limits logins, try again in a few minutes";
  const next = reply.admin === "ok" ? codexSignInStep({ file: paths.saved, entry: "admin", works: true }) : `Cairn's passwords are in ${paths.saved}.`;
  throw new CodexLoginsProblem(`${missingLogins(failed)} (${reason}). ${next}`, { cause: reply.cause });
}

/** codex-lb rounds its answer down, so its limit ends within the second after it. */
async function waitForLoginLimit({ clock, print, signal }: CodexLoginInputs, asked: number): Promise<void> {
  print(`codex-lb accepts logins again in ${asked + 1} seconds. Waiting.`);
  await clock.wait((asked + 1) * 1_000, signal);
  signal.throwIfAborted();
}

async function askCodexLb({ adapter, containerId, clock, signal }: CodexLoginInputs, request: LoginRequest): Promise<LoginReply> {
  if (adapter.runWithInput === undefined) throw new Error("This Docker adapter cannot pass a login over standard input.");
  let answer = "";
  try {
    const result = await withinGatewayReadiness(clock, clock.now() + LOGIN_SETUP_MILLISECONDS, (operationSignal) =>
      adapter.runWithInput!(["exec", "-i", containerId, "python3", "-c", CODEX_LOGINS_SCRIPT], () => Promise.resolve(JSON.stringify(request)),
        operationSignal, (chunk, stream) => { if (stream === "stdout") answer += chunk; }), true, signal);
    if (result.exitCode !== 0) return { failed: `exit ${result.exitCode}` };
    return JSON.parse(answer) as LoginReply;
  } catch (error) {
    signal.throwIfAborted();
    return { failed: "no answer", cause: error };
  }
}
