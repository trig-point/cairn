import { createRequire } from "node:module";
import { join } from "node:path";
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { Linter, RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/no-swallowed-error.mjs") as { default: Rule.RuleModule }).default;
RuleTester.describe = describe;
RuleTester.it = it;
const key = "packages/example/src/example.ts";
const filename = join(process.cwd(), key);
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser, sourceType: "module" } });
const allowed = (count: number) => [{ allowances: { [key]: { count, reason: "load: catch without a binding." } } }];
const caught = (body: string) => `function read() { try { return load(); } catch (error) { ${body} } }`;

const validRows = [
  ["a rethrow keeps the error", "try { load(); } catch (error) { throw error; }"],
  ["a thrown error with the caught one as its cause keeps it", caught("throw new SessionListRefusal(\"unreadable\", { cause: error });")],
  ["a return carrying the error keeps it", caught("return { ok: false, error: describe(error) };")],
  ["a return of a value built in a callback keeps the error", caught("return attempts.map(() => describe(error));")],
  ["a diagnostic sink records the error", "try { load(); } catch (error) { options.onDiagnostic(\"load failed\", error); }"],
  ["a sink inside a nested callback records the error", "try { load(); } catch (error) { setTimeout(() => { reportFailure(error); }); }"],
  ["a local built from the error reaches a sink", "try { load(); } catch (error) { const detail = String(error); process.stderr.write(detail); }"],
  ["an outer variable keeps the error", "let last; try { load(); } catch (error) { last = error; }"],
  ["a prefix sink followed by a capital records the error", "try { load(); } catch (error) { this.logStoreFailure(error); failWith(error); }"],
  ["an on-callback records the error", "try { load(); } catch (error) { this.onProtocolError(error); }"],
  ["a reject-prefixed callback records the error", "try { load(); } catch (error) { rejectResult(error); }"],
  ["journal records the error", "try { load(); } catch (error) { journal(folder, { error: String(error) }); }"],
  ["writeLine records the error", "try { load(); } catch (error) { writeLine(process.stderr, describe(error)); }"],
  ["a .catch handler that records the rejection", "load().catch((error) => reportFailure(error));"],
  ["a .catch handler that runs cleanup is not silent", "load().catch(() => { cleanup(); });"],
  ["a thrown error built from a description of the caught one keeps it", caught("throw new SessionListRefusal(describe(error));")],
  ["a .then rejection handler that records the error", "load().then(onOk, (error) => reportFailure(error));"],
] as const;

const invalidRows = [
  ["a catch with no binding and an empty body", "try { load(); } catch { /* ignored */ }", "unbound"],
  ["a catch with no binding that throws a new error", "try { load(); } catch { throw new Error(\"load failed\"); }", "unbound"],
  ["a .catch handler returning undefined", "load().catch(() => undefined);", "silentHandler"],
  ["a .catch handler with an empty body", "load().catch(() => {});", "silentHandler"],
  ["a .catch handler returning null", "load().catch(() => null);", "silentHandler"],
  ["a .catch handler returning false", "load().catch(() => false);", "silentHandler"],
  ["a .catch handler returning an empty string", "load().catch(() => \"\");", "silentHandler"],
  ["a .catch handler with a bare return", "load().catch(() => { return; });", "silentHandler"],
  ["a .catch handler that ignores its parameter", "load().catch((error) => null);", "silentHandler"],
  ["a .then rejection handler with an empty body", "load().then(onOk, () => {});", "silentHandler"],
  ["a .catch handler returning a literal behind a type assertion", "load().catch(() => \"x\" as const);", "silentHandler"],
  ["a fallback that drops the error", caught("return null;"), "unrecorded"],
  ["an error used only in a condition", caught("if (error.code === \"ENOENT\") return null; return fallback;"), "unrecorded"],
  ["a local built from the error that is only tested", caught("const code = error.code; if (code === \"ENOENT\") return null; return fallback;"), "unrecorded"],
  ["an error compared inside a returned value", caught("return error.code === \"ENOENT\" ? null : fallback;"), "unrecorded"],
  ["an error passed to a check inside a returned value", caught("return isMissing(error) ? null : fallback;"), "unrecorded"],
  ["a local built from the error that is only compared in a return", caught("const code = error.code; return code === \"ENOENT\" ? null : fallback;"), "unrecorded"],
  ["an error negated in a return", caught("return !error;"), "unrecorded"],
  ["an error passed to typeof in a return", caught("return typeof error;"), "unrecorded"],
  ["an error on the left of && in a return", caught("return error && fallback;"), "unrecorded"],
  ["an error on the right of in, in a return", caught("return \"code\" in error;"), "unrecorded"],
  ["an error on the left of instanceof, in a return", caught("return error instanceof TypeError;"), "unrecorded"],
  ["an error in a switch case test", caught("switch (kind) { case error: return null; } return fallback;"), "unrecorded"],
  ["a refusal built without the error", caught("return { kind: \"refused\", reason: \"internal\" };"), "unrecorded"],
  ["a thrown refusal built without the error", caught("if (isMissing(error)) return false; throw new SessionListRefusal(\"unreadable\");"), "unrecorded"],
  ["a return inside a nested function", caught("attempts.forEach(() => { return error; }); return fallback;"), "unrecorded"],
  ["an error passed only to a call that is not a sink", "try { load(); } catch (error) { classify(error); }", "unrecorded"],
  ["a prefix match without a capital after it is not a sink", "try { load(); } catch (error) { logger.logout(error); this.failed(error); this.once(error); }", "unrecorded"],
  ["a bare on call is not a sink", "try { load(); } catch (error) { emitter.on(error); }", "unrecorded"],
] as const;

tester.run("cairn/no-swallowed-error", rule, {
  valid: [
    ...validRows.map(([name, code]) => ({ name, code, filename })),
    { name: "an allowance that matches the count", code: "try { load(); } catch {}", filename, options: allowed(1) },
  ],
  invalid: [
    ...invalidRows.map(([name, code, messageId]) => ({ name, code, filename, errors: [{ messageId }] })),
    {
      name: "a count above the allowance fails and reports every site",
      code: "try { load(); } catch {}\ntry { load(); } catch {}",
      filename,
      options: allowed(1),
      errors: [{ messageId: "allowanceMismatch" }, { messageId: "unbound" }, { messageId: "unbound" }],
    },
    {
      name: "a count below the allowance fails until the entry is lowered",
      code: "try { load(); } catch {}",
      filename,
      options: allowed(2),
      errors: [{ messageId: "allowanceMismatch" }],
    },
  ],
});

const lintWithDirectives = (code: string, count?: number) => new Linter({ configType: "flat", cwd: process.cwd() }).verify(code, [{
  files: ["**/*.ts"],
  languageOptions: { parser: typescriptEslint.parser },
  linterOptions: { reportUnusedDisableDirectives: "error" },
  plugins: { cairn: { rules: { "no-swallowed-error": rule } } },
  rules: { "cairn/no-swallowed-error": ["error", ...(count === undefined ? [] : allowed(count))] },
}], filename).map(message => message.message);

const directive = "// eslint-disable-next-line cairn/no-swallowed-error -- reviewed\n";

void test("a site under a disable directive is suppressed and not counted against the allowance", () => {
  assert.deepEqual(lintWithDirectives(`${directive}try { load(); } catch {}`), []);
  assert.deepEqual(lintWithDirectives(`try { load(); } catch {}\n${directive}try { load(); } catch {}`, 1), []);
});

void test("a disable directive on a different rule does not hide the site", () => {
  assert.equal(lintWithDirectives("// eslint-disable-next-line no-empty -- reviewed\ntry { load(); } catch {}").filter(message => message.startsWith("This catch has no binding")).length, 1);
});
