import { PERSON_CHECK_PROOF_HEADER } from "@cairn/contract";
import { confirmPerson } from "./ConfirmPerson.tsx";

export { confirmPerson };

export async function confirmPersonHeaders(text: string, action: string, fields: object): Promise<Record<string, string>> {
  const check = await confirmPerson(text, action, fields);
  if (check.kind === "cancelled") throw new Error(check.notice);
  return check.proof === undefined ? {} : { [PERSON_CHECK_PROOF_HEADER]: check.proof };
}
