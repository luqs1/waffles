// The move from the product's old name, for this Windows user. The node does
// the same at its start (node/src/rename-migrate.ts), but a running program
// holds its folder on Windows, so the move happens here: in the installer,
// after it has stopped every copy, and never anywhere else.
//
//   %USERPROFILE%\.yapping            → %USERPROFILE%\.waffles (the old path left as a junction to it)
//   HKCU\…\Run value "yapping"        → removed; `waffles service install` writes "waffles"
//   bin\yap.exe, yapd.exe, waffles.cmd → removed; the installer puts waffles.exe there
//   %LOCALAPPDATA%\yapping (WebView2)  → %LOCALAPPDATA%\waffles
//
// Move, never copy; never delete data. If the move fails the old folder is
// used as it is and the reason is logged. Both folders there: neither is touched.

using System;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32;

static class WafflesRename {
  static string Profile => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
  public static string NewHome => Path.Combine(Profile, ".waffles");
  public static string OldHome => Path.Combine(Profile, ".yapping");
  public const string OldRunValue = "yapping";
  public static readonly string[] OldPrograms = { "yap.exe", "yapd.exe", "waffles.cmd" };

  static bool RealDir(string p) {
    try { return Directory.Exists(p) && (File.GetAttributes(p) & FileAttributes.ReparsePoint) == 0; } catch { return false; }
  }
  static bool SignedIn(string home) => File.Exists(Path.Combine(home, "config.json"));

  // The default home, without moving anything (the tray app).
  public static string Resolve() {
    if (RealDir(OldHome) && Directory.Exists(NewHome)) return SignedIn(OldHome) && !SignedIn(NewHome) ? OldHome : NewHome;
    if (Directory.Exists(NewHome)) return NewHome;
    if (RealDir(OldHome)) return OldHome;
    return NewHome;
  }

  // Move the old home, once. Returns the home to use.
  public static string Migrate(Action<string> log) {
    if (!RealDir(OldHome)) { MoveLocalData(log); return NewHome; }
    if (Directory.Exists(NewHome)) {
      var use = Resolve();
      log($"rename: both {OldHome} and {NewHome} exist; using {use} and leaving both as they are");
      return use;
    }
    // Stop the copy that runs from the old folder (it holds it), as the old program knows how.
    var oldExe = Path.Combine(OldHome, "bin", "yap.exe");
    if (File.Exists(oldExe)) Run(oldExe, "service stop", OldHome, log);
    try {
      Directory.Move(OldHome, NewHome);
    } catch (Exception x) {
      log($"rename: couldn't move {OldHome} to {NewHome} ({x.Message}); using {OldHome} for now");
      return OldHome;
    }
    log($"rename: moved {OldHome} to {NewHome}");
    // The old path, as a junction to the new folder, for whatever still names it.
    if (Run("cmd.exe", $"/c mklink /J \"{OldHome}\" \"{NewHome}\"", NewHome, log) == 0) log($"rename: {OldHome} now points to {NewHome}");
    try {
      using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true)) k?.DeleteValue(OldRunValue, false);
    } catch (Exception x) { log("rename: login entry: " + x.Message); }
    foreach (var n in OldPrograms) {
      var p = Path.Combine(NewHome, "bin", n);
      try { if (File.Exists(p)) File.Delete(p); } catch (Exception x) { log($"rename: {p}: {x.Message}"); }
    }
    MoveLocalData(log);
    return NewHome;
  }

  // The window's WebView2 data folder.
  public static void MoveLocalData(Action<string> log) {
    var la = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    string o = Path.Combine(la, "yapping"), n = Path.Combine(la, "waffles");
    if (!Directory.Exists(o) || Directory.Exists(n)) return;
    try { Directory.Move(o, n); } catch (Exception x) { log?.Invoke($"rename: {o}: {x.Message}"); }
  }

  // Does a command line (an agent's MCP entry, PATH) still name the old place or program?
  public static bool NamesOld(string s) =>
    s != null && (s.IndexOf(@"\.yapping\", StringComparison.OrdinalIgnoreCase) >= 0 || s.IndexOf("yap.exe", StringComparison.OrdinalIgnoreCase) >= 0);
  public static bool IsOldBin(string dir) =>
    string.Equals(dir.TrimEnd('\\'), Path.Combine(OldHome, "bin"), StringComparison.OrdinalIgnoreCase);

  static int Run(string exe, string args, string home, Action<string> log) {
    try {
      var psi = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
      psi.EnvironmentVariables["WAFFLES_HOME"] = home;
      var p = Process.Start(psi);
      var o = p.StandardOutput.ReadToEndAsync(); var e = p.StandardError.ReadToEndAsync();
      if (!p.WaitForExit(60000)) { log($"{Path.GetFileName(exe)} {args}: still running"); return -1; }
      return p.ExitCode;
    } catch (Exception x) { log($"{exe} {args}: {x.Message}"); return -1; }
  }
}
