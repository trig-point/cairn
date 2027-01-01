import { setAskNotifications, useAskNotificationSetting, type AskNotificationSetting } from "./askNotifications.ts";

const SETTING_NOTES: Record<AskNotificationSetting, string | undefined> = {
  on: undefined,
  off: undefined,
  blocked: "Blocked. Allow notifications for this site in your browser.",
  unsupported: "This browser can't show them.",
};

export function AskNotificationSettings(): React.JSX.Element {
  const setting = useAskNotificationSetting();
  const note = SETTING_NOTES[setting];
  return (
    <section className="grid gap-3 border border-border-strong p-5 sm:p-7">
      <h2 className="m-0 text-step-1 font-semibold">Desktop notifications</h2>
      <label className="flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] items-center gap-3 text-ink has-[:disabled]:text-ink-2">
        <input
          type="checkbox"
          role="switch"
          checked={setting === "on"}
          disabled={setting === "blocked" || setting === "unsupported"}
          onChange={(event) => { setAskNotifications(event.currentTarget.checked); }}
        />
        <span>Notify me about new asks in this browser</span>
      </label>
      {note === undefined ? null : <p className="m-0 text-step--1 text-ink-2" role="status">{note}</p>}
    </section>
  );
}
