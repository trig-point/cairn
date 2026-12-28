const UNSAFE_LANE_SKILL_CHARACTERS = new Set(["'", '"', "&", "|", "<", ">", "^", "%"]);

/**
 * True when `skill` is a non-empty string safe for Claude settings JSON, Codex TOML args, Windows
 * PowerShell single-quoted strings, and Windows cmd.exe `.cmd` shims.
 */
export function isSafeLaneSkillName(skill: unknown): skill is string {
  return typeof skill === "string" && skill.length > 0 && !Array.from(skill).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f
      || (code >= 0x2018 && code <= 0x201b)
      || UNSAFE_LANE_SKILL_CHARACTERS.has(character);
  });
}
