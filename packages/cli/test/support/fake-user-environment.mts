import type { UserEnvironmentChange } from "@cairn/host-service";

/** Behaves like `HKCU\Environment` for one user: a set replaces, a delete removes. `fails` names an action that throws instead. */
export function fakeUserEnvironment(initial: Readonly<Record<string, string>> = {}, fails?: UserEnvironmentChange["action"]) {
  const values = new Map(Object.entries(initial));
  const calls: string[] = [];
  const change = (name: string, request: UserEnvironmentChange) => {
    calls.push(request.action === "set" ? `set ${request.value}` : request.action);
    if (request.action === fails) return Promise.reject(new Error(`${request.action === "read" ? "read" : "verify"}: registry refused`));
    if (request.action === "set") values.set(name, request.value);
    if (request.action === "delete") values.delete(name);
    return Promise.resolve({ value: values.get(name) });
  };
  return { values, calls, change };
}
