import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { within } from "./atomic-session-harness.mts";

export type Leftover = Readonly<{ pid: number; created: number; evidence: string; stopped: boolean }>;

/**
 * Finds the processes a run left behind and stops those that are provably its own. A process counts only when
 * its command line carries the marker unique to this test run and it was created after the run started, and it is
 * stopped only when its parent chain reaches the test process, or its parent is verifiably dead (absent from the
 * process table, or the id now belongs to a process created after the orphan). Everything found is returned with
 * the evidence, stopped or not, so the caller fails the test and a leak is never silent.
 */
export function stopLeftBehind(marker: string, runStart: number, testPid: number): Leftover[] {
  const script = `Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ id=$_.ProcessId; parent=$_.ParentProcessId; created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); marked=($_.CommandLine -like '*${marker}*') } } | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("the process table could not be read");
  const rows = JSON.parse(result.stdout) as readonly Readonly<{ id: number; parent: number; created: number; marked: boolean }>[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const found: Leftover[] = [];
  for (const row of rows) {
    if (!row.marked || row.created <= runStart || row.id === process.pid) continue;
    let evidence = "";
    let child = row;
    for (let hops = 0; evidence === "" && hops < 16; hops++) {
      if (child.parent === testPid) {
        evidence = `parent chain reaches the test process in ${String(hops + 1)} hops`;
        break;
      }
      const parent = byId.get(child.parent);
      if (parent === undefined) evidence = `orphan: parent ${String(child.parent)} is not in the process table`;
      else if (parent.created > child.created) evidence = `orphan: parent id ${String(child.parent)} now belongs to a process created after it`;
      else child = parent;
    }
    const verified = evidence !== "";
    if (verified) process.kill(row.id);
    found.push({ pid: row.id, created: row.created, evidence: verified ? evidence : "parent chain neither reaches the test process nor ends in a dead parent, not stopped", stopped: verified });
  }
  return found;
}

export type Tree = Readonly<{ supervisor: number; worker: number | undefined; descendant: number | undefined }>;

/**
 * Reports a guardian's supervisor and its worker (and the worker's child when asked) once they exist,
 * then, on a release from the test, reports when each has exited.
 */
export async function observeTree(guardianPid: number, signal: AbortSignal, live: Set<ChildProcess>, stage: "supervisor" | "worker" | "descendant" = "descendant"): Promise<Readonly<{ tree: Tree; gone: Promise<void>; release(): void }>> {
  const script = `$sup=$null; $cmd=$null; $ping=$null
while (($null -eq $sup) -or (${stage !== "supervisor" ? "$null -eq $cmd" : "$false"}) -or (${stage === "descendant" ? "$null -eq $ping" : "$false"})) {
  $all=Get-CimInstance Win32_Process
  $sup=$all | Where-Object { $_.ParentProcessId -eq ${guardianPid} -and $_.Name -eq 'guardian.exe' } | Select-Object -First 1
  if ($sup -and ${stage !== "supervisor" ? "$true" : "$false"}) { $cmd=$all | Where-Object { $_.ParentProcessId -eq $sup.ProcessId -and $_.Name -eq 'cmd.exe' } | Select-Object -First 1 }
  if ($cmd) { $ping=$all | Where-Object { $_.ParentProcessId -eq $cmd.ProcessId -and $_.Name -eq 'PING.EXE' } | Select-Object -First 1 }
}
[Console]::Out.WriteLine(($sup.ProcessId.ToString()+' '+$cmd.ProcessId+' '+$ping.ProcessId))
[void][Console]::In.ReadLine()
foreach ($id in @($sup.ProcessId,$cmd.ProcessId,$ping.ProcessId)) { if ($id) { try { [Diagnostics.Process]::GetProcessById($id).WaitForExit() } catch {} } }
[Console]::Out.WriteLine('gone')`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  live.add(child);
  let output = "";
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    for (let newline = output.indexOf("\n"); newline >= 0; newline = output.indexOf("\n")) {
      const line = output.slice(0, newline).trim();
      output = output.slice(newline + 1);
      const waiting = waiters.shift();
      if (waiting === undefined) lines.push(line); else waiting(line);
    }
  });
  const next = (): Promise<string> => within(signal, new Promise<string>((resolve) => {
    const queued = lines.shift();
    if (queued === undefined) waiters.push(resolve); else resolve(queued);
  }));
  const [supervisor, worker, descendant] = (await next()).split(" ").map((field) => (field === "" ? undefined : Number(field)));
  if (supervisor === undefined || (stage !== "supervisor" && worker === undefined)) throw new Error("the processes asked for were not all seen");
  const gone = (async (): Promise<void> => {
    if (await next() !== "gone") throw new Error("the observer did not report exits");
  })();
  return { tree: { supervisor, worker, descendant }, gone, release: () => { child.stdin.write("go\n"); } };
}
