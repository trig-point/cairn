import assert from "node:assert/strict";
import { test } from "node:test";
import { commandShell, readTerminalRun, terminalRunLine } from "../src/actions/terminal-run.ts";

const NONCE = "abc123def456";
const curly = String.fromCodePoint(0x2019);

void test("the typed line quotes the folder and the command for each shell", () => {
  const folder = `/w/it's ${curly}d`;
  const command = `echo 'a' "b" $c \`d %e%; ${curly}f`;
  assert.equal(terminalRunLine("powershell", folder, command, NONCE),
    `$global:LASTEXITCODE=0; $cairnOk=$null; "\`n${NONCE}"+":start:"; try { Microsoft.PowerShell.Management\\Set-Location -LiteralPath `
    + `'/w/it''s ${curly}${curly}d' -ErrorAction Stop; . ([scriptblock]::Create('echo ''a'' "b" $c \`d %e%; ${curly}${curly}f' + "\`n\`n" + '$cairnOk=$?')); `
    + `$cairnCode=if($LASTEXITCODE){$LASTEXITCODE}elseif($cairnOk){0}else{1} } catch { "$_"; $cairnCode=1 }; "\`n${NONCE}"+":done:"+$cairnCode+":"`);
  assert.equal(terminalRunLine("zsh", folder, command, NONCE),
    `builtin printf '\\n%s:start:\\n' '${NONCE}'; ( builtin setopt noerrexit noerrreturn; `
    + `( builtin cd -- '/w/it'\\''s ${curly}d' || builtin exit 1; eval -- 'echo '\\''a'\\'' "b" $c \`d %e%; ${curly}f' ); `
    + `builtin printf '\\n%s:done:%s:\\n' '${NONCE}' "$?" )`);
});

void test("a command's terminal starts zsh or Windows PowerShell, and nothing where zsh is missing", () => {
  assert.deepEqual(commandShell("darwin", () => true), ["/bin/zsh", "-l"]);
  assert.deepEqual(commandShell("linux", () => true), ["/bin/zsh"]);
  for (const platform of ["darwin", "linux"] as const) assert.equal(commandShell(platform, () => false), undefined, platform);
  assert.match(commandShell("win32", () => false)?.join(" ") ?? "", /^(?:[A-Z]:\\.*\\WindowsPowerShell\\v1\.0\\)?powershell\.exe$/iu);
});

void test("a marker counts only as a whole line", () => {
  const echoed = `PS> "\`n${NONCE}"+":start:"; x; "\`n${NONCE}"+":done:"+$c+":"`;
  for (const text of [echoed, `${NONCE}:done:0: trailing`, `x ${NONCE}:done:0:`, "other:done:0:", `${NONCE}:done:4294967296:`]) {
    assert.deepEqual(readTerminalRun(text, NONCE), { ended: false }, text);
  }
  assert.deepEqual(readTerminalRun(`${NONCE}:done:-2147483648:   \r\n`, NONCE), { ended: true, exitCode: -2147483648, output: "" });
});

void test("a run that has not ended says whether this read shows its start marker", () => {
  assert.deepEqual(readTerminalRun(`PS> typed\n\n${NONCE}:start:  \r\nworking`, NONCE), { ended: false, startSeen: true });
  for (const text of ["", "working", "other:start:", `PS> "\`n${NONCE}"+":start:"`, `x ${NONCE}:start:`]) {
    assert.deepEqual(readTerminalRun(text, NONCE), { ended: false }, text);
  }
});

void test("output is cut between the markers, at most the last 4 KB, on a character", () => {
  const screen = ["PS> typed", "", `${NONCE}:start:`, "one", "two", "", `${NONCE}:done:3:`, "PS> "].join("\n");
  assert.deepEqual(readTerminalRun(screen, NONCE), { ended: true, exitCode: 3, output: "one\ntwo" });
  // A start marker that scrolled out of the read leaves every row above the done marker.
  assert.deepEqual(readTerminalRun(`late\n\n${NONCE}:done:0:`, NONCE), { ended: true, exitCode: 0, output: "late" });
  const long = `${NONCE}:start:\n${"é".repeat(3000)}x\n\n${NONCE}:done:0:`;
  assert.deepEqual(readTerminalRun(long, NONCE), { ended: true, exitCode: 0, output: `${"é".repeat(2047)}x` });
});
