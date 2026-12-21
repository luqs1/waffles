using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Waffles {
  // A separate file from the updater's settings. Existing installations
  // stay opted out until someone explicitly saves a choice.
  static class SetupState {
    static readonly string Settings = Path.Combine(Config.Home, "share-usage");
    static readonly string Pending = Path.Combine(Config.Home, "connect-after-signin");
    static readonly HttpClient Client = new HttpClient(new HttpClientHandler { UseCookies = false });
    static readonly string Session = Guid.NewGuid().ToString();
    static readonly string OverlayFile = Path.Combine(Config.Home, "overlay.json");
    static Dictionary<string,object> ReadOverlay() => File.Exists(OverlayFile)
      ? new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(OverlayFile))
      : new Dictionary<string,object>();
    public static bool Overlay {
      get {
        try {
          var o = ReadOverlay();
          return o.TryGetValue("on", out var on) && Equals(on,true) &&
            !(o.TryGetValue("apps", out var a) && a is Dictionary<string,object> apps && apps.TryGetValue("whatsapp", out var wa) && Equals(wa,false));
        } catch { return false; }
      }
      set {
        var o = ReadOverlay();
        if (value) {
          o["on"] = true;
          if (o.TryGetValue("apps", out var a) && a is Dictionary<string,object> apps) apps["whatsapp"] = true;
        } else o["on"] = false;
        File.WriteAllText(OverlayFile, new JavaScriptSerializer().Serialize(o));
      }
    }
    public static bool First => Config.IsDefaultHome && !File.Exists(Settings) && !File.Exists(Path.Combine(Config.Home, "config.json"));
    public static bool Offer => File.Exists(Pending);
    public static void Dismiss() { try { File.Delete(Pending); } catch (IOException) { } }
    public static bool Sharing {
      get { try { return File.ReadAllText(Settings) == "on"; } catch { return false; } }
    }
    public static void Save(bool first, bool share) {
      if (first) File.WriteAllText(Pending, "");
      File.WriteAllText(Settings, share ? "on" : "off");
      if (first) { Capture("windows_setup_completed"); Capture("windows_app_started"); }
    }
    public static async void Capture(string name) {
      if (!Config.IsDefaultHome || !Sharing) return;
      try {
        // Only public ingestion credentials and fixed, non-content fields.
        var body = new JavaScriptSerializer().Serialize(new {
          api_key = "phc_WYptPe3ouS3hMDDMFp28qGbI9UcbyZOM6aO8IYMvVBn", @event = name, distinct_id = Session,
          properties = new Dictionary<string,object> {
            ["$process_person_profile"] = false, ["$geoip_disable"] = true,
            ["version"] = typeof(SetupState).Assembly.GetName().Version.ToString(3)
          }
        });
        using (var data = new StringContent(body, Encoding.UTF8, "application/json"))
        using (await Client.PostAsync("https://eu.i.posthog.com/i/v0/e/", data)) { }
      } catch { } // Offline setup still works.
    }
  }

  sealed class SetupWindow : Form {
    static readonly Color Midnight = Color.FromArgb(16,29,56);
    static readonly Color Oxblood = Color.FromArgb(115,22,21);
    readonly LocalApi api;
    readonly string endpoint;
    readonly Action finished;
    readonly bool first;

    public SetupWindow(LocalApi api, string endpoint, bool first, Action finished) {
      this.api = api; this.endpoint = endpoint; this.first = first; this.finished = finished;
      Font = new Font("Segoe UI", 10);
      AutoScaleMode = AutoScaleMode.Dpi;
      AutoScaleDimensions = new SizeF(96,96);
      ClientSize = new Size(540, 514);
      StartPosition = FormStartPosition.CenterScreen;
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = MinimizeBox = false;
      Icon = App.MakeIcon(32);
      BackColor = Color.White;
      ForeColor = Midnight;
      if (endpoint == null) Welcome(); else Sources();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    // Service installation launches the tray process hidden. Windows
    // overrides the first Show even if WinForms considers it visible.
    public void Present() {
      if (!Visible) Show();
      ShowWindow(Handle, 5);
      SetForegroundWindow(Handle);
      Activate();
    }

    Label Copy(string text, int y, int height, bool title = false) {
      var label = new Label { Text = text, Left = 34, Top = y, Width = 472, Height = height,
        ForeColor = title ? Oxblood : Midnight, UseMnemonic = false };
      if (title) label.Font = new Font("Georgia", 21);
      Controls.Add(label);
      return label;
    }
    Button ActionButton(string title, int x, int y, int width, Action handler, bool primary = false) {
      var b = new Button { Text = title, Left = x, Top = y, Width = width, Height = 38,
        FlatStyle = FlatStyle.Flat, BackColor = primary ? Midnight : Color.White,
        ForeColor = primary ? Color.White : Midnight, Cursor = Cursors.Hand };
      b.FlatAppearance.BorderColor = primary ? Midnight : Color.FromArgb(201,205,215);
      b.Click += (s,e) => handler();
      Controls.Add(b);
      return b;
    }
    void Welcome() {
      Text = first ? "Welcome to Waffles" : "Local capture and usage";
      Copy(Text, 30, 48, true);
      Copy("Slack, Discord and Microsoft Teams", 87, 27).Font = new Font(Font, FontStyle.Bold);
      Copy("Read messages cached by the desktop apps on this PC. Teams support is experimental.", 116, 54);
      Copy("WhatsApp • Partial", 181, 27).Font = new Font(Font, FontStyle.Bold);
      Copy("See who wrote, when and in which chat. Message text coming soon!", 211, 58);
      bool previous = SetupState.Overlay;
      var overlay = new CheckBox { Text = "Show agent activity alongside WhatsApp", Checked = previous,
        Left = 36, Top = 278, AutoSize = true };
      Controls.Add(overlay);
      var share = new CheckBox { Text = "Share usage data", Checked = first || SetupState.Sharing,
        Left = 36, Top = 325, AutoSize = true, Font = new Font(Font, FontStyle.Bold) };
      Controls.Add(share);
      Copy("Help us improve the product by sharing usage metadata.", 361, 51);
      ActionButton("Privacy policy", 34, 442, 129, () => App.OpenInBrowser("https://waffles.to/privacy"));
      ActionButton("Terms", 174, 442, 88, () => App.OpenInBrowser("https://waffles.to/terms"));
      AcceptButton = ActionButton(first ? "Continue" : "Save", 354, 442, 152, () => {
        try {
          if (overlay.Checked != previous) SetupState.Overlay = overlay.Checked;
          SetupState.Save(first, share.Checked);
          if (overlay.Checked != previous) SetupState.Capture("windows_overlay_toggled");
        }
        catch (Exception) { MessageBox.Show(this, "Could not save settings. Check folder permissions and available disk space."); return; }
        Close();
        finished();
      }, true);
    }

    void Sources() {
      Text = "Local capture";
      Copy("See conversations locally", 27, 48, true);
      Copy("WhatsApp activity syncs after sign-in. Open your other desktop apps, sign in and connect them here. Use + in Waffles to make changes.", 86, 70);
      int y = 163;
      foreach (var source in new[] { "slack", "discord", "teams", "whatsapp" }) {
        var title = source == "whatsapp" ? "WhatsApp" : source == "teams" ? "Microsoft Teams" : source == "slack" ? "Slack" : "Discord";
        var label = Copy(title, y, 24);
        label.Font = new Font(Font, FontStyle.Bold);
        label.Width = 300;
        var note = Copy(source == "whatsapp" ? "Partial • message text coming soon!" : source == "teams" ? "Cached messages • experimental" : "Cached messages", y + 24, 30);
        note.Width = 302;
        Button b = null;
        b = ActionButton("Checking…", 350, y + 3, 156, () => _ = Source(source, b, note, b.Text == "Connect"));
        _ = Source(source, b, note, false);
        y += 65;
      }
      ActionButton("Connect your AI →", 306, 442, 200, Agents, true);
    }

    async Task Source(string name, Button b, Label note, bool link) {
      b.Enabled = false;
      try {
        var r = await api.RpcAsync(endpoint, "bridge", new { op = link ? "link" : "status", network = name }) as Dictionary<string,object>;
        if (b.IsDisposed) return;
        if (r != null && r.TryGetValue("status", out var state) && Equals(state,"linked")) {
          b.Text = "Connected"; return;
        }
        if (r != null && r.TryGetValue("mode", out var mode) && Equals(mode,"local") &&
            r.TryGetValue("available", out var available) && Equals(available,true)) {
          b.Text = "Connect";
        } else b.Text = "Check again";
        if (link) note.Text = "Open the app and retry, or use + for help.";
      } catch { if (!b.IsDisposed) b.Text = "Check again"; }
      if (!b.IsDisposed) b.Enabled = true;
    }

    void ClearPage() {
      while (Controls.Count > 0) Controls[0].Dispose();
    }
    void Agents() {
      ClearPage();
      Text = "Connect your AI";
      Copy(Text, 30, 48, true);
      Copy("Add Waffles as an MCP connector so your agent can search your conversations. Review the permissions before connecting.", 90, 66);
      ActionButton("Add to Claude", 34, 163, 226, () => App.OpenInBrowser("https://waffles.to/add?app=claude"), true);
      ActionButton("Add to ChatGPT", 280, 163, 226, () => App.OpenInBrowser("https://waffles.to/add?app=chatgpt"), true);
      Copy("For terminal agents, paste the command into PowerShell, then start a new session. Try asking “Open my chats.”", 226, 60);
      ActionButton("Copy Claude Code setup", 34, 290, 226, () => CopyCommand("claude mcp add -s user waffles"));
      ActionButton("Copy Codex setup", 280, 290, 226, () => CopyCommand("codex mcp add waffles"));
      var status = Copy("Checking the Waffles CLI…", 358, 66);
      CheckCli(status);
      ActionButton("Back", 34, 442, 98, () => { ClearPage(); Sources(); });
      ActionButton("Done", 354, 442, 152, Close, true);
    }
    void CopyCommand(string prefix) {
      try { Clipboard.SetText(prefix + " -- '" + Config.Exe.Replace("'", "''") + "' mcp"); Text = "Setup command copied"; }
      catch { MessageBox.Show(this, "Clipboard unavailable. Try again."); }
    }
    async void CheckCli(Label status) {
      bool ok = await Task.Run(() => {
        try {
          var path = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine) + ";" +
                     Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User);
          var exe = path.Split(';').Where(s => Path.IsPathRooted(s)).Select(s => Path.Combine(s, "waffles.exe")).FirstOrDefault(File.Exists);
          if (!string.Equals(exe, Config.Exe, StringComparison.OrdinalIgnoreCase)) return false;
          using (var p = Process.Start(new ProcessStartInfo(Config.Exe, "--version") { CreateNoWindow = true, UseShellExecute = false }))
            return p.WaitForExit(8000) && p.ExitCode == 0;
        } catch { return false; }
      });
      if (!status.IsDisposed) status.Text = ok ? "Waffles CLI is ready. Try waffles status in a new terminal." : "Couldn’t verify the CLI. Run Waffles setup again to repair your PATH.";
    }
  }
}
