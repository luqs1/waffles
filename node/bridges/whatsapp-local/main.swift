// yap-wa-ax: drives the WhatsApp Mac app for the local WhatsApp bridge
// (node/src/bridges/whatsapp-local.ts).
//
// One request per run: a JSON object on stdin, one JSON object on stdout.
//
//   {"op":"check","prompt":true}
//       → {ok, installed, running, trusted, locked, version}
//   {"op":"send","kind":"dm"|"group","title":…,"phone":…,"self":…,
//    "uniqueTitle":…,"recent":[…],"draft":…,"text":…}
//       → {ok:true, steps:[…]} once Send was pressed and WhatsApp took the text,
//         or {ok:false, code, message, steps}
//   {"op":"open", …same, no text}
//       → opens the chat and checks it is the right one; types nothing.
//
// The node decides whether a message was really sent: it waits for the row in
// WhatsApp's database. This helper only works the window, and is careful:
//   - it sends only after the open chat's header (and, when it can, the
//     messages on screen) match the chat it was asked for;
//   - it never leaves its text behind: on any failure the composer is put
//     back to what was there before, and a draft it displaced is restored;
//   - while it has WhatsApp in front, your own key presses are held back, so
//     nothing you were typing elsewhere lands in a WhatsApp chat.
//
// WhatsApp has to be in front while this runs (a Catalyst app only takes
// typing when it is). The app that was in front gets it back at the end.

import AppKit
import ApplicationServices

let bundleID = "net.whatsapp.WhatsApp"
let keyMagic: Int64 = 0x79617070 // marks the key events we post ourselves

// ── Output ──────────────────────────────────────────────────────────────────
var steps: [String] = []
let started = Date()
func step(_ s: String) { steps.append("\(Int(Date().timeIntervalSince(started) * 1000))ms \(s)") }

func emit(_ obj: [String: Any]) {
  var o = obj
  if !steps.isEmpty { o["steps"] = steps }
  let data = try! JSONSerialization.data(withJSONObject: o, options: [])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

struct Fail: Error { let code: String; let message: String }

// ── Accessibility basics ────────────────────────────────────────────────────
func attr(_ e: AXUIElement, _ n: String) -> Any? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ n: String) -> String { (attr(e, n) as? String) ?? "" }
func kids(_ e: AXUIElement) -> [AXUIElement] { (attr(e, "AXChildren") as? [AXUIElement]) ?? [] }
func actions(_ e: AXUIElement) -> [String] {
  var a: CFArray?
  AXUIElementCopyActionNames(e, &a)
  return (a as? [String]) ?? []
}
func press(_ e: AXUIElement) -> Bool { AXUIElementPerformAction(e, "AXPress" as CFString) == .success }

func find(_ e: AXUIElement, id: String, depth: Int = 0) -> AXUIElement? {
  if str(e, "AXIdentifier") == id { return e }
  if depth > 40 { return nil }
  for k in kids(e) { if let r = find(k, id: id, depth: depth + 1) { return r } }
  return nil
}
func collect(_ e: AXUIElement, into out: inout [AXUIElement], depth: Int = 0, where pred: (AXUIElement) -> Bool) {
  if pred(e) { out.append(e) }
  if depth > 40 { return }
  for k in kids(e) { collect(k, into: &out, depth: depth + 1, where: pred) }
}

// WhatsApp sprinkles left-to-right marks and other invisible characters in
// its labels. Compare names without them, and without case or extra spaces.
func norm(_ s: String) -> String {
  let dropped: Set<Unicode.Scalar> = ["\u{200e}", "\u{200f}", "\u{202a}", "\u{202b}", "\u{202c}", "\u{202d}", "\u{202e}", "\u{2066}", "\u{2067}", "\u{2068}", "\u{2069}", "\u{feff}", "\u{200b}"]
  let kept = String(String.UnicodeScalarView(s.unicodeScalars.filter { !dropped.contains($0) }))
  return kept.replacingOccurrences(of: "\u{00a0}", with: " ").split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).joined(separator: " ").lowercased()
}

func sleepMs(_ ms: Int) { usleep(UInt32(ms) * 1000) }
func waitFor<T>(_ ms: Int, every: Int = 60, _ f: () -> T?) -> T? {
  let end = Date().addingTimeInterval(Double(ms) / 1000)
  while true {
    if let v = f() { return v }
    if Date() >= end { return nil }
    sleepMs(every)
  }
}

// ── The Mac ─────────────────────────────────────────────────────────────────
func screenLocked() -> Bool {
  guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true } // no session: nobody at the screen
  if let l = d["CGSSessionScreenIsLocked"] as? Bool, l { return true }
  if let l = d["CGSSessionScreenIsLocked"] as? Int, l != 0 { return true }
  if let on = d["kCGSSessionOnConsoleKey"] as? Bool, !on { return true }
  return false
}
func displayAsleep() -> Bool { CGDisplayIsAsleep(CGMainDisplayID()) != 0 }

func appURL() -> URL? { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) }
// Is this app in front right now? (NSRunningApplication's own flag only
// updates with a run loop, which a short-lived tool doesn't have; ask the
// accessibility API, which is live.)
func isFront(_ pid: pid_t) -> Bool {
  (attr(AXUIElementCreateApplication(pid), "AXFrontmost") as? Bool) ?? false
}
func runningApp() -> NSRunningApplication? { NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first { !$0.isTerminated } }

func openInWhatsApp(_ urls: [URL], activate: Bool) -> Bool {
  guard let app = appURL() else { return false }
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = activate
  let sem = DispatchSemaphore(value: 0)
  var ok = true
  if urls.isEmpty {
    NSWorkspace.shared.openApplication(at: app, configuration: cfg) { _, e in ok = e == nil; sem.signal() }
  } else {
    NSWorkspace.shared.open(urls, withApplicationAt: app, configuration: cfg) { _, e in ok = e == nil; sem.signal() }
  }
  _ = sem.wait(timeout: .now() + 10)
  return ok
}

// ── Holding back the person's own typing ────────────────────────────────────
// While WhatsApp is in front because of us, a key pressed for another app
// would land in a WhatsApp composer. Drop key events that aren't ours.
final class KeyGuard {
  private var tap: CFMachPort?
  private var thread: Thread?
  private var loop: CFRunLoop?
  private(set) var dropped = 0
  func start() -> Bool {
    let mask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
    let cb: CGEventTapCallBack = { _, type, event, refcon in
      let me = Unmanaged<KeyGuard>.fromOpaque(refcon!).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let t = me.tap { CGEvent.tapEnable(tap: t, enable: true) }
        return Unmanaged.passUnretained(event)
      }
      if event.getIntegerValueField(.eventSourceUserData) == keyMagic { return Unmanaged.passUnretained(event) }
      me.dropped += 1
      return nil
    }
    guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: CGEventMask(mask), callback: cb, userInfo: Unmanaged.passUnretained(self).toOpaque()) else { return false }
    tap = t
    let ready = DispatchSemaphore(value: 0)
    let th = Thread { [weak self] in
      let src = CFMachPortCreateRunLoopSource(nil, t, 0)
      self?.loop = CFRunLoopGetCurrent()
      CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
      CGEvent.tapEnable(tap: t, enable: true)
      ready.signal()
      CFRunLoopRun()
    }
    th.start()
    thread = th
    _ = ready.wait(timeout: .now() + 1)
    return true
  }
  func stop() {
    if let t = tap { CGEvent.tapEnable(tap: t, enable: false); CFMachPortInvalidate(t) }
    if let l = loop { CFRunLoopStop(l) }
    tap = nil
  }
}

// ── WhatsApp's window ───────────────────────────────────────────────────────
final class WhatsApp {
  let app: NSRunningApplication
  let ax: AXUIElement
  init(_ app: NSRunningApplication) {
    self.app = app
    ax = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(ax, 3)
  }
  var window: AXUIElement? {
    let ws = (attr(ax, "AXWindows") as? [AXUIElement]) ?? []
    return ws.first { str($0, "AXIdentifier") == "SceneWindow" } ?? ws.first
  }
  func el(_ id: String) -> AXUIElement? { window.flatMap { find($0, id: id) } }
  var isFront: Bool { (attr(ax, "AXFrontmost") as? Bool) ?? false }

  var header: String? { el("NavigationBar_HeaderViewButton").map { str($0, "AXDescription") } }
  var composer: AXUIElement? { el("ChatBar_ComposerTextView") }
  var composerText: String? { composer.map { str($0, "AXValue") } }
  var sendButton: AXUIElement? { el("ChatBar_SendButton") }
  var searching: Bool { el("TokenizedSearchBar_DeleteButton") != nil }
  // What the messages on screen say (their accessibility descriptions).
  var visibleMessages: [String] {
    guard let t = el("ChatMessagesTableView") else { return [] }
    return kids(t).filter { str($0, "AXIdentifier") == "WAMessageBubbleTableViewCell" }.map { norm(str($0, "AXDescription")) }
  }
  // Rows of the chat list (or of the search results) that can be pressed.
  func rows() -> [(name: String, el: AXUIElement)] {
    guard let t = el("ChatListView_TableView") else { return [] }
    var out: [AXUIElement] = []
    collect(t, into: &out) { str($0, "AXIdentifier").isEmpty && actions($0).contains("AXPress") && !str($0, "AXDescription").isEmpty }
    return out.map { (norm(str($0, "AXDescription")), $0) }
  }

  // The one chat this run may write to. Everything that changes a composer
  // or sends goes through the checks below; with no target, or with another
  // chat on screen, they do nothing.
  var target: Request?
  var onTarget: Bool {
    guard let t = target, let h = header else { return false }
    return headerMatches(h, t)
  }
  var focusedID: String {
    guard let f = attr(ax, "AXFocusedUIElement") else { return "" }
    return str(f as! AXUIElement, "AXIdentifier")
  }

  func setComposer(_ text: String) -> Bool {
    guard onTarget, let c = composer else { return false }
    return AXUIElementSetAttributeValue(c, "AXValue" as CFString, text as CFString) == .success
  }

  // Send, only if the target chat is on screen and its composer holds exactly `text`.
  func pressSend(expecting text: String) -> Bool {
    guard onTarget, composerText == text, let b = sendButton, onTarget else { return false }
    return press(b)
  }

  // Keys may only go to the target chat's composer…
  func focusComposer() -> Bool {
    guard onTarget, isFront, let c = composer else { return false }
    if focusedID != "ChatBar_ComposerTextView" {
      AXUIElementSetAttributeValue(c, "AXFocused" as CFString, kCFBooleanTrue)
      sleepMs(80)
    }
    return focusedID == "ChatBar_ComposerTextView" && onTarget
  }
  // …or to the search field.
  var searchFocused: Bool { isFront && searching && focusedID == "TokenizedSearchBar_TextView" }

  // Key presses go to WhatsApp only, and only work while it is in front.
  func key(_ code: CGKeyCode, unicode: [UniChar]? = nil) {
    let src = CGEventSource(stateID: .combinedSessionState)
    for down in [true, false] {
      guard let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) else { continue }
      if var u = unicode { ev.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u) }
      ev.setIntegerValueField(.eventSourceUserData, value: keyMagic)
      ev.flags = []
      ev.postToPid(app.processIdentifier)
      sleepMs(6)
    }
  }
  func type(_ s: String) {
    for ch in s {
      guard searchFocused else { return }
      key(0, unicode: Array(String(ch).utf16))
      sleepMs(4)
    }
  }
}

// ── Checks ──────────────────────────────────────────────────────────────────
struct Request {
  let op: String
  let prompt: Bool
  let kind: String
  let title: String
  let phone: String
  let isSelf: Bool
  let uniqueTitle: Bool
  let recent: [String]
  let draft: String
  let text: String
  let route: String // "" (pick), "link" or "search": tests force one
  init(_ j: [String: Any]) {
    op = j["op"] as? String ?? ""
    prompt = j["prompt"] as? Bool ?? false
    kind = j["kind"] as? String ?? "dm"
    title = j["title"] as? String ?? ""
    phone = (j["phone"] as? String ?? "").filter { $0.isNumber }
    isSelf = j["self"] as? Bool ?? false
    uniqueTitle = j["uniqueTitle"] as? Bool ?? false
    recent = j["recent"] as? [String] ?? []
    draft = j["draft"] as? String ?? ""
    text = j["text"] as? String ?? ""
    route = j["route"] as? String ?? ""
  }
}

func trusted(prompt: Bool) -> Bool {
  if AXIsProcessTrusted() { return true }
  if prompt {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    return AXIsProcessTrustedWithOptions(opts)
  }
  return false
}

func check(_ r: Request) {
  let url = appURL()
  var out: [String: Any] = ["ok": true, "installed": url != nil, "running": runningApp() != nil, "trusted": trusted(prompt: r.prompt), "locked": screenLocked()]
  if let u = url, let v = Bundle(url: u)?.infoDictionary?["CFBundleShortVersionString"] as? String { out["version"] = v }
  emit(out)
}

// Does the header on screen name this chat?
func headerMatches(_ header: String, _ r: Request) -> Bool {
  let h = norm(header)
  if h.isEmpty { return false }
  if r.isSelf { return h.hasSuffix("(you)") || h == norm(r.title) || h == "you" }
  if !r.title.isEmpty && h == norm(r.title) { return true }
  // A contact with no name shows as its number, spaced the local way.
  if !r.phone.isEmpty && h.filter({ $0.isNumber }) == r.phone && h.allSatisfy({ $0.isNumber || " +-()".contains($0) }) { return true }
  return false
}

// Is one of the chat's latest texts (from the database) on screen?
func recentOnScreen(_ wa: WhatsApp, _ r: Request) -> Bool? {
  let wanted = r.recent.map { String(norm($0).prefix(48)) }.filter { $0.count >= 4 }
  if wanted.isEmpty { return nil } // nothing to compare with
  let seen = wa.visibleMessages
  if seen.isEmpty { return false }
  return wanted.contains { w in seen.contains { $0.contains(w) } }
}

// ── The work ────────────────────────────────────────────────────────────────
func ensureRunning() throws -> WhatsApp {
  guard appURL() != nil else { throw Fail(code: "wa_not_installed", message: "WhatsApp for Mac isn't installed. Get it from the App Store and sign in on it.") }
  if runningApp() == nil {
    step("starting WhatsApp")
    _ = openInWhatsApp([], activate: false)
    guard waitFor(20_000, every: 200, { runningApp() }) != nil else { throw Fail(code: "wa_not_running", message: "WhatsApp didn't start. Open it and try again.") }
  }
  let wa = WhatsApp(runningApp()!)
  if wa.window == nil {
    step("no window: reopening")
    _ = openInWhatsApp([], activate: true)
  }
  // The window, with the chat list in it. A fresh start takes a few seconds.
  guard waitFor(25_000, every: 200, { wa.el("SidebarButton_Chats") ?? wa.el("ChatListView_TableView") }) != nil else {
    if displayAsleep() { throw Fail(code: "wa_mac_asleep", message: "This Mac's screen is asleep, so WhatsApp can't be used right now. Wake it and try again.") }
    throw Fail(code: "wa_no_window", message: "WhatsApp is open but isn't showing its chats (it may be asking you to sign in, or showing something else). Open WhatsApp, get back to your chat list, then try again.")
  }
  return wa
}

func bringForward(_ wa: WhatsApp) throws {
  if wa.isFront { return }
  _ = openInWhatsApp([], activate: true)
  if waitFor(3000, { wa.isFront ? true : nil }) == nil {
    wa.app.activate(options: [.activateIgnoringOtherApps])
    guard waitFor(2000, { wa.isFront ? true : nil }) != nil else {
      throw Fail(code: "wa_cant_focus", message: "WhatsApp couldn't be brought to the front. Click on WhatsApp once, then try again.")
    }
  }
}

func showChatList(_ wa: WhatsApp) throws {
  if wa.el("ChatListView_TableView") == nil, let chats = wa.el("SidebarButton_Chats") {
    step("switching to the Chats tab")
    _ = press(chats)
  }
  if wa.searching, let x = wa.el("TokenizedSearchBar_DeleteButton") { _ = press(x); sleepMs(150) }
  guard waitFor(4000, { wa.el("ChatListView_TableView") }) != nil else {
    throw Fail(code: "wa_no_window", message: "WhatsApp isn't showing its chat list. Open WhatsApp, close whatever is on top of it, then try again.")
  }
}

// DMs: WhatsApp's own link for "message this number". `text` goes straight
// into the composer (replacing what was there).
func openByLink(_ wa: WhatsApp, _ r: Request, text: String) throws {
  var c = URLComponents()
  c.scheme = "whatsapp"; c.host = "send"
  c.queryItems = [URLQueryItem(name: "phone", value: r.phone)] + (text.isEmpty ? [] : [URLQueryItem(name: "text", value: text)])
  // "+" must not be read as a space.
  c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
  guard let url = c.url, openInWhatsApp([url], activate: true) else { throw Fail(code: "wa_open_failed", message: "WhatsApp didn't open that chat.") }
  step("opened whatsapp://send?phone=…")
  guard waitFor(8000, { wa.header.flatMap { headerMatches($0, r) ? true : nil } }) != nil else {
    throw Fail(code: "wa_wrong_chat", message: "WhatsApp didn't open the chat with \(r.title.isEmpty ? "that number" : r.title). Nothing was sent.")
  }
}

// Everything else: type the name in search, press the row with exactly that name.
func openBySearch(_ wa: WhatsApp, _ r: Request) throws {
  let want = r.isSelf ? "" : norm(r.title)
  func matches(_ name: String) -> Bool {
    if r.isSelf { return name.hasSuffix("(you)") }
    // A row's label is the name, then ", 2 unread messages" and the like.
    return name == want || name.hasPrefix(want + ",")
  }
  // What to type: the name up to its first character that isn't plain text
  // (emoji don't type well); the rows are matched on the full name anyway.
  var query = ""
  for ch in (r.isSelf ? "(You)" : r.title) {
    if ch.unicodeScalars.allSatisfy({ $0.value < 0x2000 && $0.properties.generalCategory != .control }) { query.append(ch) } else if query.trimmingCharacters(in: .whitespaces).count >= 3 { break } else { query = "" }
  }
  query = String(query.trimmingCharacters(in: .whitespaces).prefix(40))
  guard !query.isEmpty, let field = wa.el("TokenizedSearchBar_TextView") else {
    throw Fail(code: "wa_cant_find_chat", message: "Waffles couldn't look up “\(r.title)” in WhatsApp. Nothing was sent.")
  }
  _ = press(field)
  guard waitFor(3000, { wa.searching ? true : nil }) != nil else { throw Fail(code: "wa_ui_unexpected", message: "WhatsApp's search didn't open. Nothing was sent.") }
  sleepMs(120)
  guard waitFor(1500, { wa.searchFocused ? true : nil }) != nil else {
    if let x = wa.el("TokenizedSearchBar_DeleteButton") { _ = press(x) }
    throw Fail(code: "wa_ui_unexpected", message: "WhatsApp's search didn't take the keyboard. Nothing was sent.")
  }
  wa.type(query)
  step("searched for the chat")
  // Results come in over a moment; chats are listed before messages.
  let hit = waitFor(6000, every: 150) { () -> [AXUIElement]? in
    let m = wa.rows().filter { matches($0.name) }.map { $0.el }
    return m.isEmpty ? nil : m
  }
  defer { if wa.searching, let x = wa.el("TokenizedSearchBar_DeleteButton") { _ = press(x) } }
  guard let rows = hit else {
    throw Fail(code: "wa_cant_find_chat", message: "WhatsApp's search didn't find a chat called “\(r.title)”. Nothing was sent.")
  }
  if rows.count > 1 && !r.uniqueTitle && r.recent.isEmpty {
    throw Fail(code: "wa_ambiguous_chat", message: "More than one WhatsApp chat is called “\(r.title)”, and Waffles can't tell them apart. Nothing was sent.")
  }
  step("found \(rows.count) row(s) with that name")
  for row in rows.prefix(3) {
    _ = press(row)
    if waitFor(4000, { wa.header.flatMap { headerMatches($0, r) ? true : nil } }) != nil {
      sleepMs(200)
      if recentOnScreen(wa, r) != false { return }
    }
  }
  throw Fail(code: "wa_wrong_chat", message: "WhatsApp didn't open the chat called “\(r.title)”. Nothing was sent.")
}

// The chat on screen must be the one asked for. Header first; then, when the
// database gave us its latest texts, one of them must be on screen too.
func verify(_ wa: WhatsApp, _ r: Request, byLink: Bool) throws {
  guard let h = wa.header, headerMatches(h, r) else {
    throw Fail(code: "wa_wrong_chat", message: "The chat open in WhatsApp isn't \(r.title.isEmpty ? "the right one" : "“\(r.title)”"). Nothing was sent.")
  }
  let seen = waitFor(2500, every: 150) { () -> Bool? in
    let v = recentOnScreen(wa, r)
    return v == false ? nil : (v ?? true)
  }
  if seen != nil { step(r.recent.isEmpty ? "header matches (a new chat: no messages to compare)" : "header and recent messages match"); return }
  // The latest texts aren't on screen (a long run of photos can do that).
  // A number-addressed chat is still certain; a name that only one chat has
  // is good enough; anything else is not.
  if byLink || r.uniqueTitle { step("header matches; recent messages not on screen"); return }
  throw Fail(code: "wa_wrong_chat", message: "Waffles couldn't be sure the chat open in WhatsApp is “\(r.title)” (other chats share that name). Nothing was sent.")
}

// A key press WhatsApp notices, so the composer's buttons catch up with text
// that was put in for it: a space, then delete it.
// Only ever into the target chat's composer, and only while it has the keyboard.
func nudge(_ wa: WhatsApp) {
  guard wa.focusComposer() else { return }
  wa.key(49, unicode: Array(" ".utf16))
  sleepMs(40)
  guard wa.focusComposer() else { return }
  wa.key(51)
  sleepMs(60)
}

// Put the composer back to `text` (often empty), buttons included.
func restoreComposer(_ wa: WhatsApp, to text: String) {
  guard let now = wa.composerText, now != text else { return }
  _ = wa.setComposer(text)
  if wa.isFront { nudge(wa); if wa.composerText != text { _ = wa.setComposer(text) } }
  step(text.isEmpty ? "composer cleared" : "draft restored")
}

func run(_ r: Request) throws {
  guard trusted(prompt: false) else {
    throw Fail(code: "wa_accessibility", message: "To send through WhatsApp, Waffles needs Accessibility. Open System Settings › Privacy & Security › Accessibility, switch Waffles (yap) on, then try again.")
  }
  if screenLocked() { throw Fail(code: "wa_mac_locked", message: "This Mac is locked, so WhatsApp can't be used right now. Unlock it and try again.") }
  let sending = r.op == "send"
  if sending && r.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { throw Fail(code: "bad_request", message: "Nothing to send.") }
  if r.title.isEmpty && r.phone.isEmpty { throw Fail(code: "wa_cant_find_chat", message: "Waffles can't tell which WhatsApp chat that is.") }

  let wa = try ensureRunning()
  wa.target = r
  let front = NSWorkspace.shared.frontmostApplication
  let guardKeys = KeyGuard()
  let guarded = guardKeys.start()
  if !guarded { step("couldn't hold back the keyboard") }
  defer {
    guardKeys.stop()
    if guardKeys.dropped > 0 { step("held back \(guardKeys.dropped) key event(s)") }
    if let f = front, f.bundleIdentifier != bundleID, !f.isTerminated {
      let pid = f.processIdentifier
      if !isFront(pid) {
        f.activate(options: [])
        if waitFor(1200, { isFront(pid) ? true : nil }) == nil, let u = f.bundleURL {
          let cfg = NSWorkspace.OpenConfiguration(); cfg.activates = true
          NSWorkspace.shared.openApplication(at: u, configuration: cfg, completionHandler: nil)
          _ = waitFor(1500, { isFront(pid) ? true : nil })
        }
      }
      step("gave the front back to \(f.localizedName ?? "the app before")")
    }
  }

  try bringForward(wa)
  try showChatList(wa)

  // Already there? Then what's in the composer is the freshest draft.
  let alreadyOpen = wa.header.map { headerMatches($0, r) } ?? false
  var draft = r.draft
  let byLink = r.kind == "dm" && !r.phone.isEmpty && r.route != "search"
  if alreadyOpen, let t = wa.composerText { draft = t }

  if byLink {
    // The link resets the composer to `text`; the draft is restored below.
    try openByLink(wa, r, text: sending ? r.text : "")
  } else {
    if !alreadyOpen { try openBySearch(wa, r) } else { step("chat already open") }
    if let t = wa.composerText { draft = t }
  }
  try verify(wa, r, byLink: byLink)

  if !sending {
    if byLink { restoreComposer(wa, to: draft) }
    emit(["ok": true, "opened": true, "header": norm(wa.header ?? "")])
    return
  }

  // From here on our text is (or is about to be) in the composer: every way
  // out puts the composer back.
  var placed = byLink
  do {
    guard wa.composer != nil else { throw Fail(code: "wa_cant_write", message: "This WhatsApp chat can't be written to (you may not be allowed to send in it). Nothing was sent.") }
    if !byLink {
      placed = true
      guard wa.setComposer(r.text) else { throw Fail(code: "wa_cant_write", message: "WhatsApp didn't take the text. Nothing was sent.") }
      nudge(wa)
    }
    // The composer must hold exactly our text, and offer Send.
    var ready = waitFor(3000) { () -> AXUIElement? in wa.composerText == r.text ? wa.sendButton : nil }
    if ready == nil, wa.composer != nil {
      _ = wa.setComposer(r.text)
      nudge(wa)
      ready = waitFor(2500) { () -> AXUIElement? in wa.composerText == r.text ? wa.sendButton : nil }
    }
    guard let send = ready else { throw Fail(code: "wa_cant_write", message: "WhatsApp's message box didn't take the text. Nothing was sent.") }
    step("text in the composer, Send is there")

    // Last look before the irreversible step.
    guard let h = wa.header, headerMatches(h, r), wa.composerText == r.text else {
      throw Fail(code: "wa_wrong_chat", message: "WhatsApp changed chats just before sending. Nothing was sent.")
    }
    _ = send
    guard wa.pressSend(expecting: r.text) else { throw Fail(code: "wa_send_failed", message: "WhatsApp's Send button didn't respond. Nothing was sent.") }
    step("pressed Send")
    // WhatsApp empties the composer when it takes the message.
    guard waitFor(4000, { (wa.composerText ?? "").isEmpty ? true : nil }) != nil else {
      throw Fail(code: "wa_send_failed", message: "WhatsApp didn't take the message. Look at the chat in WhatsApp before trying again.")
    }
    placed = false
    step("WhatsApp took the message")
    if !draft.isEmpty, let h2 = wa.header, headerMatches(h2, r) { restoreComposer(wa, to: draft) }
    emit(["ok": true, "pressed": true])
  } catch {
    // Still the same chat? Then take our text out again (or put the draft back).
    if placed, let h = wa.header, headerMatches(h, r), wa.composerText == r.text || !draft.isEmpty { restoreComposer(wa, to: draft) }
    throw error
  }
}

// ── Main ────────────────────────────────────────────────────────────────────
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let json = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] else {
  emit(["ok": false, "code": "bad_request", "message": "Expected one JSON object on stdin."])
  exit(2)
}
let req = Request(json)
switch req.op {
case "check":
  check(req)
case "send", "open":
  do { try run(req) } catch let f as Fail {
    emit(["ok": false, "code": f.code, "message": f.message])
    exit(1)
  } catch {
    emit(["ok": false, "code": "wa_send_failed", "message": "\(error)"])
    exit(1)
  }
default:
  emit(["ok": false, "code": "bad_request", "message": "op must be check, send or open."])
  exit(2)
}
