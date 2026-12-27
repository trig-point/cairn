import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_FAULT_PATH, readRoleFaultTarget, roleFaultTarget } from "../src/fleet/role-fault.ts";

const report = { state: "stopped", role: "host", machine: "new host&1", number: 4, at: "2027-01-15T18:30:00.000Z" } as const;

void test("a report reads back as it was sent for either role, and a damaged one is refused", () => {
  assert.deepEqual(readRoleFaultTarget(roleFaultTarget(report)), report);
  assert.deepEqual(readRoleFaultTarget(roleFaultTarget({ ...report, role: "gateways", state: "ended" })), { ...report, role: "gateways", state: "ended" });
  const query = roleFaultTarget(report);
  for (const [name, target] of [
    ["no fields", ROLE_FAULT_PATH],
    ["another path", query.replace(ROLE_FAULT_PATH, "/connector")],
    ["an unknown role", query.replace("role=host", "role=director")],
    ["number zero", query.replace("number=4", "number=0")],
    ["a time that is no time", query.replace("at=2027", "at=soon")],
    ["a sender it names itself", `${query}&sender=someone`],
    ["a field given twice", `${query}&number=9`],
  ] as const) assert.equal(readRoleFaultTarget(target), undefined, name);
});
