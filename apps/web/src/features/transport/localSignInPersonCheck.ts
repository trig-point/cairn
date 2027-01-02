import { LOCAL_SIGN_IN_COMMAND, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_SIGN_IN_RECOVERY } from "@cairn/contract";

type Choice = "key" | "recovery" | "cancel";
type Question = { id: string; options: unknown };
type Reply = Partial<Question> & { signIn?: unknown; outcome?: unknown; error?: unknown; recovery?: unknown; firstKey?: unknown };
type Answer = { id: string; response: unknown };

function choose(text: string, keyLabel: string | undefined, recoveryLabel: string | undefined, useKey: () => void): Promise<Choice> {
  const dialog = document.createElement("dialog");
  dialog.className = "m-auto max-w-sm space-y-3 rounded-lg bg-surface p-6 text-ink backdrop:bg-backdrop-strong";
  dialog.setAttribute("aria-label", text);
  const message = document.createElement("p");
  message.textContent = text;
  dialog.append(message);
  return new Promise(resolve => {
    const button = (label: string, choice: Choice) => {
      const element = document.createElement("button");
      element.type = "button";
      element.className = "mr-2 rounded border border-border-strong px-3 py-2";
      element.textContent = label;
      element.addEventListener("click", () => {
        if (choice === "key") useKey();
        dialog.close(choice);
      });
      dialog.append(element);
    };
    if (keyLabel !== undefined) button(keyLabel, "key");
    if (recoveryLabel !== undefined) button(recoveryLabel, "recovery");
    button("Cancel", "cancel");
    dialog.addEventListener("close", () => {
      dialog.remove();
      const choice = dialog.returnValue;
      resolve(choice === "key" || choice === "recovery" ? choice : "cancel");
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

function question(reply: Reply | null): Question | undefined {
  return reply?.outcome === "challenge" && typeof reply.id === "string" && typeof reply.options === "object" && reply.options !== null
    ? { id: reply.id, options: reply.options } : undefined;
}

export async function answerSignInQuestion(
  start: Reply | null,
  send: (recovery?: boolean, proof?: Answer) => Promise<Reply | null>,
  cancelling = false,
): Promise<Reply | null> {
  const authenticate = question(start);
  if (authenticate === undefined && start?.recovery !== true) return start;
  let credential: Promise<Credential | null> | undefined;
  const answer = async (prompt: Question, recovery: boolean) => {
    const chosen = await credential;
    return chosen != null && chosen instanceof PublicKeyCredential
      ? send(recovery ? true : undefined, { id: prompt.id, response: chosen.toJSON() })
      : { error: recovery || cancelling ? "Key check cancelled" : `Run ${LOCAL_SIGN_IN_COMMAND} ${PERSON_CHECK_RECOVERY_FLAG} if you lost your key.` };
  };
  const openKey = (prompt: Question, recovery: boolean) => {
    credential = (async () => recovery
      ? navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(prompt.options as PublicKeyCredentialCreationOptionsJSON) })
      : navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(prompt.options as PublicKeyCredentialRequestOptionsJSON) }))()
      .catch((error: unknown) => { console.warn("Could not use the sign-in key", error); return null; });
  };
  const prompt = cancelling ? "Verify with your original key to cancel recovery." : "Verify with your device to sign in.";
  const recoveryText = start?.firstKey === true ? "Set up a device key for this computer." : PERSON_CHECK_SIGN_IN_RECOVERY;
  const choice = await choose(authenticate === undefined ? recoveryText : prompt,
    authenticate === undefined ? undefined : "Verify", start?.recovery === true ? start.firstKey === true ? "Set up device key" : "Replace key" : undefined, () => { if (authenticate !== undefined) openKey(authenticate, false); });
  if (choice === "key" && authenticate !== undefined) return answer(authenticate, false);
  if (choice !== "recovery") return { error: "Key check cancelled" };
  const reply = await send(true);
  const replacement = question(reply);
  if (replacement === undefined) return reply;
  if (await choose(recoveryText, start?.firstKey === true ? "Register device key" : "Register replacement", undefined, () => openKey(replacement, true)) !== "key") {
    return { error: "Key check cancelled" };
  }
  return answer(replacement, true);
}
