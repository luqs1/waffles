// Where things are in a chat app's window on Windows, for the overlay drawn
// over it: the Windows side of node/mac-app/Sources/OverlayGeometry.swift.
// Frames only, plus the open chat's name from its header (to place the chat,
// as the Mac app does): never a message's text.
//
//   window    the chat app's window, screen coordinates
//   pane      the part of the conversation on screen: below the header, above the text box
//   composer  the text box
//   bubbles   the messages on screen, top to bottom, each with its place from
//             the end of the chat (0: the newest) when the chat is at its end
//
// WhatsApp for Windows is WhatsApp Web in WebView2. Its page is not under the
// app's own window in UI Automation but under the WebView2 process's window
// (msedgewebview2: Chrome_WidgetWin_1 > Chrome_RenderWidgetHostHWND > the
// document), where every element carries its HTML id as AutomationId and its
// HTML class as ClassName (the classes are generated, so not relied on). The
// open chat is #main: WhatsApp() below says how it is read.
//
// Which bubble is which is worked out by order alone, as on the Mac: at the
// end of the chat the last row on screen is the newest message.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Linq;
using System.Windows.Automation;

namespace Waffles {
  sealed class Bubble { public Rectangle Frame; public bool Mine; public int? FromEnd; }

  sealed class ChatGeometry {
    public Rectangle Window;              // screen
    public Rectangle Pane;                // relative to the window
    public Rectangle? Composer;           // relative to the window
    public List<Bubble> Bubbles = new List<Bubble>();
    public bool AtEnd = true;
    public string Header;                 // the open chat's name, or null
    public string Title;                  // the app window's title
    public string Problem;                // why nothing was read, if nothing was
    public Bubble FromEnd(int n) => Bubbles.FirstOrDefault(b => b.FromEnd == n);

    public object ToJson(bool withNames) => new Dictionary<string, object> {
      ["window"] = R(Window), ["pane"] = R(Pane), ["composer"] = Composer.HasValue ? R(Composer.Value) : null,
      ["bubbles"] = Bubbles.Select(b => new Dictionary<string, object> { ["frame"] = R(b.Frame), ["mine"] = b.Mine, ["fromEnd"] = b.FromEnd }).ToList(),
      ["atEnd"] = AtEnd, ["header"] = withNames ? Header : (Header == null ? null : "(" + Header.Length + " chars)"),
      ["title"] = withNames ? Title : null, ["problem"] = Problem,
    };
    static object R(Rectangle r) => new[] { r.X, r.Y, r.Width, r.Height };
  }

  static class WinGeometry {
    // The app's own process names (the window people see).
    static readonly Dictionary<string, string[]> Hosts = new Dictionary<string, string[]> {
      ["whatsapp"] = new[] { "WhatsApp.Root", "WhatsApp" },
    };

    // The top-level window of the app, and the document of the page inside it.
    public static ChatGeometry Read(string app) {
      var g = new ChatGeometry();
      if (!Hosts.TryGetValue(app, out var names)) { g.Problem = "not_supported"; return g; }
      var pids = new HashSet<int>(names.SelectMany(n => Process.GetProcessesByName(n)).Select(p => p.Id));
      if (pids.Count == 0) { g.Problem = "app_not_running"; return g; }
      AutomationElement win = null;
      foreach (AutomationElement w in AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition)) {
        try { if (pids.Contains(w.Current.ProcessId) && !w.Current.IsOffscreen && w.Current.BoundingRectangle.Width > 0) { win = w; break; } } catch { }
      }
      if (win == null) { g.Problem = "no_window"; return g; }
      var wr = win.Current.BoundingRectangle;
      g.Window = new Rectangle((int)wr.X, (int)wr.Y, (int)wr.Width, (int)wr.Height);
      g.Title = win.Current.Name;
      var why = new List<string>();
      var doc = Document(app, wr, why);
      if (doc == null) { g.Problem = "no_page: " + string.Join("; ", why); return g; }
      if (app == "whatsapp") WhatsApp(doc, g);
      return g;
    }

    // The page: a WebView2 window's document whose frame sits inside the app's window.
    static AutomationElement Document(string app, System.Windows.Rect appRect, List<string> why) {
      var wv = new HashSet<int>(Process.GetProcessesByName("msedgewebview2").Select(p => p.Id));
      var docCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
      foreach (AutomationElement w in AutomationElement.RootElement.FindAll(TreeScope.Children, new PropertyCondition(AutomationElement.ClassNameProperty, "Chrome_WidgetWin_1"))) {
        try {
          if (!wv.Contains(w.Current.ProcessId)) { why.Add("not webview"); continue; }
          var d = w.FindFirst(TreeScope.Descendants, docCond);
          if (d == null) { why.Add("no document"); continue; }
          var r = d.Current.BoundingRectangle;
          if (r.Width <= 0 || !appRect.Contains(new System.Windows.Point(r.X + r.Width / 2, r.Y + r.Height / 2))) { why.Add($"document at {r.X},{r.Y} {r.Width}x{r.Height}, outside"); continue; }
          if (app == "whatsapp" && !(d.Current.Name ?? "").EndsWith("WhatsApp")) { why.Add($"document named {(d.Current.Name ?? "").Length} chars"); continue; }
          return d;
        } catch { }
      }
      return null;
    }

    static Rectangle Rel(System.Windows.Rect r, Rectangle win) => new Rectangle((int)r.X - win.X, (int)r.Y - win.Y, (int)r.Width, (int)r.Height);

    // Depth-first through the raw tree (Chromium's provider answers a walk where a FindFirst
    // search can miss), at most `cap` elements.
    static IEnumerable<AutomationElement> Walk(AutomationElement root, int cap = 4000) {
      var w = TreeWalker.RawViewWalker;
      var stack = new Stack<AutomationElement>();
      stack.Push(root);
      int n = 0;
      while (stack.Count > 0 && n++ < cap) {
        var e = stack.Pop();
        yield return e;
        var kids = new List<AutomationElement>();
        try { for (var c = w.GetFirstChild(e); c != null; c = w.GetNextSibling(c)) kids.Add(c); } catch { }
        for (int i = kids.Count - 1; i >= 0; i--) stack.Push(kids[i]);
      }
    }
    static string Aid(AutomationElement e) { try { return e.Current.AutomationId; } catch { return null; } }

    // The open chat is #main. Its first text is the chat's name (the header); each message is
    // a row; a row that starts a run from one sender carries a hidden label ("You:" for the
    // person's own, "<name>:" for others), and the rows after it in the run are that sender's
    // too. The text box is the last editable field. Scrolled up or not: the message list's scroll.
    static void WhatsApp(AutomationElement doc, ChatGeometry g) {
      var main = Walk(doc).FirstOrDefault(e => Aid(e) == "main");
      if (main == null) { g.Problem = "no_chat_open"; return; }
      var mr = main.Current.BoundingRectangle;
      var all = Walk(main).ToList();
      AutomationElement edit = null, scroller = null;
      string header = null;
      double headerBottom = mr.Top;
      foreach (var e in all) {
        AutomationElement.AutomationElementInformation c;
        try { c = e.Current; } catch { continue; }
        if (header == null && c.ControlType == ControlType.Text && !string.IsNullOrWhiteSpace(c.Name)) { header = c.Name; headerBottom = c.BoundingRectangle.Bottom; }
        if (c.ControlType == ControlType.Edit) edit = e;
        if (scroller == null && c.BoundingRectangle.Height > mr.Height / 2 && (bool)e.GetCurrentPropertyValue(AutomationElement.IsScrollPatternAvailableProperty)) scroller = e;
      }
      g.Header = header;
      double top = headerBottom + 8, bottom = mr.Bottom;
      if (edit != null) { var er = edit.Current.BoundingRectangle; g.Composer = Rel(er, g.Window); bottom = er.Top - 4; }
      var paneScreen = new System.Windows.Rect(mr.Left, top, mr.Width, Math.Max(0, bottom - top));
      g.Pane = Rel(paneScreen, g.Window);
      if (scroller != null) {
        try { var sp = (ScrollPattern)scroller.GetCurrentPattern(ScrollPattern.Pattern); g.AtEnd = !sp.Current.VerticallyScrollable || sp.Current.VerticalScrollPercent >= 99.0; } catch { }
      }
      // The rows, in order, with whose they are and the bubble's frame (the span of its texts).
      var rows = new List<(System.Windows.Rect r, bool? mine)>();
      bool? run = null;
      foreach (var e in all) {
        AutomationElement.AutomationElementInformation c;
        try { c = e.Current; } catch { continue; }
        if (c.ControlType != ControlType.DataItem || c.LocalizedControlType != "row") continue;
        var rect = System.Windows.Rect.Empty;
        bool? label = null;
        foreach (var t in Walk(e, 200)) {
          AutomationElement.AutomationElementInformation tc;
          try { tc = t.Current; } catch { continue; }
          if (label == null && tc.ControlType == ControlType.Group && tc.Name != null && tc.Name.EndsWith(":") && tc.Name.Length < 80)
            label = tc.Name == "You:";
          if (tc.ControlType == ControlType.Text || tc.ControlType == ControlType.Image) {
            var tr = tc.BoundingRectangle;
            if (tr.Width > 0 && tr.Height > 0) rect = rect.IsEmpty ? tr : System.Windows.Rect.Union(rect, tr);
          }
        }
        if (rect.IsEmpty) rect = c.BoundingRectangle;
        if (label != null) run = label;
        bool? mine = run;
        // No label yet (the first rows loaded may continue a run): the bubble's side.
        if (mine == null) mine = rect.Left + rect.Width / 2 > mr.Left + mr.Width / 2;
        rows.Add((rect, mine));
      }
      var onScreen = rows.Where(x => x.r.Bottom > paneScreen.Top && x.r.Top < paneScreen.Bottom).ToList();
      foreach (var x in onScreen) {
        int? fromEnd = g.AtEnd ? rows.Count - 1 - rows.IndexOf(x) : (int?)null;
        var pad = new System.Windows.Rect(x.r.X - 8, x.r.Y - 6, x.r.Width + 16, x.r.Height + 12);
        g.Bubbles.Add(new Bubble { Frame = Rel(pad, g.Window), Mine = x.mine == true, FromEnd = fromEnd });
      }
    }

  }
}
