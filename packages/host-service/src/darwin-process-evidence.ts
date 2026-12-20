const processProbe = String.raw`
api = Fiddle.dlopen("/usr/lib/libproc.dylib")
int, ptr = Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP
info = Fiddle::Function.new(api["proc_pidinfo"], [int, int, Fiddle::TYPE_LONG_LONG, ptr, int], int)
pid = Integer(ARGV.fetch(0))
bsd_info = -> {
  # PROC_PIDTBSDINFO gives the process birth to the microsecond.
  bytes = "\0" * 136
  abort unless info.call(pid, 3, 0, bytes, bytes.bytesize) == bytes.bytesize
  status, _, reported, _, uid = bytes.byteslice(4, 20).unpack("L5")
  abort unless pid == reported
  [status, reported, uid, *bytes.byteslice(120, 16).unpack("Q2")]
}
initial = bsd_info.call
observations = []
read_path = -> {
  path = Fiddle::Function.new(api["proc_pidpath"], [int, ptr, int], int)
  name = "\0" * 4096
  length = path.call(pid, name, name.bytesize)
  name.byteslice(0, length).delete_suffix("\0") if length > 0
}
read_arguments = -> {
  sysctl = Fiddle::Function.new(Fiddle.dlopen("/usr/lib/libSystem.B.dylib")["sysctl"],
    [ptr, int, ptr, ptr, ptr, Fiddle::TYPE_SIZE_T], int)
  capacity = 1_048_576
  data = Fiddle::Pointer.malloc(capacity, Fiddle::RUBY_FREE)
  begin
    size = [capacity].pack("Q")
    abort unless sysctl.call([1, 49, pid].pack("i*"), 3, data, size, 0, 0) == 0
    available = size.unpack1("Q")
    count = data[0, 4].unpack1("i")
    abort unless available >= 8 && available < capacity && (1..16384).cover?(count)
    offset = 4
    # The kernel returns argv followed by env. Stop at argc and never decode the environment.
    while offset < available && data[offset] != 0
      offset += 1
    end
    executable = data[4, offset - 4].force_encoding("UTF-8")
    abort unless executable.valid_encoding?
    # XNU aligns the executable string to the target's 64-bit pointer size.
    start_of_argv = 4 + ((offset - 4 + 8) & ~7)
    abort unless start_of_argv < available && data[offset, start_of_argv - offset] == "\0" * (start_of_argv - offset)
    offset = start_of_argv
    abort if data[offset] == 0
    arguments = Array.new(count) do
      start = offset
      while offset < available && data[offset] != 0
        offset += 1
      end
      abort if offset == available
      value = data[start, offset - start].force_encoding("UTF-8")
      abort unless value.valid_encoding?
      offset += 1
      value
    end
    [executable, arguments]
  ensure
    data[0, capacity] = "\0" * capacity
  end
}
if ARGV[1] != "birth"
  path = read_path.call
  captured = read_arguments.call if ARGV[1] == "argv" || path.nil?
  executable = path || captured.first
  abort unless executable.start_with?("/")
  observations << executable
  observations << JSON.generate(captured.last) if ARGV[1] == "argv"
  abort if observations.first != (read_path.call || read_arguments.call.first)
end
current = bsd_info.call
abort unless initial.drop(1) == current.drop(1) && (initial.first == 5) == (current.first == 5)
puts initial.join(" "), *observations
`;

export function darwinProcessProbeArguments(pid: number, observation: "birth" | "program" | "argv" = "birth"): readonly string[] {
  return ["--disable-gems", "-rfiddle", "-rjson", "-e", processProbe, String(pid), observation];
}

export function parseDarwinProcessProbe(stdout: string) {
  const [identity, program, vector, extra] = stdout.replace(/\n$/u, "").split("\n");
  const fields = /^([1-5]) ([1-9]\d*) (\d+) ([1-9]\d*) (\d{1,6})$/u.exec(identity ?? "");
  if (fields === null || extra !== undefined || (program !== undefined && !program.startsWith("/"))) return undefined;
  const [, state, pid, uid, seconds, microseconds] = fields;
  if (![pid, uid, seconds].every(value => Number.isSafeInteger(Number(value)))) return undefined;
  const instant = new Date(Number(seconds) * 1000);
  if (!Number.isFinite(instant.getTime())) return undefined;
  const argv = parseArguments(vector);
  if (vector !== undefined && argv === undefined) return undefined;
  return {
    pid: Number(pid), uid: Number(uid), dead: state === "5", program, argv,
    birth: `darwin:${seconds}:${microseconds}` as const,
    startedAt: instant.toISOString().slice(0, -5) + "." + microseconds!.padStart(6, "0") + "Z",
  };
}

function parseArguments(vector: string | undefined): string[] | undefined {
  if (vector === undefined) return undefined;
  try {
    const args: unknown = JSON.parse(vector);
    return Array.isArray(args) && args.every(arg => typeof arg === "string") && args[0] ? args : undefined;
  } catch { return undefined; }
}
