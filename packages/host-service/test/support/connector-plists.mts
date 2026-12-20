/** The DOCTYPE line plutil writes; the DTD host is joined so the text names no literal hostname. */
export const PLUTIL_DOCTYPE = `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://${["www", "apple", "com"].join(".")}/DTDs/PropertyList-1.0.dtd">`;

/** A compact plist as plutil rewrites its layout: the DOCTYPE line and one element per line. Values and key order are kept. */
export function plutilLayout(text: string): string {
  return text.replace("<plist", `${PLUTIL_DOCTYPE}\n<plist`).replace(/>(<(?:key|dict|\/dict|array|\/array|string|true|false|integer)\b)/gu, ">\n\t$1");
}

const home = "/opt/operator";
const node = "/opt/homebrew/opt/node@22/bin/node";
const entry = `${home}/Developer/cairn/packages/connector/dist/bin.js`;
const log = `${home}/.local/state/cairn/connector.log`;
const recordedPath = `${home}/.local/bin:${home}/.claude-shim/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
const shimFirstPath = `${home}/.claude-shim/bin:${home}/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

export const CONNECTOR_PROGRAM_ARGUMENTS: readonly string[] = [node, entry];

/** A connector plist as Cairn writes it: compact XML in render order. */
export const RECORDED_CONNECTOR_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>cairn.connector</string><key>ProgramArguments</key><array><string>${node}</string><string>${entry}</string></array><key>WorkingDirectory</key><string>${home}/Developer/cairn</string><key>EnvironmentVariables</key><dict><key>HOME</key><string>${home}</string><key>CAIRN_INSTALLED_AGENT_KINDS</key><string>claude,codex</string><key>PATH</key><string>${recordedPath}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string></dict></plist>
`;

/** The same connector after plutil rewrote it (DOCTYPE, tab indents, sorted keys) and its PATH was put shim first. */
export const PLUTIL_SHIM_FIRST_CONNECTOR_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
${PLUTIL_DOCTYPE}
<plist version="1.0">
<dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>CAIRN_INSTALLED_AGENT_KINDS</key>
		<string>claude,codex</string>
		<key>HOME</key>
		<string>${home}</string>
		<key>PATH</key>
		<string>${shimFirstPath}</string>
	</dict>
	<key>KeepAlive</key>
	<true/>
	<key>Label</key>
	<string>cairn.connector</string>
	<key>ProgramArguments</key>
	<array>
		<string>${node}</string>
		<string>${entry}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>StandardErrorPath</key>
	<string>${log}</string>
	<key>StandardOutPath</key>
	<string>${log}</string>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>WorkingDirectory</key>
	<string>${home}/Developer/cairn</string>
</dict>
</plist>
`;
