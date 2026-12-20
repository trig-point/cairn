import type { WindowsTaskName } from "./windows-task-name.ts";
import { gzipSync } from "node:zlib";
import { quote } from "./windows-powershell.ts";
import type { ServiceSpec } from "./service.ts";

const TASK_NAMESPACE = "http://schemas.microsoft.com/windows/2004/02/mit/task";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const SETTINGS: Readonly<Record<string, string>> = {
  MultipleInstancesPolicy: "IgnoreNew", DisallowStartIfOnBatteries: "false", StopIfGoingOnBatteries: "false",
  AllowHardTerminate: "true", StartWhenAvailable: "true", RunOnlyIfNetworkAvailable: "false",
  AllowStartOnDemand: "true", Enabled: "true", Hidden: "false", RunOnlyIfIdle: "false", WakeToRun: "false",
  ExecutionTimeLimit: "PT0S", Priority: "7", UseUnifiedSchedulingEngine: "true",
};
const IDLE: Readonly<Record<string, string>> = { Duration: "PT10M", WaitTimeout: "PT1H", StopOnIdleEnd: "true", RestartOnIdle: "false" };
const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const elements = (values: Readonly<Record<string, string>>): string => Object.entries(values).map(([name, value]) => `<${name}>${xml(value)}</${name}>`).join("");

export function windowsTaskXml(name: WindowsTaskName, launcherPath: string, run: ServiceSpec["run"], boundary?: string, hostPath?: string): string {
  if (run.kind === "every" && boundary === undefined) throw new Error("interval boundary is required");
  const trigger = run.kind === "always"
    ? "<LogonTrigger><Enabled>true</Enabled><UserId>{{SID}}</UserId></LogonTrigger>"
    : `<TimeTrigger><Repetition><Interval>PT${String(run.intervalSeconds)}S</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>${xml(boundary!)}</StartBoundary><Enabled>true</Enabled></TimeTrigger>`;
  const action = hostPath === undefined
    ? `<Command>powershell.exe</Command><Arguments>${xml(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}"`)}</Arguments>`
    : `<Command>${xml(hostPath)}</Command><Arguments>${xml(`"${launcherPath}"`)}</Arguments>`;
  // Normal keeps the control plane responsive while background tasks use the Scheduler default.
  const settings = /\.(?:sidecar|connector|relay|tunnel|herdr)$/u.test(name) ? { ...SETTINGS, Priority: "4" } : SETTINGS;
  return `<Task version="1.3" xmlns="${TASK_NAMESPACE}"><RegistrationInfo><URI>\\${xml(name)}</URI></RegistrationInfo>`
    + `<Principals><Principal id="Author"><UserId>{{SID}}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`
    + `<Settings>${elements(settings)}<IdleSettings>${elements(IDLE)}</IdleSettings><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>`
    + `<Triggers>${trigger}</Triggers><Actions Context="Author"><Exec>${action}</Exec></Actions></Task>`;
}

// The XML parser rejects unknown structure before defaults normalize fields Scheduler may omit.
const XML_POLICY = `function Normalize-CairnTask([string]$text) {
  $settings = [Xml.XmlReaderSettings]::new()
  $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
  $settings.XmlResolver = $null
  $reader = [Xml.XmlReader]::Create([IO.StringReader]::new($text), $settings)
  $document = [Xml.XmlDocument]::new()
  $document.XmlResolver = $null
  try { $document.Load($reader) } finally { $reader.Dispose() }
  $fields = [Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
  $defaults = @{
    'Task/RegistrationInfo/URI' = ''
    'Task/Principals/Principal/RunLevel' = 'LeastPrivilege'
    'Task/Settings/MultipleInstancesPolicy' = 'IgnoreNew'
    'Task/Settings/DisallowStartIfOnBatteries' = 'true'
    'Task/Settings/StopIfGoingOnBatteries' = 'true'
    'Task/Settings/AllowHardTerminate' = 'true'
    'Task/Settings/StartWhenAvailable' = 'false'
    'Task/Settings/RunOnlyIfNetworkAvailable' = 'false'
    'Task/Settings/AllowStartOnDemand' = 'true'
    'Task/Settings/Enabled' = 'true'
    'Task/Settings/Hidden' = 'false'
    'Task/Settings/RunOnlyIfIdle' = 'false'
    'Task/Settings/WakeToRun' = 'false'
    'Task/Settings/ExecutionTimeLimit' = 'P3D'
    'Task/Settings/Priority' = '7'
    'Task/Settings/UseUnifiedSchedulingEngine' = 'false'
    'Task/Settings/IdleSettings/Duration' = 'PT10M'
    'Task/Settings/IdleSettings/WaitTimeout' = 'PT1H'
    'Task/Settings/IdleSettings/StopOnIdleEnd' = 'true'
    'Task/Settings/IdleSettings/RestartOnIdle' = 'false'
    'Task/Settings/RestartOnFailure/Count' = '0'
    'Task/Settings/RestartOnFailure/Interval' = 'PT1M'
    'Task/Actions/Exec/Arguments' = ''
    'Task/Actions/Exec/WorkingDirectory' = ''
  }
  $required = @('Task/@version', 'Task/Principals/Principal/@id', 'Task/Principals/Principal/UserId', 'Task/Principals/Principal/LogonType', 'Task/Actions/@Context', 'Task/Actions/Exec/Command')
  $triggerFields = @{
    'LogonTrigger' = @('UserId', 'Enabled', 'Delay', 'StartBoundary', 'EndBoundary', 'ExecutionTimeLimit')
    'TimeTrigger' = @('Enabled', 'StartBoundary', 'EndBoundary', 'ExecutionTimeLimit', 'RandomDelay', 'Repetition/Interval', 'Repetition/Duration', 'Repetition/StopAtDurationEnd')
  }
  $allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($field in @($defaults.Keys) + $required) { $null = $allowed.Add($field) }
  foreach ($kind in $triggerFields.Keys) {
    foreach ($field in $triggerFields[$kind]) { $null = $allowed.Add('Task/Triggers/' + $kind + '/' + $field) }
  }
  $containers = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($field in $allowed) {
    $parent = $field
    while ($parent.Contains('/')) { $parent = $parent.Substring(0, $parent.LastIndexOf('/')); $null = $containers.Add($parent) }
  }
  function Visit-CairnXml($element, [string]$path) {
    if ($element.NamespaceURI -cne '${TASK_NAMESPACE}') { throw 'task XML namespace refused' }
    foreach ($attribute in $element.Attributes) {
      if ($attribute.NamespaceURI -eq '{{XMLNS_NAMESPACE}}') {
        if ($attribute.Value -cne '{{TASK_NAMESPACE}}') { throw 'task XML namespace declaration refused' }; continue
      }
      $key = $path + '/@' + $attribute.Name
      if (!$allowed.Contains($key) -or $fields.ContainsKey($key)) { throw ('unknown task XML attribute: ' + $key) }
      $fields.Add($key, $attribute.Value)
    }
    $children = @($element.ChildNodes | Where-Object { $_.NodeType -eq [Xml.XmlNodeType]::Element })
    if ($path -eq 'Task/Triggers' -and $children.Count -ne 1) { throw 'exactly one task trigger is required' }
    if (!$containers.Contains($path)) {
      if (!$allowed.Contains($path) -or $children.Count -ne 0 -or $fields.ContainsKey($path)) { throw ('unknown or duplicate task XML field: ' + $path) }
      if (@($element.ChildNodes | Where-Object { $_.NodeType -notin @([Xml.XmlNodeType]::Text, [Xml.XmlNodeType]::Whitespace) }).Count -gt 0) { throw 'task XML leaf content refused' }
      $value = $element.InnerText
      if (!$path.StartsWith('Task/Actions/Exec/')) { $value = $value.Trim() }
      if ($path.EndsWith('/UserId')) {
        if (!$value.StartsWith('S-1-')) { $value = ([Security.Principal.NTAccount]::new($value)).Translate([Security.Principal.SecurityIdentifier]).Value }
      } elseif ($value -match '^P' -and $path -match '/(Interval|Duration|WaitTimeout|Delay|RandomDelay|ExecutionTimeLimit)$') {
        $value = [Xml.XmlConvert]::ToString([Xml.XmlConvert]::ToTimeSpan($value))
      } elseif ($path -match '/(StartBoundary|EndBoundary)$' -and $value -ne '') {
        $value = ([DateTimeOffset]::Parse($value, [Globalization.CultureInfo]::InvariantCulture)).ToUniversalTime().ToString('o')
      } elseif ($value -in @('true', 'false', '0', '1') -and $path -notmatch '/(Count|Priority)$') {
        $value = ([Xml.XmlConvert]::ToBoolean($value)).ToString().ToLowerInvariant()
      }
      if ($path.EndsWith('/URI')) { $value = $value.ToLowerInvariant() }
      $fields.Add($path, $value)
      return
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($child in $element.ChildNodes) {
      if ($child.NodeType -eq [Xml.XmlNodeType]::Element) {
        if (!$seen.Add($child.LocalName)) { throw ('duplicate task XML element: ' + $child.LocalName) }
        Visit-CairnXml $child ($path + '/' + $child.LocalName)
      } elseif ($child.NodeType -ne [Xml.XmlNodeType]::Whitespace -and ![string]::IsNullOrWhiteSpace($child.Value)) { throw 'task XML container content refused' }
    }
  }
  if ($document.DocumentElement.LocalName -cne 'Task') { throw 'task XML root refused' }
  Visit-CairnXml $document.DocumentElement 'Task'
  foreach ($field in $required) { if (!$fields.ContainsKey($field)) { throw ('missing task XML field: ' + $field) } }
  if ($fields['Task/@version'] -cne '1.3') { throw 'task XML version refused' }
  $kinds = @($triggerFields.Keys | Where-Object { $fields.ContainsKey('Task/Triggers/' + $_ + '/Enabled') -or $fields.ContainsKey('Task/Triggers/' + $_ + '/UserId') -or $fields.ContainsKey('Task/Triggers/' + $_ + '/StartBoundary') })
  if ($kinds.Count -ne 1) { throw 'exactly one task trigger is required' }
  $prefix = 'Task/Triggers/' + $kinds[0] + '/'
  if ($kinds[0] -eq 'LogonTrigger') {
    if (!$fields.ContainsKey($prefix + 'UserId')) { throw 'logon trigger user is missing' }
  } elseif (!$fields.ContainsKey($prefix + 'StartBoundary') -or !$fields.ContainsKey($prefix + 'Repetition/Interval')) { throw 'interval trigger boundary or interval is missing' }
  $defaults[$prefix + 'Enabled'] = 'true'
  $defaults[$prefix + 'Delay'] = 'PT0S'
  if ($kinds[0] -eq 'TimeTrigger') { $defaults.Remove($prefix + 'Delay'); $defaults[$prefix + 'RandomDelay'] = 'PT0S'; $defaults[$prefix + 'Repetition/StopAtDurationEnd'] = 'false' }
  foreach ($field in $defaults.Keys) { if (!$fields.ContainsKey($field)) { $fields.Add($field, $defaults[$field]) } }
  return (($fields.GetEnumerator() | ForEach-Object { $_.Key + '=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Value)) }) -join "\n")
}`;

const POLICY_BYTES = gzipSync(Buffer.from(XML_POLICY.replaceAll("{{XMLNS_NAMESPACE}}", XMLNS_NAMESPACE).replaceAll("{{TASK_NAMESPACE}}", TASK_NAMESPACE), "utf8")).toString("base64");
export const windowsTaskXmlPolicy = `. ([scriptblock]::Create((New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${POLICY_BYTES}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd()))`;

export function windowsTaskXmlPreparation(template: string): string {
  const encoded = Buffer.from(template, "utf8").toString("base64");
  return `$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$xml = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${quote(encoded)})).Replace('{{SID}}', $sid)`;
}
