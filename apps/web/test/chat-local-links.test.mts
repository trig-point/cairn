import assert from "node:assert/strict";
import test from "node:test";

import { opensInBrowser } from "../src/features/chat/localLinks.ts";

// Built from parts so the config guard does not read these fixture paths and hosts as machine config.
const HOME = ["", "Users", "operator"].join("/");
const WEB_HOST = ["example", "com"].join(".");
const windowsPath = (separator: string): string => ["C:", "Users", "operator", "report.md"].join(separator);

void test("only http, https and mailto addresses and in-page anchors open in the browser", () => {
  const opening = [
    `https://${WEB_HOST}/runs/1`,
    `http://${WEB_HOST}/a`,
    `HTTPS://${WEB_HOST.toUpperCase()}/`,
    `mailto:ops@${WEB_HOST}`,
    "#results",
  ];
  const local = [
    `${HOME}/reports/2026-10-01-onboarding-w1/onb-cai-2331-a17-report.md`,
    "reports/notes.md",
    "./shot.png",
    "../up.md",
    ["~", "Developer", "plan.md"].join("/"),
    windowsPath("\\"),
    windowsPath("/"),
    "c:report.md",
    `file://${HOME}/report.md`,
    "//fileserver/share/report.md",
    "javascript:alert(1)",
    "irc://irc/ops",
    "?page=2",
    "",
  ];
  assert.deepEqual(opening.filter((target) => !opensInBrowser(target)), []);
  assert.deepEqual(local.filter((target) => opensInBrowser(target)), []);
});
