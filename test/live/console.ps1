# Types into a console window, or reads what it shows, from outside. Usage: console.ps1 <pid> type <base64 of UTF-8> | read
param([int]$Target, [string]$Do, [string]$Text = '')
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Con {
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)] public struct Rec { [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public int Down; [FieldOffset(8)] public ushort Repeat; [FieldOffset(10)] public ushort Key; [FieldOffset(12)] public ushort Scan; [FieldOffset(14)] public char Char; [FieldOffset(16)] public uint State; }
  [StructLayout(LayoutKind.Sequential)] public struct Info { public short W, H, X, Y; public ushort Attr; public short L, T, R, B, MW, MH; }
  [DllImport("kernel32", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32", SetLastError = true)] static extern bool AttachConsole(int pid);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr p, uint c, uint f, IntPtr t);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WriteConsoleInputW(IntPtr h, Rec[] r, int n, out int w);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out Info i);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ReadConsoleOutputCharacterW(IntPtr h, StringBuilder b, int n, int at, out int r);
  static IntPtr Open(int pid, string name) { FreeConsole(); if (!AttachConsole(pid)) throw new Exception("no console: " + Marshal.GetLastWin32Error()); return CreateFileW(name, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); }
  public static void Type(int pid, string text) {
    IntPtr h = Open(pid, "CONIN$");
    foreach (char c in text) {
      // Right after other keys, Codex takes Enter for part of something pasted.
      if (c == '\r') System.Threading.Thread.Sleep(500);
      ushort key = c == '\r' ? (ushort)13 : c == '\x1b' ? (ushort)27 : c == '\x03' ? (ushort)67 : (ushort)0; uint state = c == '\x03' ? 8u : 0u; int w;
      foreach (int down in new[] { 1, 0 }) WriteConsoleInputW(h, new[] { new Rec { Type = 1, Down = down, Repeat = 1, Key = key, Char = c, State = state } }, 1, out w);
      System.Threading.Thread.Sleep(c == '\r' || c == '\x1b' ? 400 : 4);
    }
  }
  public static string Read(int pid) {
    IntPtr h = Open(pid, "CONOUT$"); Info i; GetConsoleScreenBufferInfo(h, out i); var all = new StringBuilder();
    for (int y = i.T; y <= i.B; y++) { var b = new StringBuilder(i.W + 1); int r; ReadConsoleOutputCharacterW(h, b, i.W, y << 16, out r); all.AppendLine(b.ToString().TrimEnd()); }
    return all.ToString();
  }
}
'@
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($Do -eq 'type') { [Con]::Type($Target, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Text))) }
else { $shown = [Con]::Read($Target); $out = [Console]::OpenStandardOutput(); $bytes = [Text.Encoding]::UTF8.GetBytes($shown); $out.Write($bytes, 0, $bytes.Length) }
