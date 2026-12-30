import { CAIRN_GUIDE_TERMS, CAIRN_PROGRAMS, cairnCommandWords, GLOSSARY_TERM_MAX_CHARS } from "@cairn/contract";

// Letters, then at most four digits (sha256, TS2322), joined by - or _; a flag may lead with one or two hyphens.
const TERM_WORD = String.raw`-{0,2}\p{L}+\d{0,4}(?:[-_]\p{L}+\d{0,4})*`;
const TERM = new RegExp(String.raw`^${TERM_WORD}(?:\s+${TERM_WORD})?$`, "u");

// A short commit hash made of hex letters then a few digits has the shape of a word.
const COMMIT_HASH = /^[\da-f]{7,40}$/iu;
const ACRONYM = /^\p{Lu}[\p{Lu}\d_-]+$/u;
const FLAGS = /^--?\p{L}[\p{L}\d-]*$/u;
const TOOLS = new Set(["bash", "bun", "cargo", "cairn", "curl", "deno", "docker", "git", "github", "kubectl", "node", "npm", "npx", "pnpm", "python", "redis", "rust", "vite", "yarn", "zsh"]);
const GO_COMMANDS = new Set(["bug", "build", "clean", "doc", "env", "fix", "fmt", "generate", "get", "help", "install", "list", "mod", "run", "telemetry", "test", "tool", "version", "vet", "work"]);
const TERMS = new Set(["api", "async", "backend", "cache", "callback", "cli", "container", "daemon", "deadlock", "endpoint", "eslint", "frontend", "http2", "idempotent", "ipv6", "javascript", "json", "kubernetes", "linux", "lint", "macos", "memory leak", "middleware", "nodejs", "oauth", "popover", "postgres", "protobuf", "race condition", "regex", "sha256", "sql", "sqlite", "ssh", "typescript", "useeffect", "utf8", "webhook", "websocket", "windowshide", "worktree"]);

/**
 * What is looked up for a one-line Cairn command: its command words, cut to the length the lookup takes.
 * Flags and values are left out, since a pasted line can hold a credential.
 */
export function cairnCommandTerm(text: string): string | undefined {
  if (/[\r\n]/u.test(text) || !CAIRN_PROGRAMS.some((program) => text.startsWith(`${program} `))) return undefined;
  const term = cairnCommandWords(text)?.join(" ");
  if (term === undefined || term.length <= GLOSSARY_TERM_MAX_CHARS) return term;
  return term.slice(0, term.lastIndexOf(" ", GLOSSARY_TERM_MAX_CHARS));
}

/** Whether text near a term could hold a Cairn command line, whose values may be a credential. */
export function mentionsCairn(text: string): boolean {
  const lower = text.toLowerCase();
  return CAIRN_PROGRAMS.some((program) => lower.includes(program));
}

/** True when a code span has a recognizable software term, acronym, flag, or tool command. */
export function isGlossaryTerm(text: string): boolean {
  if (!TERM.test(text) || COMMIT_HASH.test(text)) return false;
  if (CAIRN_GUIDE_TERMS.has(text) || ACRONYM.test(text) || FLAGS.test(text)) return true;
  const lower = text.toLowerCase().replace(/\s+/gu, " ");
  const space = lower.indexOf(" ");
  const first = space < 0 ? lower : lower.slice(0, space);
  const second = space < 0 ? "" : lower.slice(space + 1);
  return text === "Go" || text === "React" || TERMS.has(lower)
    || (first === "go" && GO_COMMANDS.has(second))
    || TOOLS.has(first);
}

/**
 * The span's text when it is exactly one http or https address with no user name or password.
 * The parsed address must match the text, so an address the parser would rewrite, such as a non-ASCII host, is refused.
 */
export function codeSpanAddress(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const address = new URL(text);
  const web = address.protocol === "http:" || address.protocol === "https:";
  const asWritten = address.href === text || address.href === `${text}/`;
  return web && asWritten && address.username === "" && address.password === "" ? text : undefined;
}
