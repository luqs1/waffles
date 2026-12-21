// Saying that Waffles updated, once, in plain words.
//
// An update swaps the app and starts it again; without a word, someone who
// opens the window just finds it different. So:
//
//   - Each start remembers which build ran (`lastRunBuild`). When the build
//     that starts is newer than the last one, that was an update: we keep a
//     short note, "Updated to Waffles <version>", with 1–3 lines of what
//     changed, and show it once: a strip at the bottom of the window. It goes
//     when it's dismissed (Got It) or once the window that showed it closes.
//     The menu-bar menu only points to it, with one row the first time it
//     opens ("Updated: see what changed").
//   - Builds from before this note didn't keep `lastRunBuild`. Waffles builds
//     wrote "Waffles <version> (<build>) started from …" to app.log on every
//     start, so that's read instead.
//   - What changed comes from the update manifest's `notes` (the updater
//     keeps them before it swaps the app: `pendingNotes`), else from the
//     notes built into this app (Resources/notes.json, from the same file
//     build.sh puts in the manifest): an older updater that ignores `notes`
//     still gets the note shown.
//   - The menu's Settings says when Waffles last updated ("Updated just now"),
//     and About shows the version, the build and the last update.

import AppKit

enum UpdateNote {
  struct Note {
    let version: String
    let build: Int
    let fromVersion: String?
    let fromBuild: Int?
    let lines: [String]
    let at: Date
    var title: String { "Updated to Waffles \(version)" }
  }

  private static let d = UserDefaults.standard

  // ── At each start ───────────────────────────────────────────────────────

  // Call once per start, before this run writes its own line to app.log.
  static func recordLaunch() {
    let now = AppConfig.build
    defer {
      d.set(now, forKey: "lastRunBuild")
      d.set(AppConfig.version, forKey: "lastRunVersion")
      d.removeObject(forKey: "pendingNotes")
    }
    var fromVersion: String?
    var fromBuild: Int?
    if let last = d.object(forKey: "lastRunBuild") as? Int {
      guard last < now else { return } // the same build again (or an older one put back): nothing to say
      fromVersion = d.string(forKey: "lastRunVersion")
      fromBuild = last
    } else if let prev = lastStartInLog() {
      guard prev.build < now else { return }
      fromVersion = prev.version
      fromBuild = prev.build
    } else {
      return // the first run of a fresh install
    }
    let notes = pendingNotes(for: now) ?? bundledNotes()
    let at = Date()
    d.set([
      "version": AppConfig.version, "build": now, "fromVersion": fromVersion ?? "", "fromBuild": fromBuild ?? 0,
      "lines": Array(notes.prefix(3)), "at": at.timeIntervalSince1970, "seen": false,
    ] as [String: Any], forKey: "updateNote")
    AppConfig.log("updated to \(AppConfig.version) (\(now)) from \(fromVersion.map { "\($0) " } ?? "")\(fromBuild.map { "(\($0))" } ?? "an older build"); the note will show once")
  }

  // The note not yet shown, if any.
  static var current: Note? {
    guard let n = last, !(d.dictionary(forKey: "updateNote")?["seen"] as? Bool ?? true) else { return nil }
    return n
  }

  // The last update, seen or not.
  static var last: Note? {
    guard let m = d.dictionary(forKey: "updateNote"), let v = m["version"] as? String, let b = (m["build"] as? NSNumber)?.intValue,
          b == AppConfig.build else { return nil }
    let fv = m["fromVersion"] as? String
    let fb = (m["fromBuild"] as? NSNumber)?.intValue
    return Note(version: v, build: b, fromVersion: fv?.isEmpty == false ? fv : nil, fromBuild: fb == 0 ? nil : fb,
                lines: m["lines"] as? [String] ?? [],
                at: Date(timeIntervalSince1970: (m["at"] as? NSNumber)?.doubleValue ?? 0))
  }

  static func markSeen() {
    guard var m = d.dictionary(forKey: "updateNote"), m["seen"] as? Bool == false else { return }
    m["seen"] = true
    d.set(m, forKey: "updateNote")
  }

  // ── Notes ───────────────────────────────────────────────────────────────

  // The updater keeps the manifest's notes for the build it is about to install.
  static func keepPending(build: Int, notes: [String]) {
    guard !notes.isEmpty else { return }
    d.set(["build": build, "notes": notes], forKey: "pendingNotes")
    d.synchronize()
  }

  private static func pendingNotes(for build: Int) -> [String]? {
    guard let p = d.dictionary(forKey: "pendingNotes"), (p["build"] as? NSNumber)?.intValue == build,
          let n = p["notes"] as? [String], !n.isEmpty else { return nil }
    return clean(n)
  }

  static func bundledNotes() -> [String] {
    guard let u = Bundle.main.url(forResource: "notes", withExtension: "json"), let data = try? Data(contentsOf: u),
          let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let n = j["notes"] as? [String] else { return [] }
    return clean(n)
  }

  static func clean(_ n: [String]) -> [String] {
    Array(n.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.map { $0.count > 160 ? String($0.prefix(159)) + "…" : $0 }.prefix(3))
  }

  // ── app.log (builds from before lastRunBuild) ───────────────────────────

  private static func logTail() -> String {
    guard let fh = FileHandle(forReadingAtPath: AppConfig.home + "/app.log") else { return "" }
    defer { try? fh.close() }
    let size = (try? fh.seekToEnd()) ?? 0
    try? fh.seek(toOffset: size > 512_000 ? size - 512_000 : 0)
    return String(decoding: fh.readDataToEndOfFile(), as: UTF8.self)
  }

  // "… app: Waffles 0.2.0 (202612180613) started from /Applications/Waffles.app …"
  static func lastStartInLog() -> (version: String, build: Int)? {
    let re = try! NSRegularExpression(pattern: #" app: Waffles (\S+) \((\d+)\) started from "#)
    let s = logTail()
    guard let m = re.matches(in: s, range: NSRange(s.startIndex..., in: s)).last,
          let v = Range(m.range(at: 1), in: s), let b = Range(m.range(at: 2), in: s), let build = Int(s[b]) else { return nil }
    return (String(s[v]), build)
  }


  // ── Words ───────────────────────────────────────────────────────────────

  // "just now", "4 minutes ago", "today at 09:12", "yesterday at 18:40", "on 17 Dec"
  static func ago(_ t: Date, now: Date = Date()) -> String {
    let s = now.timeIntervalSince(t)
    if s < 90 { return "just now" }
    if s < 3600 { return "\(Int((s / 60).rounded())) minutes ago" }
    let cal = Calendar.current
    let hm = DateFormatter()
    hm.dateFormat = "HH:mm"
    if cal.isDateInToday(t) { return "today at \(hm.string(from: t))" }
    if cal.isDateInYesterday(t) { return "yesterday at \(hm.string(from: t))" }
    let day = DateFormatter()
    day.setLocalizedDateFormatFromTemplate("d MMM")
    return "on \(day.string(from: t))"
  }

  static var updatedLine: String? { last.map { "Updated \(ago($0.at))" } }

  // About: "Updated just now, from 0.2.0 (202612180613)." and what changed.
  static func aboutCredits() -> NSAttributedString {
    var text = ""
    if let n = last {
      text = "Updated \(ago(n.at))"
      if let fb = n.fromBuild { text += ", from \(n.fromVersion.map { "\($0) " } ?? "")(\(fb))" }
      text += "."
      for l in n.lines { text += "\n" + l }
    }
    let p = NSMutableParagraphStyle()
    p.alignment = .center
    return NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor, .paragraphStyle: p])
  }

  // ── The menu-bar menu ───────────────────────────────────────────────────

  // The menu's one row after an update ("Updated: see what changed"): true the
  // first time the menu opens with a note not yet seen, then never again. The
  // note itself waits in the window until it is shown there.
  static func takeMenuRow() -> Bool {
    guard current != nil, var m = d.dictionary(forKey: "updateNote"), m["menuShown"] as? Bool != true else { return false }
    m["menuShown"] = true
    d.set(m, forKey: "updateNote")
    return true
  }

  // ── "Updating Waffles…" before the rename (Install.swift) ───────────────

  // A plain window with the line, for a moment, before the app renames itself
  // and starts again: the person opened it and should see why it goes away.
  // Runs before NSApplication.run; never longer than `seconds`.
  static func showUpdatingBriefly(detail: String, seconds: TimeInterval = 1.6) {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.appearance = NSAppearance(named: .aqua)
    app.finishLaunching()
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
                     styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    w.titleVisibility = .hidden
    w.titlebarAppearsTransparent = true
    w.isReleasedWhenClosed = false
    w.backgroundColor = Brand.paper
    w.center()
    w.setFrameUsingName("waffles.main.\(AppConfig.homeId)") // where the main window was
    let cover = CoverView()
    cover.show("Updating Waffles…", detail: detail, button: nil)
    w.contentView = cover
    app.activate(ignoringOtherApps: true)
    w.makeKeyAndOrderFront(nil)
    let until = Date().addingTimeInterval(seconds)
    while Date() < until {
      if let e = app.nextEvent(matching: .any, until: min(until, Date().addingTimeInterval(0.05)), inMode: .default, dequeue: true) { app.sendEvent(e) }
    }
    w.orderOut(nil)
  }
}

// The note, at the bottom of the window: a heading, what changed, Got It.
// White, under a hairline, below the page (never over its composer).
final class NoteBar: NSView {
  var onDismiss: (() -> Void)?
  private let title = NSTextField(labelWithString: "")
  private let lines = NSStackView()

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    lines.orientation = .vertical
    lines.alignment = .leading
    lines.spacing = 0
    let text = NSStackView(views: [title, lines])
    text.orientation = .vertical
    text.alignment = .leading
    text.spacing = 5
    let ok = PaperButton("Got It", target: self, action: #selector(dismiss))
    ok.setAccessibilityLabel("Dismiss the update note")
    let top = NSView()
    top.wantsLayer = true
    top.layer?.backgroundColor = Brand.hairline.cgColor
    for v in [top, text, ok] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; addSubview(v) }
    NSLayoutConstraint.activate([
      top.topAnchor.constraint(equalTo: topAnchor), top.leadingAnchor.constraint(equalTo: leadingAnchor), top.trailingAnchor.constraint(equalTo: trailingAnchor),
      top.heightAnchor.constraint(equalToConstant: 1),
      text.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 28),
      text.topAnchor.constraint(equalTo: topAnchor, constant: 18), text.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -18),
      text.trailingAnchor.constraint(lessThanOrEqualTo: ok.leadingAnchor, constant: -16),
      ok.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -28), ok.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
    setAccessibilityRole(.group)
    setAccessibilityLabel("Update note")
  }
  required init?(coder: NSCoder) { fatalError() }

  override func updateLayer() { layer?.backgroundColor = Brand.paper.cgColor }
  override var wantsUpdateLayer: Bool { true }

  func show(_ n: UpdateNote.Note) {
    // "Updated to Waffles 0.2.0", the name and version in italic.
    title.attributedStringValue = Brand.display(n.title, size: 22, emphasis: "Waffles \(n.version)")
    title.setAccessibilityLabel(n.title)
    lines.arrangedSubviews.forEach { $0.removeFromSuperview() }
    for l in n.lines {
      let t = NSTextField(wrappingLabelWithString: "")
      t.attributedStringValue = Brand.prose(l, color: Brand.ink, lineHeight: 1.5)
      t.preferredMaxLayoutWidth = 760
      t.isSelectable = false
      lines.addArrangedSubview(t)
    }
    isHidden = false
  }

  @objc private func dismiss() { onDismiss?() }
}
