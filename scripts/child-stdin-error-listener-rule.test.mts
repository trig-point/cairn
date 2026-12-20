import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/child-stdin-error-listener.mjs") as { default: Rule.RuleModule }).default;
RuleTester.describe = describe;
RuleTester.it = (name: string, run: () => void) => { void it(name, run); };
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser, sourceType: "module" } });

const accepted = `export function run(child: Child, input: string): void {
  const { stdin: pipe } = child;
  pipe.on("error", () => undefined);
  child.stdin?.end(input);
  child.stdio[0]?.write(input);
  process.stdin.end();
}
export class Session {
  #child: Child;
  constructor(child: Child) { this.#child = child; child.stdin.on("error", () => undefined); }
  send(line: string): void { this.#child.stdin.write(line); }
  stop(): void { const child = this.#child; child.stdin.end(); }
}`;
const rejected = `export async function run(first: Child, second: Child, late: Child, source: Readable, holder: Holder, input: string, ready: boolean, step: () => Promise<void>): Promise<void> {
  first.stdin.on("error", () => undefined);
  second.stdin.end(input);
  ready && second.stdin.on("error", () => undefined);
  const [pipe] = second.stdio;
  pipe.write(input);
  source.pipe(second.stdin);
  holder.child.stdin.end(input);
  let current = first;
  current = second;
  current.stdin.end(input);
  late.stdin.end(input);
  await step();
  late.stdin.on("error", () => undefined);
}`;

tester.run("cairn/child-stdin-error-listener", rule, {
  valid: [{ name: "every stdin write has a listener on the same child or field", code: accepted }],
  invalid: [{ name: "writes on another child, a sibling branch, a reassigned or untraceable owner, or before the listener", code: rejected,
    errors: [{ messageId: "missing", line: 3 }, { messageId: "missing", line: 6 }, { messageId: "missing", line: 7 }, { messageId: "unanalyzable", line: 8 },
      { messageId: "unanalyzable", line: 11 }, { messageId: "missing", line: 12 }] }],
});
