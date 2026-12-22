// Where things are in a chat app's window, for the drawing over it
// (OverlayDraw.swift). Frames only: never a message's text, never a name.
//
//   window    the chat window, from the window server (current even mid-drag)
//   pane      the part of the conversation that is on screen: below the chat's
//             header, above the text box; marks clip to it
//   composer  the text box
//   bubbles   the message bubbles on screen, top to bottom, each with its
//             place from the end of the chat (0: the newest), when known
//
// Which bubble is which is worked out by order alone. When the conversation
// is at its end (WhatsApp shows no "scroll to bottom" button), the last bubble
// on screen is the newest message, the one above it the next, and so on.
// While the person scrolls, bubbles keep their places by following them from
// frame to frame (the same bubble moves by the same amount as its neighbours).
// The node says which message an item is about by the same count
// (node/src/overlay.ts `anchorOf`), so no text is ever compared.
//
// Teams (an Edge WebView) is read like Slack and Discord: the text box, once its tree is awake.
//
// WhatsApp (a Catalyst app) names its views: ChatMessagesTableView holds the
// bubbles (WAMessageBubbleTableViewCell), ChatBar_ComposerTextView is the text
// box. Slack and Discord (Electron) give the window and, with AXManualAccessibility,
// the text box; not their bubbles' frames in a form we can count, so there the
// drawing sits at the text box only.

import AppKit
import ScreenCaptureKit
import ApplicationServices

// Core Animation throws (and the app dies) when a layer is given a size that isn't a number or is
// infinite, so a frame is used only if every part of it is a place a window could really be.
extension CGRect {
  var usable: Bool { [origin.x, origin.y, size.width, size.height].allSatisfy { $0.isFinite && abs($0) < 1_000_000 } }
}

// Says in app.log which app gave a frame that can't be used, at most every ten seconds: frames,
// roles and view names only, never a title or a message. Called on the main thread and the reading one.
enum OverlayTrouble {
  private static let lock = NSLock()
  private static var last: [String: Date] = [:]
  static func note(_ key: String, _ what: @autoclosure () -> String) {
    lock.lock()
    let due = Date().timeIntervalSince(last[key] ?? .distantPast) > 10
    if due { last[key] = Date() }
    lock.unlock()
    if due { AppConfig.log("overlay: unusable frame, not drawn: \(what())") }
  }
}

struct Bubble: Equatable {
  var frame: CGRect // relative to the window's top left
  var mine: Bool
  var fromEnd: Int? // 0: the chat's newest message
}

struct ChatGeometry: Equatable {
  var window: CGRect // screen, top-left coordinates
  var pane: CGRect // relative to the window
  var composer: CGRect? // relative to the window
  var bubbles: [Bubble]
  var atEnd: Bool
  var dark: Bool
  // Slack and Discord: no bubbles to count, so a mark sits just above the text box.
  var composerOnly = false
  static let empty = ChatGeometry(window: .zero, pane: .zero, composer: nil, bubbles: [], atEnd: true, dark: true)

  var usable: Bool { window.usable && pane.usable && (composer?.usable ?? true) && bubbles.allSatisfy { $0.frame.usable } }
  // For app.log: frames only.
  var shape: String { "window \(window) pane \(pane) text box \(composer.map { "\($0)" } ?? "none"), \(bubbles.count) bubbles (\(bubbles.filter { !$0.frame.usable }.count) unusable)" }

  func bubble(fromEnd n: Int) -> Bubble? { bubbles.first { $0.fromEnd == n } }

  // The same views after the window changed size, before Accessibility has caught up (a chat app
  // busy laying itself out mid-resize answers Accessibility a second or more late). The chat apps
  // keep the text box and the foot of the conversation at the window's bottom, and the right side
  // (the person's own bubbles, the end of the text box) on the window's right edge; the header and
  // the left side stay. The next real read replaces this.
  // A read taken mid-resize can be half new: the window's size already the new one, its text box
  // and bubbles still where the old layout had them (WhatsApp, seen on a real window: the draft
  // stayed at the old bottom, below the window, for half a second and more). `gaps` is where the
  // text box sat from the window's bottom and right edges once the window was still; a read whose
  // text box is elsewhere is taken as the old layout and moved to the window's size, like a resize.
  func unstale(gaps: CGSize?) -> ChatGeometry {
    guard let gp = gaps, let c = composer else { return self }
    let laidOutFor = CGSize(width: c.maxX + gp.width, height: c.maxY + gp.height)
    guard abs(laidOutFor.width - window.width) > 1 || abs(laidOutFor.height - window.height) > 1 else { return self }
    var old = self
    old.window.size = laidOutFor
    return old.resized(to: window.size)
  }
  func composerGaps() -> CGSize? { composer.map { CGSize(width: window.width - $0.maxX, height: window.height - $0.maxY) } }

  func resized(to size: CGSize) -> ChatGeometry {
    let dw = size.width - window.width, dh = size.height - window.height
    if dw == 0 && dh == 0 { return self }
    var g = self
    g.window.size = size
    g.pane.size.width = max(0, pane.width + dw)
    g.pane.size.height = max(0, pane.height + dh)
    if var c = composer { c.origin.y += dh; c.size.width = max(0, c.width + dw); g.composer = c }
    g.bubbles = bubbles.map { b in var b = b; b.frame.origin.y += dh; if b.mine { b.frame.origin.x += dw }; return b }
    return g
  }
}

// Reads one app's window. Off the main thread: AX calls cross into the other
// app and can take a moment each.
final class GeometryReader {
  let app: ChatApp
  let pid: pid_t
  private let ax: AXUIElement
  private var win: AXUIElement?
  private var table: AXUIElement?
  private var composer: AXUIElement?
  // Slack and Discord: the box drawn around the text box (with Slack's formatting bar), found by walking up.
  private var composerBox: AXUIElement?
  private var chatBar: AXUIElement?
  private var navBar: AXUIElement?
  private var windowNumber: CGWindowID?
  var windowID: CGWindowID? { windowNumber }
  private var lastWinAX: CGRect = .zero
  private var previous: [Bubble] = []
  private var lastFind = Date.distantPast

  init(app: ChatApp, pid: pid_t) {
    self.app = app
    self.pid = pid
    ax = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(ax, 0.2)
    // Elements read from it (window, table, cells) take the global timeout, 6 s by default: a busy
    // chat app would stall every frame. A quarter second, for all of them.
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)
    if app == .slack || app == .discord {
      // Electron apps build their accessibility tree only when asked.
      AXUIElementSetAttributeValue(ax, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    if app == .teams { Self.wakeTeams(ax) }
  }

  // The new Teams is Chromium in an Edge WebView, not Electron: AXManualAccessibility is unsupported
  // there, and its page (the text box included) shows in the tree only once a screen reader seems to
  // be about, which AXEnhancedUserInterface says. Teams answers that with "not implemented" and acts
  // on it all the same (it lasts as long as that Teams process), so the answer isn't checked.
  // Not yet read on a real Teams by Waffles: reported by others.
  private static func wakeTeams(_ ax: AXUIElement) {
    AXUIElementSetAttributeValue(ax, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
  }

  // The window's frame from the window server: what is on screen now.
  func serverFrame() -> CGRect? {
    if windowNumber == nil { windowNumber = findWindowNumber() }
    guard let n = windowNumber, let (r, onScreen) = Self.serverWindow(n) else { windowNumber = nil; return nil }
    return onScreen ? r : nil
  }

  // One window's bounds and whether it is on screen, from the window server. The array must hold the
  // window ids themselves, not NSNumbers: given NSNumbers it answers with nothing at all (which left
  // serverFrame() empty, so nothing followed the window frame by frame until 19 Dec).
  static func serverWindow(_ n: CGWindowID) -> (CGRect, Bool)? {
    let ids: [UnsafeRawPointer?] = [UnsafeRawPointer(bitPattern: UInt(n))]
    guard let arr = ids.withUnsafeBufferPointer({ CFArrayCreate(kCFAllocatorDefault, UnsafeMutablePointer(mutating: $0.baseAddress), 1, nil) }),
          let list = CGWindowListCreateDescriptionFromArray(arr) as? [[String: Any]],
          let d = list.first, let b = d[kCGWindowBounds as String] as? [String: Any],
          let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.usable else { return nil }
    return (r, (d[kCGWindowIsOnscreen as String] as? Bool) != false)
  }

  private func findWindowNumber() -> CGWindowID? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    var best: (CGWindowID, CGFloat)?
    for w in list where (w[kCGWindowOwnerPID as String] as? Int32) == pid && (w[kCGWindowLayer as String] as? Int) == 0 {
      guard let b = w[kCGWindowBounds as String] as? [String: Any], let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width > 200, r.height > 200,
            let n = w[kCGWindowNumber as String] as? CGWindowID else { continue }
      // The one Accessibility says is focused, when we know it; else the front one.
      let d = lastWinAX == .zero ? 0 : abs(r.minX - lastWinAX.minX) + abs(r.minY - lastWinAX.minY) + abs(r.width - lastWinAX.width)
      if best == nil || d < best!.1 { best = (n, d) }
      if lastWinAX == .zero { break }
    }
    return best?.0
  }

  // Everything, read now. nil: no usable window (minimised, full screen, gone).
  func read(trusted: Bool) -> ChatGeometry? {
    guard trusted else {
      guard let f = serverFrame() else { return nil }
      return ChatGeometry(window: f, pane: CGRect(origin: .zero, size: f.size), composer: nil, bubbles: [], atEnd: true, dark: Self.dark)
    }
    guard let w = focusedWindow() else { return nil }
    if (AXRead.attr(w, kAXMinimizedAttribute) as? Bool) == true || (AXRead.attr(w, "AXFullScreen") as? Bool) == true { return nil }
    guard let wf = AXRead.frame(w), wf.width > 80, wf.height > 80 else { return nil }
    let same = win.map { CFEqual(w, $0) } ?? false
    if !same {
      // Another window: look the views up again. (A resize keeps them; their frames follow.)
      windowNumber = nil
      previous = []
      win = w
      table = nil; composer = nil; composerBox = nil; chatBar = nil; navBar = nil
    }
    lastWinAX = wf
    let origin = wf.origin
    func rel(_ r: CGRect) -> CGRect { r.offsetBy(dx: -origin.x, dy: -origin.y) }

    if app == .whatsapp {
      if table == nil || composer == nil, Date().timeIntervalSince(lastFind) > 0.25 {
        lastFind = Date()
        table = AXRead.find(w, id: "ChatMessagesTableView")
        composer = AXRead.find(w, id: "ChatBar_ComposerTextView")
        chatBar = composer.flatMap { AXRead.attr($0, kAXParentAttribute).map { $0 as! AXUIElement } }
        // The chat's own header: the navigation bar beside the table (the chat list has one too).
        // The chat's own header: a navigation bar beside the table, a few levels up (the chat list has one too).
        navBar = nil
        var up = table
        for _ in 0..<4 where navBar == nil {
          guard let u = up, let p = AXRead.attr(u, kAXParentAttribute) else { break }
          let parent = p as! AXUIElement
          navBar = AXRead.kids(parent).first { AXRead.str($0, "AXIdentifier") == "WDSNavigationBar" }
          up = parent
        }
      }
      guard let t = table, let tf = AXRead.frame(t) else {
        table = nil
        return ChatGeometry(window: wf, pane: .zero, composer: nil, bubbles: [], atEnd: true, dark: Self.dark)
      }
      var pane = rel(tf)
      if let n = navBar, let nf = AXRead.frame(n) { let b = rel(nf).maxY; if b > pane.minY { pane.size.height -= b - pane.minY; pane.origin.y = b } }
      var comp: CGRect?
      if let c = composer, let cf = AXRead.frame(c) {
        comp = rel(cf)
        var barTop = rel(cf).minY - 8
        if let bar = chatBar, let bf = AXRead.frame(bar), bf.height < 200 { barTop = min(barTop, rel(bf).minY) }
        if barTop < pane.maxY { pane.size.height = max(0, barTop - pane.minY) }
      }
      var cells: [CGRect] = []
      var atEnd = true
      for k in AXRead.kids(t) {
        let id = AXRead.str(k, "AXIdentifier")
        if id == "WAMessageBubbleTableViewCell", let f = AXRead.frame(k), f.width > 4, f.height > 4 { cells.append(rel(f)) }
        else if id.lowercased().contains("scrolltobottom") || id.lowercased().contains("jumptobottom") { atEnd = false }
      }
      cells.sort { $0.minY < $1.minY }
      let bubbles = place(cells.map { Bubble(frame: $0, mine: (pane.maxX - $0.maxX) < ($0.minX - pane.minX), fromEnd: nil) }, pane: pane, atEnd: atEnd)
      return ChatGeometry(window: wf, pane: pane, composer: comp, bubbles: bubbles, atEnd: atEnd, dark: Self.dark)
    }

    // Slack, Discord and Teams: the text box only.
    if composer == nil, Date().timeIntervalSince(lastFind) > 0.5 {
      lastFind = Date()
      if app == .teams { Self.wakeTeams(ax) } // a Teams that restarted needs asking again
      composer = Self.findComposer(w, in: wf)
      composerBox = composer.map(Self.boxAround)
    }
    var comp: CGRect?
    if let c = composer, let cf = AXRead.frame(c), cf.width > 40 { comp = rel(cf) } else { composer = nil; composerBox = nil }
    var pane = CGRect(origin: .zero, size: wf.size)
    var spot: [Bubble] = []
    if let c = comp {
      let top = (composerBox.flatMap { AXRead.frame($0) }.map(rel) ?? c).minY
      pane = CGRect(x: c.minX - 16, y: 60, width: c.width + 32, height: max(0, top - 64))
      // A bubble of no size where the mark goes: its line, just above the box's top left (above Slack's formatting bar).
      spot = [Bubble(frame: CGRect(x: c.minX + 10, y: top - 26, width: 0, height: 0), mine: false, fromEnd: 0)]
    }
    var g = ChatGeometry(window: wf, pane: pane, composer: comp, bubbles: spot, atEnd: true, dark: Self.dark)
    g.composerOnly = true
    return g
  }

  // Bubbles' places from the end. At the end: by order from the bottom. Scrolled: follow the
  // bubbles from the last frame (the shift that matches most of them, by size and side).
  private func place(_ now: [Bubble], pane: CGRect, atEnd: Bool) -> [Bubble] {
    var out = now
    defer { previous = out }
    if out.isEmpty { return out }
    if atEnd {
      for i in out.indices { out[i].fromEnd = out.count - 1 - i }
      return out
    }
    // Scrolled: which shift lines these bubbles up with the last ones?
    var votes: [Int: Int] = [:]
    for b in out { for p in previous where p.fromEnd != nil && abs(p.frame.height - b.frame.height) < 1 && abs(p.frame.minX - b.frame.minX) < 1 && p.mine == b.mine {
      votes[Int((b.frame.minY - p.frame.minY).rounded()), default: 0] += 1
    } }
    // Prefer the smallest shift among the best supported (scrolling moves a little each frame).
    guard let top = votes.values.max(), top > 0,
          let dy = votes.filter({ $0.value == top }).keys.min(by: { abs($0) < abs($1) }) else { return out }
    for i in out.indices {
      if let p = previous.first(where: { $0.fromEnd != nil && abs($0.frame.minY + CGFloat(dy) - out[i].frame.minY) < 1.5 && abs($0.frame.height - out[i].frame.height) < 1 }) {
        // One bubble known: the rest follow by order.
        let base = p.fromEnd!
        for j in out.indices { out[j].fromEnd = base + (i - j) }
        return out
      }
    }
    return out
  }

  // Whether the text box is empty: its count of characters (see below for one newline).
  func composerEmpty() -> Bool {
    guard let c = composer else { return true }
    guard let n = AXRead.attr(c, kAXNumberOfCharactersAttribute) as? Int else { return true }
    if n == 0 { return true }
    // Slack's empty box holds a newline, Discord's a zero-width no-break space and a newline. Only then is the
    // value looked at, and only for blanks; never kept or logged.
    if n <= 2, let v = AXRead.attr(c, kAXValueAttribute) as? String { return v.trimmingCharacters(in: Self.blank).isEmpty }
    return false
  }

  private func focusedWindow() -> AXUIElement? {
    if let w = AXRead.attr(ax, kAXFocusedWindowAttribute) { return (w as! AXUIElement) }
    if let w = AXRead.attr(ax, kAXMainWindowAttribute) { return (w as! AXUIElement) }
    return nil
  }

  // Slack and Discord: the message box is the lowest wide editable text area in the window.
  // The outermost of the text box's first few ancestors that is about as wide as it and not much taller: the drawn box.
  private static let blank = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}\u{200B}"))

  private static func boxAround(_ c: AXUIElement) -> AXUIElement {
    guard let cf = AXRead.frame(c) else { return c }
    var best = c, e = c
    for _ in 0..<5 {
      guard let p = AXRead.attr(e, kAXParentAttribute).map({ $0 as! AXUIElement }), let f = AXRead.frame(p) else { break }
      if abs(f.width - cf.width) > 6 || f.height > max(cf.height, 40) + 140 { break }
      best = p; e = p
    }
    return best
  }

  private static func findComposer(_ w: AXUIElement, in wf: CGRect) -> AXUIElement? {
    var best: (AXUIElement, CGFloat)?
    var seen = 0
    func walk(_ e: AXUIElement, _ d: Int) {
      seen += 1
      if seen > 4000 || d > 40 { return }
      let role = AXRead.str(e, kAXRoleAttribute)
      if role == "AXTextArea" || (role == "AXTextField" && AXRead.str(e, kAXSubroleAttribute) != "AXSearchField") {
        if let f = AXRead.frame(e), f.width > wf.width * 0.3, f.minY > wf.midY, best == nil || f.minY > best!.1 { best = (e, f.minY) }
      }
      for k in AXRead.kids(e) { walk(k, d + 1) }
    }
    walk(w, 0)
    return best?.0
  }

  static var dark: Bool {
    if let t = AppConfig.env["WAFFLES_OVERLAY_THEME"] { return t != "light" }
    return UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark"
  }
}

// ── Theme from the app itself ──────────────────────────────────────────
// Slack can be light while macOS is dark (and WhatsApp the other way), so when Waffles may already capture
// the screen, it looks at a few pixels of the chat app's own window (not the overlay) inside the text box:
// 8 by 8 points every 2 seconds, averaged to one brightness, never kept. Without that permission it uses
// the system setting, and it never asks for the permission itself.
@available(macOS 14.0, *)
final class ThemeSampler: @unchecked Sendable { // only touched on the main thread but for the capture itself
  private(set) var dark: Bool?
  private var busy = false
  private var last = Date.distantPast
  private var window: CGWindowID?
  static let allowed = CGPreflightScreenCaptureAccess()

  // On the main thread. `spot`: window-relative points (top left).
  func look(window id: CGWindowID, at spot: CGPoint) {
    if id != window { window = id; dark = nil; last = .distantPast }
    guard Self.allowed, !busy, Date().timeIntervalSince(last) > 2 else { return }
    busy = true
    last = Date()
    Task.detached { [weak self] in
      let lum = await Self.brightness(window: id, at: spot)
      DispatchQueue.main.async {
        guard let self else { return }
        self.busy = false
        if let lum, self.window == id { self.dark = lum < 0.5 }
      }
    }
  }

  private static func brightness(window id: CGWindowID, at p: CGPoint) async -> CGFloat? {
    guard let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true),
          let w = content.windows.first(where: { $0.windowID == id }) else { return nil }
    let filter = SCContentFilter(desktopIndependentWindow: w)
    let c = SCStreamConfiguration()
    c.sourceRect = CGRect(x: max(0, p.x - 4), y: max(0, p.y - 4), width: 8, height: 8)
    c.width = 8
    c.height = 8
    c.showsCursor = false
    guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: c) else { return nil }
    var px = [UInt8](repeating: 0, count: 8 * 8 * 4)
    guard let ctx = CGContext(data: &px, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: 8, height: 8))
    var sum: CGFloat = 0
    for i in stride(from: 0, to: px.count, by: 4) { sum += 0.2126 * CGFloat(px[i]) + 0.7152 * CGFloat(px[i + 1]) + 0.0722 * CGFloat(px[i + 2]) }
    return sum / 64 / 255
  }
}
