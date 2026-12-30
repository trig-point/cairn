const VOICE_HINT = /^─{2,} Voice input \((?:⌥ \+ v|Alt\+V) to start\)(?: · ctrl\+o to expand)? ─{10,}$/u;
const FOOTER = /^[^·]+(?: · [^·]+){3,}$/u;
const ACTIVITY = /^[◈◇◆] .+ \((?:[^()]+ · )?esc to interrupt\)$/u;

export function readMusePrompt(rows: readonly string[]): "empty" | "working" | "unknown" {
  if (!FOOTER.test(rows.at(-1) ?? "") || !/^─{10,}$/u.test(rows.at(-2) ?? "")
    || rows.at(-3) !== "❯" || !VOICE_HINT.test(rows.at(-4) ?? "")) return "unknown";
  const activity = rows.slice(0, -4).reverse().find(row => row !== "" && !row.startsWith("⚠ Usage low"));
  return activity !== undefined && ACTIVITY.test(activity) ? "working" : "empty";
}
