public static class ReceiptReadFault {
  public static string Mode;
  public static int Reads, Error;
  public static long Advance, Until;
  public static System.Diagnostics.Process Guardian;
  public static string Read(string path) {
    string receipt = System.IO.File.ReadAllText(path);
    if (Guardian == null) { Guardian = System.Diagnostics.Process.GetProcessById(int.Parse(receipt.Split(':')[0])); IntPtr identity = Guardian.Handle; }
    if (++Reads != 1) return receipt;
    if (Mode == "malformed") return "invalid receipt";
    if (Mode == "io") throw new System.IO.IOException("other read failure", unchecked((int)0x80070021));
    if (Mode == "denied") throw new UnauthorizedAccessException("access denied");
    if (Mode == "dead") { Guardian.Kill(); Guardian.WaitForExit(); }
    if (Mode == "expired") Advance = Until - CairnAtomicGuardian.Now;
    using (var held = new System.IO.FileStream(path, System.IO.FileMode.Open, System.IO.FileAccess.ReadWrite, System.IO.FileShare.None)) {
      try { return System.IO.File.ReadAllText(path); }
      catch (System.IO.IOException failure) { Error = failure.HResult; throw; }
    }
  }
}
