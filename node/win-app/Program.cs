// WafflesApp.exe (was yapping.exe): the Windows tray app (node/win-app). What the Mac app is on a
// Mac, smaller:
//
//   - Runs the node. Starts `yap.exe daemon` (beside this exe) as its child,
//     window hidden, output appended to daemon.log; starts it again if it
//     stops (2 s, doubling to 30 s); stops it on Quit. A node for the same
//     YAP_HOME that it didn't start is left alone.
//   - A tray icon: who is signed in, connected or not, what WhatsApp is doing
//     (on Windows: activity only, no message text); Open Waffles, Start at
//     login, Quit.
//   - A window: the node's own page (http://127.0.0.1:<port>/) in WebView2.
//     Links elsewhere open in the browser. Closing it leaves the tray icon.
//
// Started at login by the Run entry `yap service install` writes when this
// exe sits beside yap.exe: `WafflesApp.exe --background` (no window at first).
// One app per YAP_HOME: opening it again shows the first one's window.

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;

namespace Yapping {
  static class Config {
    public static readonly string Home = Path.GetFullPath(Environment.GetEnvironmentVariable("YAP_HOME") is string h && h.Length > 0 ? h : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".yapping")).TrimEnd('\\');
    // The same id the node puts in /health (paths.ts homeId: sha256 of the path, 12 hex).
    public static readonly string HomeId = Hex(SHA256.Create().ComputeHash(Encoding.UTF8.GetBytes(Home))).Substring(0, 12);
    public static readonly string Dir = AppDomain.CurrentDomain.BaseDirectory;
    public static readonly string Yap = Path.Combine(Dir, "yap.exe");
    public static int DefaultPort => int.TryParse(Environment.GetEnvironmentVariable("YAP_PORT"), out var p) ? p : 7790;
    static string Hex(byte[] b) { var s = new StringBuilder(); foreach (var x in b) s.Append(x.ToString("x2")); return s.ToString(); }
  }

  sealed class Health { public bool Ok, Connected, SignedIn; public string Version = "", Base = ""; }

  // The node's local API (node/src/api.ts).
  sealed class LocalApi {
    readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(4) };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    public dynamic Read(string file) { try { return json.DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, file))); } catch { return null; } }
    public int? NodePid { get { try { return Convert.ToInt32(Read("api.json")["pid"]); } catch { return null; } } }
    public async Task<Health> HealthAsync() {
      var ports = new System.Collections.Generic.List<int>();
      try { ports.Add(Convert.ToInt32(Read("api.json")["port"])); } catch { }
      if (!ports.Contains(Config.DefaultPort)) ports.Add(Config.DefaultPort);
      foreach (var port in ports) {
        var b = $"http://127.0.0.1:{port}";
        try {
          var j = json.DeserializeObject(await http.GetStringAsync(b + "/health").ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
          if (j == null || !(j.TryGetValue("app", out var a) && (a as string == "yapping" || a as string == "waffles")) || (j.TryGetValue("home", out var hm) ? hm as string : null) != Config.HomeId) continue;
          return new Health { Ok = j.TryGetValue("ok", out var ok) && ok is bool o && o, Connected = j.TryGetValue("connected", out var c) && c is bool cc && cc, SignedIn = j.TryGetValue("signedIn", out var s) && s is bool ss && ss, Version = j.TryGetValue("version", out var v) ? v as string ?? "" : "", Base = b };
        } catch { }
      }
      return null;
    }
    public async Task<dynamic> RpcAsync(string baseUrl, string method, object prms = null) {
      string token = "";
      try { token = File.ReadAllText(Path.Combine(Config.Home, "local-token")).Trim(); } catch { }
      var req = new HttpRequestMessage(HttpMethod.Post, baseUrl + "/rpc") { Content = new StringContent(json.Serialize(new { method, @params = prms ?? new { } }), Encoding.UTF8, "application/json") };
      req.Headers.Add("x-yap-token", token);
      var res = await http.SendAsync(req).ConfigureAwait(false);
      var j = json.DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
      return j != null && j.TryGetValue("result", out var r) ? r : null;
    }
  }

  // `yap daemon` as our child, kept running.
  sealed class Node {
    Process proc;
    int backoff = 2000;
    bool stopping;
    public bool Ours => proc != null && !proc.HasExited;
    public string Note = "";
    public void Start(Func<bool> someoneElse) {
      if (stopping || Ours) return;
      if (someoneElse()) { Note = "A Waffles node this app didn't start is running for this folder."; return; }
      if (!File.Exists(Config.Yap)) { Note = $"yap.exe is missing from {Config.Dir}. Run the installer again."; return; }
      Directory.CreateDirectory(Config.Home);
      var log = Path.Combine(Config.Home, "daemon.log");
      var psi = new ProcessStartInfo(Config.Yap, "daemon") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = Config.Home };
      // The settings `yap service install` was run with (YAP_SERVER and the like), as the supervisor uses them.
      try {
        if (new JavaScriptSerializer().DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, "service.json"))) is System.Collections.Generic.Dictionary<string, object> sj
            && sj.TryGetValue("env", out var envObj) && envObj is System.Collections.Generic.Dictionary<string, object> env)
          foreach (var kv in env) if (kv.Value is string v) psi.EnvironmentVariables[kv.Key] = v;
      } catch { }
      psi.EnvironmentVariables["YAP_HOME"] = Config.Home;
      psi.EnvironmentVariables["YAP_APP"] = "windows";
      psi.StandardOutputEncoding = Encoding.UTF8;
      psi.StandardErrorEncoding = Encoding.UTF8;
      try {
        var p = Process.Start(psi);
        var w = TextWriter.Synchronized(new StreamWriter(new FileStream(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) { AutoFlush = true });
        p.OutputDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch { } };
        p.ErrorDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch { } };
        p.BeginOutputReadLine(); p.BeginErrorReadLine();
        p.EnableRaisingEvents = true;
        var started = DateTime.UtcNow;
        p.Exited += (s, e) => {
          try { w.Dispose(); } catch { }
          if (stopping) return;
          // A long run resets the wait; one that stops at once waits longer each time.
          backoff = (DateTime.UtcNow - started).TotalSeconds > 60 ? 2000 : Math.Min(backoff * 2, 30000);
          new Thread(() => { Thread.Sleep(backoff); Start(someoneElse); }) { IsBackground = true }.Start();
        };
        proc = p;
        Note = "";
      } catch (Exception ex) { Note = "Couldn't start the node: " + ex.Message; }
    }
    public void Stop() {
      stopping = true;
      try { if (Ours) { proc.Kill(); proc.WaitForExit(5000); } } catch { }
    }
  }

  sealed class MainWindow : Form {
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
    string loaded = "";
    public MainWindow() {
      Text = "Waffles";
      Icon = App.MakeIcon(32);
      ClientSize = new Size(1100, 760);
      MinimumSize = new Size(560, 420);
      StartPosition = FormStartPosition.CenterScreen;
      Controls.Add(web);
      FormClosing += (s, e) => { if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
    }
    public async Task ShowPage(string baseUrl) {
      if (!Visible) Show();
      if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
      // Started hidden (the Run entry, or `yap service install`, which starts us with no window):
      // Windows applies that "hidden" to this process's first ShowWindow, so Show() above can leave
      // the window invisible while WinForms thinks it is visible. Say it again, natively.
      ShowWindow(Handle, 5 /* SW_SHOW */);
      SetForegroundWindow(Handle);
      Activate();
      if (web.CoreWebView2 == null) {
        // The browser's own data lives with yapping's, not beside the exe.
        var env = await Microsoft.Web.WebView2.Core.CoreWebView2Environment.CreateAsync(null, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "yapping", "WebView2"));
        await web.EnsureCoreWebView2Async(env);
        // Anything that isn't the node's page opens in the browser.
        web.CoreWebView2.NewWindowRequested += (s, e) => { e.Handled = true; App.OpenInBrowser(e.Uri); };
        web.CoreWebView2.NavigationStarting += (s, e) => { if (!e.Uri.StartsWith(loaded)) { e.Cancel = true; App.OpenInBrowser(e.Uri); } };
      }
      // YAP_WINDOW_URL: another page in the same window, for checks (docs/windows.md: reading WebView2's files while it runs).
      var page = Environment.GetEnvironmentVariable("YAP_WINDOW_URL") is string u && u.Length > 0 ? u : baseUrl != null ? baseUrl + "/" : null;
      if (page != null && loaded != page) { loaded = page; web.CoreWebView2.Navigate(loaded); }
    }
  }

  sealed class App : ApplicationContext {
    readonly NotifyIcon tray = new NotifyIcon();
    readonly LocalApi api = new LocalApi();
    readonly Node node = new Node();
    readonly ToolStripMenuItem who = new ToolStripMenuItem { Enabled = false };
    readonly ToolStripMenuItem conn = new ToolStripMenuItem { Enabled = false };
    readonly ToolStripMenuItem wa = new ToolStripMenuItem { Enabled = false };
    readonly ToolStripMenuItem login = new ToolStripMenuItem("Start at login");
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 5000 };
    MainWindow window;
    Health last;

    public App(bool background, EventWaitHandle show) {
      tray.Icon = MakeIcon(16);
      tray.Text = "Waffles";
      var menu = new ContextMenuStrip();
      menu.Items.Add(who); menu.Items.Add(conn); menu.Items.Add(wa);
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("Open Waffles", null, (s, e) => OpenWindow());
      login.Click += (s, e) => ToggleLogin();
      menu.Items.Add(login);
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("Quit Waffles", null, (s, e) => Quit());
      menu.Opening += (s, e) => login.Checked = StartsAtLogin();
      tray.ContextMenuStrip = menu;
      tray.DoubleClick += (s, e) => OpenWindow();
      tray.Visible = true;
      who.Text = "Starting…";
      node.Start(SomeoneElsesNode);
      timer.Tick += async (s, e) => await Refresh();
      timer.Start();
      // Another copy was opened: show our window.
      var ctx = SynchronizationContext.Current;
      new Thread(() => { while (show.WaitOne()) ctx.Post(_ => OpenWindow(), null); }) { IsBackground = true }.Start();
      if (!background) OpenWindow();
      _ = Refresh();
    }

    bool SomeoneElsesNode() {
      var pid = api.NodePid;
      if (pid == null) return false;
      try { var p = Process.GetProcessById(pid.Value); return !p.HasExited && api.HealthAsync().GetAwaiter().GetResult() != null; } catch { return false; }
    }

    async Task Refresh() {
      var h = await api.HealthAsync();
      last = h;
      if (h == null) { who.Text = node.Note.Length > 0 ? node.Note : "Starting the node…"; conn.Text = ""; wa.Text = ""; return; }
      who.Text = h.SignedIn ? "Signed in" : "Not signed in: open Waffles to sign in";
      conn.Text = h.Connected ? "Connected" : "Not connected to the server yet";
      try {
        var s = await api.RpcAsync(h.Base, "bridge", new { op = "status", network = "whatsapp" });
        string st = s?["status"] as string;
        if (st == "linked") {
          var imp = s["importing"] as System.Collections.Generic.Dictionary<string, object>;
          SayActivityOnlyOnce();
          wa.Text = imp != null ? $"WhatsApp: bringing in history, {imp["done"]} of {imp["total"]}" : (s.ContainsKey("activityOnly") && Equals(s["activityOnly"], true)) ? "WhatsApp: activity only (who and when, not the words)" : "WhatsApp: connected";
        } else wa.Text = "WhatsApp: not connected (on Windows: activity only)";
      } catch { wa.Text = ""; }
      tray.Text = h.Connected ? "Waffles: connected" : "Waffles";
    }

    async void OpenWindow() {
      if (window == null || window.IsDisposed) window = new MainWindow();
      var h = last ?? await api.HealthAsync();
      try { await window.ShowPage(h?.Base); } catch (Exception ex) { MessageBox.Show("Waffles can't show its window: " + ex.Message + "\n\nThe WebView2 Runtime may be missing: https://go.microsoft.com/fwlink/p/?LinkId=2124703", "Waffles"); }
      if (h == null) { await Task.Delay(1500); var again = await api.HealthAsync(); if (again != null) await window.ShowPage(again.Base); }
    }

    // `yap service install|uninstall`, quietly: it writes or removes the Run entry and leaves what runs alone.
    static bool StartsAtLogin() => Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run")?.GetValue(RunName()) != null;
    static string RunName() => string.Equals(Config.Home, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".yapping"), StringComparison.OrdinalIgnoreCase) ? "yapping" : "yapping-" + Config.HomeId;
    void ToggleLogin() {
      var psi = new ProcessStartInfo(Config.Yap, StartsAtLogin() ? "service uninstall" : "service install") { UseShellExecute = false, CreateNoWindow = true };
      psi.EnvironmentVariables["YAP_HOME"] = Config.Home;
      psi.EnvironmentVariables["YAP_SERVICE_QUIET"] = "1";
      try { Process.Start(psi).WaitForExit(15000); } catch { }
    }

    void Quit() {
      timer.Stop();
      node.Stop();
      tray.Visible = false;
      ExitThread();
    }

    public static void OpenInBrowser(string url) { try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { } }

    // The icon: the "ff" mark (Waffles.ico, built by make-icon.swift, embedded in the exe).
    public static Icon MakeIcon(int px) {
      using (var st = typeof(App).Assembly.GetManifestResourceStream("Waffles.ico")) return new Icon(st, px, px);
    }

    // Windows' WhatsApp keeps message text encrypted, so Waffles sees who wrote and when, not the words. Said once, plainly.
    public void SayActivityOnlyOnce() {
      var flag = Path.Combine(Config.Home, "win-activity-only-told");
      if (File.Exists(flag)) return;
      try { File.WriteAllText(flag, DateTime.UtcNow.ToString("o")); } catch { }
      tray.ShowBalloonTip(10000, "WhatsApp on Windows: activity only", "Waffles can see who wrote and when in your WhatsApp chats on this PC, not what they said: WhatsApp for Windows keeps the words encrypted. On a Mac, Waffles reads the words too.", ToolTipIcon.Info);
    }

    [STAThread]
    static void Main(string[] args) {
      bool background = Array.IndexOf(args, "--background") >= 0;
      using (var mutex = new Mutex(true, "Local\\yapping-" + Config.HomeId, out bool first))
      using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\yapping-show-" + Config.HomeId)) {
        if (!first) { show.Set(); return; }
        // `yap service uninstall` and the installer find us here (node/src/service.ts appFile).
        try { Directory.CreateDirectory(Config.Home); File.WriteAllText(Path.Combine(Config.Home, "app.json"), $"{{\"pid\":{Process.GetCurrentProcess().Id}}}"); } catch { }
        // WebView2's loader, where the build puts it.
        var loader = Path.Combine(Config.Dir, "runtimes", "win-x64", "native");
        if (Directory.Exists(loader)) Microsoft.Web.WebView2.Core.CoreWebView2Environment.SetLoaderDllFolderPath(loader);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new App(background, show));
      }
    }
  }
}
