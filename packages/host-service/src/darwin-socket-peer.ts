const socketPeer = String.raw`
  peer = socket.getsockopt(0, 2).int
  uid = socket.getpeereid[0]
`;

export const DARWIN_CONNECTED_PEER = String.raw`
require "json"
socket = Socket.for_fd(0)
${socketPeer}
api = Fiddle.dlopen("/usr/lib/libproc.dylib")
int, ptr = Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP
pid_path = Fiddle::Function.new(api["proc_pidpath"], [int, ptr, int], int)
path = "\0" * 1024
size = pid_path.call(peer, path, path.bytesize)
puts JSON.generate(pid: peer, uid: uid, executable: size > 0 ? path.byteslice(0, size).delete("\0") : "")
`;

// Watch the containing directory because a socket pathname can be rebound and restored during a probe.
export const DARWIN_SOCKET_PEER_PROBE = String.raw`
path = ARGV.fetch(0)
api = Fiddle.dlopen("/usr/lib/libSystem.B.dylib")
int, ptr = Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP
kqueue = Fiddle::Function.new(api["kqueue"], [], int)
kevent = Fiddle::Function.new(api["kevent"], [int, ptr, int, ptr, int, ptr], int)
fchdir = Fiddle::Function.new(api["fchdir"], [int], int)
identity_fields = %i[dev ino uid mode ctime]
entry_identity = ->(info) { identity_fields.map { |field| info.public_send(field) } }

parent = File.dirname(path)
entry = File.basename(path)
File.open(parent, File::RDONLY | File::NOFOLLOW | File::NONBLOCK) do |directory|
  abort unless directory.stat.directory? && fchdir.call(directory.fileno) == 0
  queue = kqueue.call
  abort if queue < 0
  begin
    # EVFILT_VNODE, EV_ADD | EV_CLEAR, and directory change flags.
    registration = [directory.fileno, -4, 0x21, 0x6b, 0, 0].pack("QsSLqQ")
    no_wait = [0, 0].pack("q2")
    abort unless kevent.call(queue, registration, 1, 0, 0, no_wait) == 0
    before = File.lstat(entry)
    abort unless before.socket?
    Socket.unix(entry) do |socket|
      ${socketPeer}
      after = File.lstat(entry)
      abort unless entry_identity.call(before) == entry_identity.call(after)
      abort unless entry_identity.call(directory.stat) == entry_identity.call(File.stat(parent))
      event = "\0" * 32
      abort unless kevent.call(queue, 0, 0, event, 1, no_wait) == 0
      puts [peer, uid, *entry_identity.call(before).first(2)].join(" ")
    end
  ensure
    IO.for_fd(queue).close
  end
end
`;
