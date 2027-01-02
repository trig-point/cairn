# Empty-prompt captures (CAI-2040)

Real `herdr agent read <pane> --source visible --lines 40` captures, taken read-only on 2026-09-30 and 2026-10-01 (UTC) by the CAI-2040 approach probes and lane. The `-ansi` files were read with `--format ansi`, as the feed reads. Command lines, paths and another project's transcript were redacted before saving. The prompt box and footer rows are unchanged.

| File | Source | Expected |
| --- | --- | --- |
| `claude-2.1.330-mac-exit-draft-plain.txt` | Claude Code 2.1.330 on Mac, plain Herdr read cropped to the box and footer | no match for empty prompt, exact `/exit` draft |
| `claude-2.1.355-mac-exit-menu-ansi.txt` | Claude Code 2.1.355 on Mac with an empty config folder, `/exit` typed and not entered, ANSI Herdr read cropped to the box and the command menu under it | no match for empty prompt, exact `/exit` draft |
| `claude-2.1.357-windows-exit-menu-plain.txt` | Rows transcribed from a Claude Code 2.1.357 Windows screen with the command menu under the box, entries after the second replaced by built-in commands and one MCP row with a neutral name, its shape (a tag one space after the name) from a real Windows screen | no match for empty prompt, exact `/exit` draft |
| `claude-2.1.358-windows-resume-picker-ansi.txt` | Claude Code 2.1.358 on Windows in a throwaway Herdr session, the `/resume` list with no saved session; ANSI Herdr read, the rows above the command are blanked | no match |
| `claude-2.1.358-windows-named-idle-ansi.txt` | Claude Code 2.1.358 on Windows started with `--name "sample session name"`, idle, the name in the upper rule; ANSI Herdr read, the rows above the box are blanked | no match for the feed's empty prompt, because a warning stands under the mode footer; the reader used before typing accepts it |
| `claude-2.1.358-windows-named-draft-ansi.txt` | the same pane with half a line typed | no match |
| `claude-mac-idle.txt` | Claude Code 2.1.286, Mac, idle; the user name in the status row reads `operator` | empty prompt |
| `claude-mac-idle-pr-footer.txt` | Claude Code 2.1.286, Mac, idle with a PR in the footer; transcript rows above the box are blanked and the branch names are neutral | empty prompt |
| `claude-windows-idle.txt` | Claude Code, Windows, manual mode footer | empty prompt |
| `claude-mac-fresh-suggestion-ansi.txt` | Claude Code 2.1.286, Mac, a fresh session before its first turn, with the dim `Try "..."` suggestion in the box; read with `--format ansi`; the cwd and its label read `project` | empty prompt |
| `claude-mac-typed-suggestion-ansi.txt` | the fresh-session capture with the suggestion's dim attribute removed, standing for the same words typed | no match: typed text is not painted dim |
| `codex-mac-idle-ansi.txt` | codex-cli 0.159.2, Mac, before the first prompt | empty prompt |
| `codex-mac-postturn-idle-ansi.txt` | codex-cli 0.159.2, Mac, idle after real turns and a cancelled request | empty prompt |
| `codex-windows-idle-ansi.txt` | codex-cli 0.159.0, Windows, after the update screen | empty prompt |
| `codex-mac-idle-plain.txt` | the Mac pre-prompt screen read as plain text | no match: plain text cannot prove the placeholder is dim |
| `codex-mac-approval-ansi.txt` | codex-cli 0.159.2, Mac, blocked on a real approval | no match |
| `codex-windows-update-prompt-ansi.txt` | codex-cli 0.159.0, Windows, the update menu | no match |

Source captures and their redaction notes: `reports/2026-09-30-cai-2040-approach-probes/` in the orchestration control plane.

## Prose-question turn captures (CAI-2221)

The four original `0159` files are paired ANSI and plain reads from the real `acc-codex-mac-3` acceptance pane on 2026-10-01 (UTC), running `codex-cli 0.159.2`. The question screen has the assistant's prose question, a `Worked for <duration> • <time>` footer below it, and an empty composer. The post-answer screen has the user's answer and a new assistant turn without a question. The source screens and version receipt are in `reports/2026-09-27-gap-review/cai-2221/` in the orchestration control plane.

| File | Expected empty prompt | Expected interaction |
| --- | --- | --- |
| `codex-mac-prose-question-0159-ansi.txt` | empty prompt | current prose question with an id |
| `codex-mac-prose-question-0159-plain.txt` | no match: plain text cannot prove dim paint | no current question |
| `codex-mac-prose-question-0159-no-tip-derived-ansi.txt` | empty prompt | current prose question with an id; derived by removing the tip row |
| `codex-mac-prose-question-0159-no-tip-derived-plain.txt` | no match: plain text cannot prove dim paint | no current question; derived by removing the tip row |
| `codex-mac-postanswer-0159-ansi.txt` | empty prompt | no current question |
| `codex-mac-postanswer-0159-plain.txt` | no match: plain text cannot prove dim paint | no current question |

A parsed question takes priority over the empty composer. A completed turn without a question reads as waiting only when the ANSI placeholder recognizer proves the composer is empty.

The positive source capture includes exactly `└ Tip: Use /side to start a side conversation in a temporary fork without polluting the main thread.` after the assistant question and before the turn footer. The parser skips that exact row in this position; other trailing text stays unparsed. The two `no-tip-derived` fixtures remove only that row from their corresponding source captures.

## Live Claude Code screens (CAI-2355 Round 2)

These ANSI captures were taken from Claude Code 2.1.289 in an isolated Herdr workspace under `/private/tmp`. Each was read with `herdr agent read --source visible --format ansi`. The idle screen was captured before any input. For the permission screen, Claude ran `ls -la /private` with the Bash approval prompt left open. The model picker was opened with `/model`, and the shortcuts panel with `?`.

| File | Screen | Expected empty prompt |
| --- | --- | --- |
| `claude-2.1.289-idle-box-ansi.txt` | Empty idle composer | true |
| `claude-2.1.289-permission-ls-ansi.txt` | Bash approval prompt | false |
| `claude-2.1.289-model-picker-ansi.txt` | `/model` picker | false |
| `claude-2.1.289-shortcuts-ansi.txt` | `?` shortcuts panel | false |

## Claude permission dialog with a warning box (CAI-2420)

`live-boxes/claude-2.1.289-permission-warning-ansi.txt` and `-plain.txt` are the `w2TC:p1` capture from the 2026-10-05 input-unknown census: a Claude Code 2.1.289 Bash approval whose command and a `Dangerous rm operation` warning sit in left-bordered `│` rows between `╌` dashed rows, with an auto-deny countdown. The only edit is the home directory path, replaced with `/fixture/operator` of the same length. Expected: an approval with the options Yes and No. The dashed rows are as wide as the top rule, which is also why `claude-2.1.289-permission-ls-ansi.txt` read unparsed before this change.

## Live Claude mode footer fragments (CAI-2355)

The files under `live-footers/` are the exact ANSI footer rows read from idle empty prompts in meeting-orch and claude-onboarding-orch on 2026-10-04. `live-boxes/meeting-orch-box-ansi.txt` preserves the meeting-orch upper rule, prompt row, lower rule, status row, and footer. `live-boxes/w2SD-narrow-statusline-ansi.txt` preserves the prompt region captured read-only from `w2SD:p1` on 2026-10-05, including its truncated worktree row and footer without a `Ctx:` marker. Full read-only captures are kept with the CAI-2355 orchestration report. Tests place these footer rows on the existing empty-box fixture and check the labeled and narrow-statusline capture layouts separately.

## Claude free-text answer screens (CAI-2416)

Captured on 2026-10-05 from Claude Code 2.1.289 in a scratch Herdr tab. Each screen was read with `herdr pane read <pane> --source visible`, in both `--format text` (`-plain`) and `--format ansi` (`-ansi`). Claude was asked to use AskUserQuestion with "Which color?" and the options Red and Blue. The banner's scratch path reads `/…/project`.

| Files | Screen | Expected |
| --- | --- | --- |
| `claude-free-text-menu-cursor-first-*` | The menu as it opens, with the cursor on `1. Red` | a question whose `3. Type something.` row accepts free text |
| `claude-free-text-menu-cursor-free-text-*` | After `Down Down`: the cursor is on `3. Type something.` and the footer adds `ctrl+g to edit in Vim` | the same question id, cursor on the free-text row |
| `claude-free-text-menu-free-text-typed-*` | After typing `green please` with `pane.send_text`: the row reads `3. green please` | the same question id; the row holds a draft |
| `claude-free-text-tabs-first-*` | A two-question AskUserQuestion menu (tabs `Colour`, `Size`, `Submit`) whose question line has no left border | a question whose `3. Type something.` row accepts free text |
| `claude-free-text-tabs-typed-ansi.txt` | The same menu after `Down Down` and typing `teal please`; the footer wraps onto two rows | the same question id; the row holds a draft |
| `claude-free-text-tabs-field-selected-ansi.txt` | The tabbed menu after `Down Down`, cursor on the empty free-text row | the same question id, cursor on the field |
| `claude-free-text-ordinary-label-*` | A menu whose first ordinary option is labelled `Type something.` (description `an ordinary option`); the built-in field is row 3 | row 3 is the field; row 1 keeps its description in the id |
| `claude-free-text-ordinary-label-field-selected-plain.txt` | The same menu after `Down Down` | cursor on row 3, the field |
| `claude-free-text-numbered-draft-*` | The same menu with `line one\n2. Blue` typed into row 3; the second line sits at column 5, like a description | `2. Blue` is draft text, not an option; the id is unchanged |
| `claude-free-text-slash-draft-plain.txt` | `/clear` typed into the field of a Red and Blue menu; `Enter` then recorded the answer `/clear`, it ran no command | a draft in the field |
| `claude-free-text-wrapped-draft-plain.txt` | A three-line answer typed into the field of a Red and Blue menu: `LONGSTART` and 60 words, `second line` and 60 words, `third line LONGEND`, then a carriage return that stayed in the field as a blank row. Claude wraps each long line at a space and continues at column 5 | the draft's rows match the typed text only across those wrap points |
| `claude-free-text-deploy-tabs-*` | The same two-question prompt captured during the 3226b88d deploy (`reports/2026-10-05-deploy-3226b88d/scratch-terminal*.txt`) | the same question id as the tabbed capture |

On the tabbed menu, the `Enter` after the typed text moved on to the second question, as an option answer does, and the review screen listed `→ teal please` and `→ medium`.

The measured sequence was `Down` to the free-text row, `pane.send_text` with the answer, then a separate `Enter`. The `Enter` produced `Which color? → green please`. A trailing carriage return inside the text write also submitted a short answer, but a long multi-line answer was treated as a paste and the carriage return became a blank line in the field. The submit is therefore its own write. Source screens: `reports/2026-10-05-cai-2416/` in the orchestration control plane.

## Claude multi-line free-text drafts (CAI-2520)

Captured on 2026-10-08 from Claude Code 2.1.294 in a scratch Herdr workspace, read with `herdr pane read <pane> --source visible --lines 40` in both `--format text` (`-plain`) and `--format ansi` (`-ansi`). Claude was asked to use AskUserQuestion with "Which color?" and the options Red and Blue. Rows above that prompt (the banner and an earlier turn) were cut before saving.

| Files | Screen | Expected |
| --- | --- | --- |
| `claude-2.1.294-free-text-first-*` | The menu as it opens, with the cursor on `1. Red` | a question whose `3. Type something.` row accepts free text |
| `claude-2.1.294-free-text-field-selected-*` | After `Down Down`: the cursor is on the empty field | the same question id, cursor on the field |
| `claude-2.1.294-free-text-three-lines-*` | After `pane.send_text` with `first line\nsecond line\nthird line`: three rows, the last two at column 5 | the draft matches the typed text, so the submit `Enter` is sent |
| `claude-2.1.294-free-text-blank-line-*` | After `pane.send_text` with `para one\n\npara two`: a blank row between the two text rows | the blank row is one typed newline, so the draft matches |

A newline (LF) sent with `pane.send_text` stays in the field as a line break, even in a three-character write such as `x\ny\nz`; only the separate `Enter` submits. After `Enter`, Claude recorded `Which color? → first line`, `second line`, `third line` on three rows, and the blank-line answer kept its blank row. Source screens: `reports/2026-10-08-cai-2520/captures/` in the orchestration control plane.

## Claude single-question menu with a full-width question row (CAI-2435)

Captured on 2026-10-06 from Claude Code 2.1.291 in a throwaway Herdr session on the Mac, through `smoke/free-text-row-smoke.local.mts` (not committed; kept with the CAI-2435 orchestration report). Read as in CAI-2416. A single-question menu draws a lone `☐ <header>` chip below the top rule, and a question longer than one row sits in left-bordered `│` rows. When a wrapped row reaches the rule's width, the menu read as unparsed before this change, so the feed published `unknown screen-unparsed` and the web composer sent its text as a prompt, which Herdr refuses for an agent at a question.

| Files | Screen | Expected |
| --- | --- | --- |
| `claude-free-text-full-width-question-first-*` | A two-option question (`Width probe`) whose first bordered row is as wide as the 119-cell rule, cursor on option 1 | a question whose `3. Type something.` row accepts free text |
| `claude-free-text-full-width-question-option-two-ansi.txt` | After `Down`: cursor on option 2 | the same question id |
| `claude-free-text-full-width-question-field-selected-*` | After `Down Down`: cursor on the empty field, footer adds `ctrl+g to edit in Vim` | the same question id, cursor on the field |
| `claude-free-text-full-width-question-draft-ansi.txt` | `teal please` typed into the field | the same question id; the row holds a draft |
| `claude-free-text-long-question-first-plain.txt` | The operator's real CAI-2270 question (four options, five bordered rows, the third as wide as the 120-cell rule), replayed in a scratch Claude | a question with six rows, `5. Type something.` the field |
| `claude-free-text-long-question-field-selected-plain.txt` | The same after four `Down` presses | the same question id, cursor on the field |

## Idle screens on codex-cli 0.162.1 and Claude Code 2.1.296 (CAI-2642)

Read-only captures from live idle panes on the Mac on 2026-10-12 (UTC), each read with `herdr agent read <pane> --source visible --lines 40`, once with `--format ansi` (`-ansi`) and once as plain text (`-plain`), on herdr 0.9.1. Every row above the turn footer (`Worked for ...` or `✻ ...`) is blanked, keeping the row count, because those rows held another session's transcript. The account label in the Claude status row reads `acc`. The prompt box, status and footer rows are unchanged. codex-cli 0.162.1 leads its shortcuts row with `← for agents · `, which the earlier recognizer did not accept, so every idle Codex read as unknown.

| File | Source | Expected empty prompt |
| --- | --- | --- |
| `codex-0.162.1-resumed-idle-*` | codex-cairn-orch, resumed after a reboot, status row without a cwd | ansi: true; plain: false, dim paint unprovable |
| `codex-0.162.1-branch-status-idle-*` | a Codex lane idle after a turn, status row with the worktree and branch | ansi: true; plain: false |
| `claude-2.1.296-auto-pr-idle-*` | a Claude Code lane in auto mode, footer `(shift+tab to cycle) · PR #868 · ← 1 agent` | true |
| `claude-2.1.296-auto-shell-idle-*` | a Claude Code orchestrator in auto mode, footer `· 1 shell · ← 1 agent · 1 feedback draft` | true |

## Claude update notice footer (CAI-4005)

Captured during the CAI-3993 cross-machine run on Nov 13, 2026, with Claude Code 2.1.319 and Cairn build 450487b1c. Launch and transcript rows above the prompt box are blanked, preserving row count. The prompt and footer rows are unchanged.

| File | Source | Expected empty prompt |
| --- | --- | --- |
| `claude-2.1.319-mac-update-installed-plain.txt` | M1 lane `a-bee-to-m1-claude`, `herdr pane read w1E:p1 --lines 40`, about 2:24 PM ET; session identifiers and long tokens redacted | true |
| `claude-2.1.319-windows-update-installed-plain.txt` | Windows lane `a-m1-to-bee-claude`, `pane.recent.read` for `wD:p1`, 2:49 PM ET; tail extracted from the captured look event, ANSI and trailing spaces already stripped | false, suggestion dim paint unprovable |

## Claude effort label in the upper border (CAI-4065)

| File | Source | Expected empty prompt |
| --- | --- | --- |
| `claude-effort-label-idle-plain.txt` | A Claude Code lane resting at its prompt after a turn, with the upper border ending in `◐ medium · /effort`. In the status row, `usr` replaces the user abbreviation at the same width. | true |

## Codex with the status line off

`codex-0.172.0-resumed-inline-context-ansi.txt` contains the four composer and footer rows from a disposable Codex 0.172.0 session resumed on the M5 with `tui.status_line=[]`. The earlier turn was visible above these rows. The warning count at the end of the shortcuts row is omitted. Expected reading is an empty prompt.

`codex-0.174.0-idle-ansi.txt`, `codex-0.174.0-working-ansi.txt` and `codex-0.174.0-draft-ansi.txt` are full-viewport reads of a disposable `codex-cli 0.174.0` pane on the M1, taken Dec 7, 2026 with `herdr agent read <pane> --source visible --format ansi`. Codex 0.174.0 frames the composer between two `─` rules and paints the status row and shortcuts row directly under the lower rule, with no blank row between the rules and the footer rows. The idle capture is a fresh start. The working capture was read half a second after submitting `say hi`: the submitted `› say hi` row sits near the top of the transcript, `• Working (0s • esc to interrupt)` sits above one blank row and the upper rule, the composer already shows its placeholder again, and the status row ends with `· say hi`. It reads as an empty prompt, as the collapsed queued-question captures do. The draft capture holds `a half typed draft` in the composer and the shortcuts hint is gone from the footer. Expected readings: idle empty, working empty, draft populated.

`codex-0.174.0-fresh-start-idle-ansi.txt` is the first screen of a second disposable 0.174.0 pane started in an empty directory, with the welcome tips above the composer. The directory name is replaced with `/tmp/scratch`. Expected reading is an empty prompt.

`codex-0.174.0-question-12h-ansi.txt`, `codex-0.174.0-question-24h-ansi.txt` and `codex-0.174.0-question-placeholder-draft-ansi.txt` are full 40-row viewport reads from two disposable panes on the M1 (macOS 26.6.2), taken Dec 7, 2026 between 10:48 and 10:49 PM ET with `herdr pane read <pane> --source visible --format ansi` (herdr 0.9.5). Each pane ran `codex-cli 0.174.0` from the standalone install's `0.174.0-aarch64-apple-darwin` release folder, 119 columns wide, with the ruled frame: a 119-cell `─` rule above and below the composer, then the status and shortcuts rows. Each pane was asked to reply with exactly `Which season do you prefer, spring or autumn?` and was read after the turn finished.

- The 12-hour capture used the system's 12-hour clock, so its footer reads `Worked for 2s • 10:49 PM`. Expected reading is an empty prompt, and the question parses with its id.
- The 24-hour capture ran the same binary through a symlink named `codex-cai5499-24h`, with `AppleICUForce24HourTime` set to true in that name's preference domain only, so its footer reads `Worked for 2s • 22:48`. The domain was deleted afterwards. Expected reading is an empty prompt, and the question parses with the same id as the 12-hour capture.
- The draft capture is the 12-hour pane after typing `Ask Codex to do anything` without submitting it. The words are unpainted where the idle placeholder is dim. Expected reading is a populated prompt, with no question.

The working directories were `/tmp/cai5499-cap12` and `/tmp/cai5499-cap24`, and the status row ends with the thread title Codex chose.

`codex-0.169.1-idle-ansi.txt` and `codex-0.169.1-working-ansi.txt` are full-viewport reads of a `codex-cli 0.169.1` pane on native Windows, the version Codex lanes run there today, read with `herdr agent read <pane> --source visible --format ansi`. The idle capture is an idle composer with the placeholder, the model and working directory in the status row, and `1 warning · f2 to view` at the end of the shortcuts row. The working capture was read about 0.7 s after submitting `say hi`: the row above the composer reads `Working (0s • esc to interrupt) · Running hook` and the composer still shows its placeholder, so it reads as an empty prompt, like the 0.174.0 and 0.162.1 working captures. The working directory is a scratch folder created for the capture. Expected readings: idle empty, working empty.

`codex-0.171.0-inline-context-warning-ansi.txt` contains the idle composer and full shortcuts row from pane `wCC:p2` on the M1, captured Dec 1, 2026 at 5:05 PM ET with `herdr agent read wCC:p2 --source visible --format ansi`. The pane reported `codex-cli 0.171.0` and ran with `tui.status_line=[]`. The footer includes `94% context left · ⚠ 2 warnings · f2 to view`. Expected reading is an empty prompt.

`codex-0.171.0-inline-context-warning-draft-ansi.txt` uses the same footer with the composer row captured from the same pane after typing `Ask Codex to do anything` without submitting it. Expected reading is a populated prompt.

## Codex "New activity" footer (CAI-2955)

`codex-0.162.1-new-activity-idle-ansi.txt` and `codex-0.162.1-new-activity-idle-plain.txt` are a full 40-row screen read on Oct 19, 2026 at 4:39 PM ET from a disposable codex-cli 0.162.1 session on the Mac, with `herdr pane read <pane> --source visible` (`--ansi` for the styled copy). The session printed two numbered lists; Page Up scrolled it away from the latest output while the second list was still arriving, so Codex showed `New activity · ↓ Back to bottom · esc` above an empty composer and replaced the leading shortcuts hint with `New activity · enter/esc latest · ? shortcuts`. The only content is the numbers the session printed.

| File | Expected empty prompt |
| --- | --- |
| `codex-0.162.1-new-activity-idle-ansi.txt` | true |
| `codex-0.162.1-new-activity-idle-plain.txt` | false, dim paint unprovable |

## Windows Codex command approval (CAI-2941)

`codex-windows-approval-visible.txt` and `codex-windows-approval-ansi.txt` contain the complete 120 by 40 screen from a disposable Codex 0.161.0 lane on Windows, captured through `pane.attach` on Oct 19, 2026 at 12:28 PM ET. The fixtures contain plain and styled rows rendered by xterm.js from the captured bytes. The command approval was left pending and the lane was killed after capture. Expected: an approval with the command and three choices, including the wrapped second choice. The older Mac approval fixture keeps its redacted command rows and remains unparsed.

## Codex queued question (CAI-2689)

Captures from disposable codex-cli 0.162.1 sessions on the Mac on Oct 19, 2026 at about 4:30 PM ET, read with `herdr pane read <pane> --source visible` as text (`-plain`) and with `--format ansi` (`-ansi`) on herdr 0.9.1. The model called `request_user_input_async` while a `sleep` kept the turn working, so the question sat in the "Queued follow-up inputs" block and herdr reported the pane as `blocked`. The scratch sessions were closed and their directories removed afterward. Pressing `shift+left` opens the queued question into numbered rows; `shift+right` collapses it again; `Down` then `Enter` chose option 2 on the real pane.

| Files | Screen | Expected |
| --- | --- | --- |
| `codex-0.162.1-queued-question-collapsed-*` | footer `? 1 question · 14s` and `⇧← to answer`; the question and two bullets sit in the transcript above | a question with two options, no cursor |
| `codex-0.162.1-queued-question-open-*` | after `shift+left`: the question, `› 1.` and `2.` rows, Codex's own `3. Other`, footer `enter submit ⌃] skip ⇧→ main prompt` | the same question, cursor on option 1; `Other` is not an option |
| `codex-0.162.1-queued-question-long-collapsed-*` | a two-row question with three options that carry descriptions | a question with three options |
| `codex-0.162.1-queued-question-long-open-*` | the same opened, option rows `Label: description` | the same question and options, cursor on option 1 |

The collapsed and opened reads of one question carry the same question identity. The `-ansi` collapsed files also read as an empty prompt, because the composer is empty. The "New activity · enter/esc latest" footer was not captured here.

`codex-windows-queued-question-footer-plain.txt` is the bottom eleven rows (from `• Working` to the shortcuts row) of a native Windows Codex lane's screen, read through the plane at 4:43 PM ET on Oct 19, 2026 with the codex-cli version not recorded. Everything above those rows held another session's transcript and is left out. The footer reads `? 1 question` with no timer and `shift+← to answer`, and the question's own rows are not on screen. Expected after CAI-2958: a question with empty text and options that requires an explicit Open request.

## Windows queued question with its text off screen (CAI-2958)

Captured on a native Windows fleet machine on Oct 19, 2026 at 10:31:11 PM ET (Oct 20 at 02:31:11 UTC), from the disposable `jet-2958-codex162` agent in pane `wT:p4`, through herdr 0.9.1. The pane ran `pnpm dlx @openai/codex@0.162.1`; both that launcher's version check and the pane's actual native executable reported `codex-cli 0.162.1`. The system's `codex` command reported 0.161.0, so it was not used for these final captures.

The agent called `request_user_input_async`, wrote 65 filler lines after the question, then ran a background `Start-Sleep -Seconds 240`. The question text left the viewport while its collapsed footer remained. Each file is a complete visible viewport read using `herdr pane read wT:p4 --source visible --format text` or `--format ansi`. After navigation, `herdr pane wait-output` waited for the expected footer or selected row before capture.

| Files | Captured at (UTC) | Expected |
| --- | --- | --- |
| `codex-0.162.1-windows-queued-question-footer-only-*` | 02:31:11.926 | a question with empty text and options, `needsOpen: true`; timed `Working` status with a background-terminal suffix and `shift+← to answer` |
| `codex-0.162.1-windows-queued-question-open-*` | 02:31:11.974 | after `shift+left`: the colour question, Blue and Green, cursor on Blue; footer `enter submit ctrl+] skip shift+→ main prompt` |
| `codex-0.162.1-windows-queued-question-other-plain.txt` | 02:31:12.008 | cursor on Codex's own Other row; answering refuses immediately with that reason |

The collapsed ANSI capture also recognizes an empty composer; the feed parses the question first. A live check through `QuestionAnswerHandler` sent exactly `shift+left`, observed the opened question with a new ID, then answered Green through the existing path with `Down`, `Enter`. The disposable agent process tree and pane were terminated after capture.

### Codex CLI 0.175.0 permissions modal

`codex-0.175.0-permissions-modal-ansi.txt` is a visible ANSI read from Herdr 0.9.5 on the M1 after opening `/permissions` in a disposable read-only Codex session. The menu replaces the ruled composer. Pressing Escape restores the composer. Expected reading while the menu is open: no empty prompt.

### Muse Code 1.4.25

The five `muse-1.4.25-*-plain.txt` files come from Herdr visible-pane reads on the M5 in a disposable workspace. The working screen keeps the empty composer under the activity line. The approval capture used `--approval-mode untrusted`. The scratch path and account usage details are removed or redacted.

### Muse Code 1.5.5 on Windows

`muse-1.5.5-windows-empty-ansi.txt` (empty prompt) and `muse-1.5.5-windows-draft-ansi.txt` (no match) are ANSI Herdr visible-pane reads of one throwaway pane on native Windows that got no prompt. The upper rule reads `Voice input (Alt+V to start)`, where the Mac writes `(⌥ + v to start)`. The start-up notices are blanked and the folder reads `C:\project`.

### Muse Code 1.5.5 on macOS, permission mode Ask me

`muse-1.5.5-ask-me-plain.txt` (empty prompt) comes from a Herdr visible-pane read of a throwaway pane in the default permission mode. Blank lines and the typed command are removed, the folder reads `/tmp/project` and the conversation ID is made up.

### Muse Code 1.5.5 on macOS, after a tool run

`muse-1.5.5-after-tool-idle-plain.txt` (empty prompt) and `muse-1.5.5-after-tool-working-plain.txt` (no match) are Herdr visible-pane reads (`herdr pane read <pane> --source visible --format text`) of one throwaway Muse 1.5.5 pane in bypass mode after a shell tool call added `· ctrl+o to expand` to the upper rule. The working screen captures a turn in progress showing `◆ Thinking (esc to interrupt)` above the empty composer. The shell launch line is removed and the folder reads `/tmp/project`.

### Muse Code 1.5.5 on macOS, with a prompt tip

`muse-1.5.5-mac-tip-ansi.txt`, `muse-1.5.5-mac-draft-ansi.txt`, and `muse-1.5.5-mac-partial-ansi.txt` are the composer and footer from Herdr ANSI reads of one disposable Muse pane using the echo provider. The tip appeared after a turn with `tui.prompt_hint_enabled=true`. The full and partial drafts were typed into the same pane. The scratch path is replaced with `/tmp/project`.

### Muse Code 1.4.28

`muse-1.4.28-empty-plain.txt` comes from a Herdr visible-pane read on macOS in a throwaway pane launched with `--trust-workspace --model muse-wonder-full-1.0`. The shell prelude, telemetry notice, and scratch path are removed or normalized to `/tmp/project`.

### Antigravity CLI 1.5.27

The five `agy-1.5.27-*-plain.txt` files come from Herdr 0.9.1 visible-pane reads (`herdr agent read <pane> --source visible --format text`) on Windows in a throwaway Herdr session on Dec 8, 2026. The working capture keeps the empty `>` composer under the spinner while switching the footer to `esc to cancel`. The approval capture ran without `--dangerously-skip-permissions`. The workspace path is normalized to `/tmp/project`.

`agy-task-strip-plain.txt` uses the viewport in CAI-6071. It shows an empty composer with a bordered timer row above the idle footer.

`agy-task-strip-queued-turn-plain.txt` keeps the bottom rows of an agy pane read during a turn with a cron task running (CAI-6243). The empty composer and bordered task row match `agy-task-strip-plain.txt`, and the footer reads `Press up to edit queued messages`.

Three agy files come from Herdr 0.9.5 visible-pane reads on Windows taken while Herdr reported the pane `done` in the middle of a turn (CAI-6091). The text is shortened and the message content replaced; the bottom rows keep their layout. `agy-queued-turn-plain.txt` shows a running turn with a queued message, so its footer reads `Press up to edit queued messages`. `agy-turn-ending-plain.txt` shows the frame between turns, where the footer carries only the model. `agy-mid-redraw-plain.txt` shows a frame read while the answer was still being drawn, with no composer at the bottom.

#### Gemini background task controls (CAI-7951)

The table distinguishes the task-strip reading used by the feed from the empty-prompt reading used
for input. The queued-turn capture still reads as foreground work.

| File | Source or edit | Background task reading |
| --- | --- | --- |
| `agy-task-strip-plain.txt` | Existing timer capture from CAI-6071 | Passive |
| `agy-task-strip-queued-turn-plain.txt` | Existing cron capture with foreground turn from CAI-6243 | No background reading |
| `agy-background-command-derived-plain.txt` | Timer capture with a shell command containing `timer.sh` | Running |
| `agy-background-subagent-derived-plain.txt` | Timer capture with a synthetic subagent label | Running |
| `agy-background-clipped-derived-plain.txt` | Command with the status clipped mid-word | Unclear |
| `agy-background-failed-derived-plain.txt` | Command with its status replaced by `failed` | Unclear |
| `agy-background-draft-derived-plain.txt` | Command with a single-line draft and the model-effort footer from the typed-prompt shape | Running |
| `agy-background-hidden-derived-plain.txt` | Timer with an additional task counted in the footer | Unclear |

On M5-ghost, `agy --version` returned `1.6.6` and `agy login --status` returned
`Error: not signed in; run 'agy login' to sign in`. The new screens are derived controls. They
do not provide live captures of shell commands, subagents, truncation, completion, drafts with
a strip, or overflow. Herdr status and sequence at task start and finish and Claude's passive
schedule session-file status were unprobed.

`codex-0.179.0-pasted-brief-ansi.txt` is a visible-viewport read (`herdr pane read <pane> --source visible --format ansi`, herdr 0.9.5) of a disposable `codex-cli 0.179.0` pane on native Windows, after a synthetic 3617-character brief was written to it as a bracketed paste and never submitted. Codex shows such a paste as `[Pasted Content 3617 chars]`, counting characters. The directory in the status row is replaced with `~\work\scratch`. Expected reading: the box holds a brief of that length.

## Claude compaction notice on its own row (CAI-6672)

Claude Code 2.1.355 on a Mac in a throwaway Herdr session, read with `herdr pane read <pane> --source visible --format ansi`. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` was set low for that one process (Claude raised it to its 100k floor) and the context was filled with generated word lists. The notice stands on its own row under the mode footer. The `compact-next` capture is 66 columns wide, the two `compact-percent` captures 58.

| File | Screen | Expected empty prompt |
| --- | --- | --- |
| `claude-2.1.355-mac-compact-next-idle-ansi.txt` | idle, `auto-compact next` | true |
| `claude-2.1.355-mac-compact-percent-idle-ansi.txt` | idle, `12% until auto-compact` | true |
| `claude-2.1.355-mac-compact-percent-turn-ansi.txt` | a turn running, `12% until auto-compact` | true, as a turn without the notice reads |

## Claude dialogs that need no question mark (CAI-2538)

The trust and worktree screens were captured on 2026-12-25 from Claude Code 2.1.354 on Windows, in a throwaway repository and Herdr tab, with `herdr pane read <pane> --source visible` as plain text and with `--format ansi`. Rows above each dialog are cut, and the folder and worktree names are replaced. No work was given to Claude.

| File | Screen | Expected |
| --- | --- | --- |
| `claude-2.1.354-windows-trust-*` | The start-up dialog in a folder that is not yet trusted | a question with the choices `No, exit` and `Yes, I trust this folder` |
| `claude-2.1.354-windows-worktree-exit-*` | `/exit` in a `claude --worktree` session holding one uncommitted file | a question with the choices to keep or remove the worktree |
| `claude-background-exit-plain.txt` | `/exit` while scheduled tasks are running; a real screen as recorded in the ticket, with the task names replaced | a question with three choices |
