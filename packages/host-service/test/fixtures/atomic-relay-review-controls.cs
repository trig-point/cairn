public static class AtomicRelayReviewControls {
  public static bool StepLaunch, LaunchPending;
  public static long Bootstrap;
  public static long Ceiling;
  public static CairnFrame.Item Launch(CairnFrame.Reader reader, bool bounded, long until) {
    if (StepLaunch) { LaunchPending = true; CairnAtomicSession.LaunchReadChanged(); until = CairnAtomicGuardian.Now; }
    return bounded ? CairnAtomicSession.ReadBefore(reader, until) : reader.Read();
  }
  sealed class Duplex : System.IO.Stream {
    readonly System.IO.MemoryStream input;
    public readonly System.Threading.ManualResetEvent Release = new System.Threading.ManualResetEvent(false);
    readonly bool block;
    public Duplex(byte[] bytes, bool block) { input = new System.IO.MemoryStream(bytes); this.block = block; }
    public override int Read(byte[] bytes, int offset, int count) { int got = input.Read(bytes, offset, count); if (got == 0 && block) { Release.WaitOne(); throw new System.IO.IOException("owner control fault"); } return got; }
    public override void Write(byte[] bytes, int offset, int count) { }
    public override void Flush() { }
    public override bool CanRead { get { return true; } } public override bool CanWrite { get { return true; } } public override bool CanSeek { get { return false; } }
    public override long Length { get { throw new System.NotSupportedException(); } } public override long Position { get { throw new System.NotSupportedException(); } set { throw new System.NotSupportedException(); } }
    public override long Seek(long offset, System.IO.SeekOrigin origin) { throw new System.NotSupportedException(); } public override void SetLength(long length) { throw new System.NotSupportedException(); }
    protected override void Dispose(bool disposing) { Release.Set(); input.Dispose(); base.Dispose(disposing); }
  }
  public static int Main(string command) {
    System.Console.WriteLine("IDENTITY pid=" + System.Diagnostics.Process.GetCurrentProcess().Id + ";birth=" + System.Diagnostics.Process.GetCurrentProcess().StartTime.ToFileTimeUtc());
    try {
      string run = System.Guid.NewGuid().ToString("D"); byte[] id = CairnFrame.RunBytes(run);
      using (var staged = CairnAtomicFiles.StagedRun.Begin(run, 1)) {
        try {
          var launch = new System.IO.MemoryStream(); CairnFrame.Write(launch, CairnFrame.Launch, id, 1, new byte[5]);
          using (var owner = new Duplex(launch.ToArray(), true)) using (var cancel = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.ManualReset)) {
            long now = CairnAtomicGuardian.Now, cutoff = now + (command == "short" ? 1000 : 180000), grace = command == "short" ? 2000 : 10000;
            var arms = new System.Collections.Generic.List<long>();
            using (var relay = new CairnAtomicStreams.OwnerRelay(owner, new CairnFrame.Reader(owner, id), id, 1, cutoff, grace, cutoff, delegate(long until) { lock (arms) arms.Add(until); }, staged, cancel)) {
              if (command == "short") {
                long armed = arms[arms.Count - 1]; System.Console.WriteLine("SHORT now=" + now + ";cutoff=" + cutoff + ";armed=" + armed + ";expected=" + (cutoff + grace));
                if (armed != cutoff + grace || CairnBudget.KillAt(armed, grace) <= now) return 1;
              } else if (command == "terminal") {
                var wire = new System.IO.MemoryStream(); CairnFrame.Write(wire, CairnFrame.Terminal, id, 1, new byte[17]);
                using (var supervisor = new Duplex(wire.ToArray(), false)) relay.Exchange(supervisor);
                int before; lock (arms) before = arms.Count;
                owner.Release.Set(); try { relay.ReadAck(CairnAtomicGuardian.Now + Ceiling); } catch (System.Exception) { }
                lock (arms) { System.Console.WriteLine("TERMINAL arms-before=" + before + ";arms-after=" + arms.Count); if (arms.Count != before) return 1; }
              } else throw new System.Exception("unknown relay control");
            }
          }
        } finally { staged.Remove(staged.Binding); }
      }
      return 0;
    } catch (System.Exception failure) { System.Console.Error.WriteLine(failure); return 1; }
  }
}
