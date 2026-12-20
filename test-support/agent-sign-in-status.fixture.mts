export const cliSignInFixtures = [
  ["claude", { exitCode: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}', stderr: "" }, "signed-in"],
  ["claude", { exitCode: 1, stdout: '{"loggedIn":false}', stderr: "" }, "signed-out"],
  ["claude", { exitCode: 1, stdout: '{"loggedIn":true}', stderr: "" }, "unknown"],
  ["claude", { exitCode: 0, stdout: "", stderr: '{"loggedIn":true}' }, "unknown"],
  ["codex", { exitCode: 0, stdout: "", stderr: "Logged in using ChatGPT" }, "signed-in"],
  ["codex", { exitCode: 0, stdout: "", stderr: "Logged in using an API key - fixture" }, "signed-in"],
  ["codex", { exitCode: 0, stdout: "", stderr: "WARNING: fixture\r\nAPI key configured - fixture\r\nAuthentication is checked when you send a request." }, "signed-in"],
  ["codex", { exitCode: 0, stdout: "", stderr: "API key configured - fixture" }, "unknown"],
  ["codex", { exitCode: 1, stdout: "", stderr: "Not logged in" }, "signed-out"],
  ["codex", { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "" }, "unknown"],
] as const;
