import { execFileSync } from "node:child_process";
import type { ProcessRow } from "./process-ownership.ts";

const darwinProbe = String.raw`
proc_api = Fiddle.dlopen("/usr/lib/libproc.dylib")
system_api = Fiddle.dlopen("/usr/lib/libSystem.B.dylib")
int, ptr = Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP
info = Fiddle::Function.new(proc_api["proc_pidinfo"], [int, int, Fiddle::TYPE_LONG_LONG, ptr, int], int)
sysctl = Fiddle::Function.new(system_api["sysctl"], [ptr, int, ptr, ptr, ptr, Fiddle::TYPE_SIZE_T], int)
row_size = 648
kernel_rows = ->(mib, capacity) {
  key = mib.pack("i*")
  loop do
    bytes = "\0" * capacity
    length = [capacity].pack("Q")
    result = sysctl.call(key, mib.length, bytes, length, 0, 0)
    if result == 0
      count = length.unpack1("Q")
      abort if count > capacity || count % row_size != 0
      break bytes.byteslice(0, count)
    end
    abort unless Fiddle.last_error == Errno::ENOMEM::Errno && capacity < 8 * 1024 * 1024
    capacity *= 2
  end
}
decode = ->(bytes) {
  pid = bytes.byteslice(40, 4).unpack1("L")
  parent, group = bytes.byteslice(560, 8).unpack("L2")
  { pid: pid, parent: parent, group: group, live: bytes.getbyte(36) != 5,
    start: bytes.byteslice(0, 12).unpack("QL"), uids: [420, 392, 396].map { |offset| bytes.byteslice(offset, 4).unpack1("L") },
    traced: (bytes.byteslice(32, 4).unpack1("L") & 0x800) != 0 }
}
read_info = ->(pid, flavor, size) {
  bytes = "\0" * size
  Fiddle.last_error = 0
  result = info.call(pid, flavor, 1, bytes, size)
  next bytes if result == size
  raise Errno::ESRCH if result == 0 && Fiddle.last_error == Errno::ESRCH::Errno
  raise "process identity unavailable"
}
read_full = ->(pid) {
  bytes = read_info.call(pid, 18, 192)
  status = bytes.byteslice(4, 4).unpack1("L")
  reported, parent = bytes.byteslice(12, 8).unpack("L2")
  unique, ancestor = bytes.byteslice(152, 16).unpack("Q2")
  parent_version = bytes.byteslice(172, 4).unpack1("L")
  raise "invalid process identity" unless pid == reported && unique > 0
  { pid: pid, parent: parent, group: bytes.byteslice(100, 4).unpack1("L"), live: status != 5,
    start: bytes.byteslice(120, 16).unpack("Q2"), unique: unique, ancestor: ancestor, parent_version: parent_version,
    uids: [20, 28, 36].map { |offset| bytes.byteslice(offset, 4).unpack1("L") } }
}
present = ->(row, session, foreign, live) {
  puts [row[:pid], row[:unique], row[:ancestor], row[:group], live ? 1 : 0, row[:parent], session, foreign ? 1 : 0].join(" ")
}

unless ARGV.empty?
  pid = Integer(ARGV.fetch(0))
  begin
    row = read_full.call(pid)
    session = row[:live] ? Process.getsid(pid) : 0
    raise "process identity changed" unless row == read_full.call(pid)
    present.call(row, session, false, row[:live])
  rescue Errno::ESRCH
    begin
      Process.kill(0, pid)
      abort
    rescue Errno::ESRCH
    end
  end
  exit
end

bytes = kernel_rows.call([1, 14, 0], 1024 * 1024)
table = (0...bytes.bytesize).step(row_size).map { |offset| decode.call(bytes.byteslice(offset, row_size)) }
probe = table.find { |row| row[:pid] == Process.pid }
self_info = read_full.call(Process.pid)
abort unless probe && probe[:parent] == Process.ppid && probe[:group] == Process.getpgrp &&
  probe[:uids] == self_info[:uids] && probe[:uids].take(2) == [Process.euid, Process.uid] &&
  probe[:start] == self_info[:start]
init = read_info.call(1, 17, 56)
init_unique = init.byteslice(16, 8).unpack1("Q")
init_version = init.byteslice(32, 4).unpack1("L")

table.each do |row|
  pid = row[:pid]
  next if pid == 0 || pid == Process.pid
  foreign = Process.uid != 0 && Process.uid == Process.euid && !row[:uids].include?(Process.uid)
  current = nil
  birth = nil
  begin
    if row[:uids][0] == Process.euid
      current = read_full.call(pid)
      session = current[:live] ? Process.getsid(pid) : 0
      raise "process identity changed" unless current == read_full.call(pid)
    else
      birth = read_info.call(pid, 17, 56)
      current_bytes = kernel_rows.call([1, 14, 1, pid], row_size)
      raise Errno::ESRCH if current_bytes.empty?
      raise "invalid process table row" unless current_bytes.bytesize == row_size
      current = decode.call(current_bytes)
      session = current[:live] ? Process.getsid(pid) : 0
      unique, ancestor = birth.byteslice(16, 16).unpack("Q2")
      raise "process identity changed" unless unique > 0 &&
        birth.byteslice(16, 24) == read_info.call(pid, 17, 56).byteslice(16, 24)
      current = current.merge(unique: unique, ancestor: ancestor, parent_version: birth.byteslice(36, 4).unpack1("L"))
    end
    raise "process topology changed" unless [:pid, :start, :parent, :group, :uids].all? { |key| row[key] == current[key] }
    if current[:ancestor] == init_unique && current[:parent_version] != init_version
      current[:ancestor] = 0
    end
    present.call(current, session, foreign, row[:live] || current[:live])
  rescue Errno::ESRCH
    if current ? current[:start] == row[:start] : birth.nil?
      puts ["gone", pid, row[:group], row[:live] ? 1 : 0, row[:traced] ? 0 : row[:parent], *row[:start]].join(" ")
    else
      puts "?"
    end
  rescue StandardError
    puts "?"
  end
end
`;

export function darwinRows(pid: number, remainingMs?: number): ProcessRow[];
export function darwinRows(pid?: undefined, remainingMs?: number): (ProcessRow | undefined)[];
export function darwinRows(pid?: number, remainingMs = 1_000): (ProcessRow | undefined)[] {
  const timeout = Math.min(1_000, Math.floor(remainingMs));
  if (timeout <= 0) throw new Error("Review process census unavailable");
  let output: string;
  try {
    const target = pid === undefined ? [] : [String(pid)];
    output = execFileSync("/usr/bin/ruby", ["--disable-gems", "-rfiddle", "-e", darwinProbe, ...target], {
      encoding: "utf8", env: {}, stdio: ["ignore", "pipe", "ignore"], timeout, killSignal: "SIGKILL", windowsHide: true,
    }).trim();
  } catch { throw new Error("Review process census unavailable"); }
  const rows = output ? output.split("\n").map(line => {
    if (line === "?") return undefined;
    const gone = /^gone (\d+) (\d+) ([01]) (\d+) (\d+) (\d+)$/u.exec(line);
    if (gone) return { pid: Number(gone[1]), birth: `table:${gone[1]}:${gone[5]}:${gone[6]}`, parent: "",
      group: Number(gone[2]), live: gone[3] === "1", parentPid: Number(gone[4]), vanished: true };
    const fields = /^(\d+) (\d+) (\d+) (\d+) ([01]) (\d+) (\d+) ([01])$/u.exec(line);
    if (!fields) throw new Error("Review process identity unavailable");
    return { pid: Number(fields[1]), birth: `darwin:${fields[2]}`, parent: fields[3] === "0" ? "" : `darwin:${fields[3]}`, group: Number(fields[4]),
      live: fields[5] === "1", parentPid: Number(fields[6]), session: Number(fields[7]), foreign: fields[8] === "1" };
  }) : [];
  const parents = new Map(rows.flatMap(row => row && !row.vanished ? [[row.pid, row.birth] as const] : []));
  return rows.map(row => row?.vanished ? { ...row, parent: parents.get(row.parentPid) ?? "" } : row);
}
