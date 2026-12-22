// Where things are: the bundle's pieces, the node's home folder, the launchd
// job. Mirrors node/src/paths.ts and node/src/service.ts, so the app and the
// `waffles` command agree about which node they mean.

import AppKit
import CryptoKit

enum AppConfig {
  // From Info.plist (the signing identity).
  static let bundleId = Bundle.main.bundleIdentifier ?? "dev.luqmaan.waffles"
  static let defaultServer = "https://waffles.to"
  static let appName = "Waffles"
  static let defaultPort = 7790

  static let env = ProcessInfo.processInfo.environment
  static let args = CommandLine.arguments

  // ~/.waffles, or WAFFLES_HOME.
  // Kept exactly as given (not resolved): the node names its home by a hash
  // of this same string.
  static let home: String = env["WAFFLES_HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? defaultHome
  static let defaultHome = NSHomeDirectory() + "/.waffles"
  static let isDefaultHome = (home as NSString).standardizingPath == (defaultHome as NSString).standardizingPath

  static let homeId: String = {
    // Node's path.resolve() drops a trailing slash; do the same.
    var h = home
    while h.count > 1 && h.hasSuffix("/") { h.removeLast() }
    return SHA256.hash(data: Data(h.utf8)).map { String(format: "%02x", $0) }.joined().prefix(12).description
  }()

  // The launchd job that starts us at login (service.ts writes it).
  static let launchLabel = "dev.luqmaan.waffles"
  static let serviceLabel = isDefaultHome ? launchLabel : "\(launchLabel).\(homeId)"
  static var servicePlist: String { NSHomeDirectory() + "/Library/LaunchAgents/\(serviceLabel).plist" }
  static var startedByLaunchd: Bool { env["XPC_SERVICE_NAME"] == serviceLabel }

  // The node: the `waffles` binary beside our own executable.
  static let nodeBinary: String = env["WAFFLES_BIN"] ?? Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/waffles").path
  static let sidebarHTML: String = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/ui/sidebar.html").path

  static var version: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0" }
  static var build: Int { Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0") ?? 0 }
  static var arch: String {
    #if arch(arm64)
    return "arm64"
    #else
    return "x64"
    #endif
  }

  static var background: Bool { args.contains("--background") }

  // config.json: which server, and who is signed in.
  static func nodeConfig() -> [String: Any] {
    guard let d = FileManager.default.contents(atPath: home + "/config.json"),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return [:] }
    return j
  }
  static var server: String {
    var s = env["WAFFLES_SERVER"] ?? (nodeConfig()["server"] as? String) ?? defaultServer
    if s.hasSuffix("/") { s = String(s.dropLast()) }
    return s
  }

  // launchd sends our output to app.log, but only when launchd starts us: after an update, or opened
  // by hand, `open` gives us /dev/null and every line is lost. Then app.log is opened here.
  static func keepLog() {
    var out = stat(), null = stat()
    if fstat(STDERR_FILENO, &out) == 0, stat("/dev/null", &null) == 0, out.st_rdev == null.st_rdev, out.st_mode & S_IFMT == S_IFCHR {
      let fd = open(home + "/app.log", O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
      if fd >= 0 { dup2(fd, STDERR_FILENO); close(fd) }
    }
    // macOS's crash report leaves out what an exception said.
    NSSetUncaughtExceptionHandler { e in
      AppConfig.log("crashed: \(e.name.rawValue): \((e.reason ?? "no reason given").prefix(400))")
    }
  }

  static func log(_ items: Any...) {
    let f = ISO8601DateFormatter()
    FileHandle.standardError.write(Data("\(f.string(from: Date())) app: \(items.map { "\($0)" }.joined(separator: " "))\n".utf8))
  }
}

// The app window uses midnight actions and oxblood emphasis on a light page.
enum Brand {
  static let ink = NSColor(srgbRed: 0x15 / 255, green: 0x15 / 255, blue: 0x15 / 255, alpha: 1)
  static let accent = rgb(0x10, 0x1D, 0x38)
  static let paperLight = NSColor.white
  static let paper = paperLight

  // Letter White: white
  // windows, Georgia for display headings with the emphasised words in
  // Georgia Italic oxblood, Helvetica Neue for everything else, mono for
  // step numbers, and a warm stacked-paper panel for the permission steps.
  static let oxblood = rgb(0x73, 0x16, 0x15)
  static let body = rgb(0x41, 0x41, 0x46) // ledes and details
  static let quiet = rgb(0x55, 0x55, 0x55) // a borderless secondary action
  static let panel = rgb(0xFA, 0xF7, 0xEF) // the steps' paper
  static let panelEdge = accent.withAlphaComponent(0.15)
  static let panelUnder = [rgb(0xE5, 0xDF, 0xD3), rgb(0xF6, 0xF2, 0xE9)] // the sheets under it, 4 and 8 pt down and right
  static let hairline = NSColor(srgbRed: 0x21 / 255, green: 0x18 / 255, blue: 0x09 / 255, alpha: 0x20 / 255)

  static func rgb(_ r: Int, _ g: Int, _ b: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
  }

  static func text(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
    let name = weight == .regular ? "HelveticaNeue" : weight == .medium ? "HelveticaNeue-Medium" : "HelveticaNeue-Bold"
    return NSFont(name: name, size: size) ?? .systemFont(ofSize: size, weight: weight)
  }
  static func mono(_ size: CGFloat) -> NSFont { NSFont(name: "Menlo-Regular", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular) }

  // A display heading: Georgia, tight, with `emphasis` (default: the last
  // word) in Georgia Italic oxblood.
  static func display(_ s: String, size: CGFloat, emphasis: String? = nil, align: NSTextAlignment = .natural) -> NSAttributedString {
    let roman = NSFont(name: "Georgia", size: size) ?? .systemFont(ofSize: size)
    let italic = NSFont(name: "Georgia-Italic", size: size) ?? roman
    let p = NSMutableParagraphStyle()
    p.alignment = align
    p.lineBreakMode = .byWordWrapping
    p.minimumLineHeight = (size * 1.1).rounded()
    p.maximumLineHeight = (size * 1.1).rounded()
    let out = NSMutableAttributedString(string: s, attributes: [.font: roman, .foregroundColor: ink, .kern: -0.045 * size, .paragraphStyle: p])
    let em = emphasis ?? s.split(separator: " ").last.map(String.init)
    if let em, let r = s.range(of: em, options: .backwards) {
      out.addAttributes([.font: italic, .foregroundColor: oxblood], range: NSRange(r, in: s))
    }
    return out
  }

  // Body copy: Helvetica Neue at a 1.4 line height.
  static func prose(_ s: String, size: CGFloat = 13, color: NSColor = body, lineHeight: CGFloat = 1.4, align: NSTextAlignment = .natural) -> NSAttributedString {
    let p = NSMutableParagraphStyle()
    p.alignment = align
    p.lineBreakMode = .byWordWrapping
    p.minimumLineHeight = (size * lineHeight).rounded()
    p.maximumLineHeight = (size * lineHeight).rounded()
    return NSAttributedString(string: s, attributes: [.font: text(size), .foregroundColor: color, .paragraphStyle: p])
  }

  // Button titles in Helvetica Neue. `primary`: the midnight fill with a white title.
  static func style(_ b: NSButton, primary: Bool = false, color: NSColor = ink) {
    b.font = text(13, primary ? .bold : .medium)
    b.attributedTitle = NSAttributedString(string: b.title, attributes: [.font: b.font!, .foregroundColor: primary ? NSColor.white : color])
    if b.isBordered {
      b.bezelStyle = .rounded
      b.bezelColor = primary ? accent : paper // secondary: white, as on paper
      if #available(macOS 26.0, *) { b.borderShape = .roundedRectangle } // 7 pt corners, not a capsule
    }
  }
}

// A midnight or white button with a hairline edge, 7 pt corners and a
// soft shadow (Tahoe draws a white bezel with no edge at all). Still an
// NSButton: Return/Space, the focus ring (drawn to its shape) and VoiceOver
// work as for any button.
final class PaperButton: NSButton {
  private var primary = false
  private var fill: NSColor {
    if primary { return isHighlighted ? Brand.rgb(0x21, 0x36, 0x5B) : Brand.accent }
    return isHighlighted ? Brand.rgb(0xF4, 0xF1, 0xEC) : Brand.paper
  }
  convenience init(_ title: String, target: AnyObject?, action: Selector?, primary: Bool = false) {
    self.init(frame: .zero)
    self.primary = primary
    self.title = title
    self.target = target
    self.action = action
    isBordered = false
    wantsLayer = true
    focusRingType = .exterior
    Brand.style(self, primary: primary)
    translatesAutoresizingMaskIntoConstraints = false
    heightAnchor.constraint(equalToConstant: 30).isActive = true
  }
  override var intrinsicContentSize: NSSize { let s = super.intrinsicContentSize; return NSSize(width: s.width + 26, height: 30) }
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    guard let l = layer else { return }
    l.backgroundColor = fill.cgColor
    l.cornerRadius = 7
    l.borderWidth = 1
    l.borderColor = NSColor(white: 0, alpha: 0.13).cgColor
    l.shadowColor = NSColor.black.cgColor
    l.shadowOpacity = 0.06
    l.shadowOffset = CGSize(width: 0, height: -2)
    l.shadowRadius = 2
    l.masksToBounds = false
  }
  override var isHighlighted: Bool {
    didSet { layer?.backgroundColor = fill.cgColor }
  }
  override var focusRingMaskBounds: NSRect { bounds }
  override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7).fill() }
}

// The permission steps' paper: a warm rounded panel with two sheets peeking
// out under it, 4 and 8 pt down and to the right. The view is 8 pt wider and
// taller than the panel itself, to hold them.
final class StackedPanel: NSView {
  static let under: CGFloat = 8
  let content = NSView()
  init(inset: NSEdgeInsets) {
    super.init(frame: .zero)
    content.translatesAutoresizingMaskIntoConstraints = false
    addSubview(content)
    NSLayoutConstraint.activate([
      content.topAnchor.constraint(equalTo: topAnchor, constant: inset.top),
      content.leadingAnchor.constraint(equalTo: leadingAnchor, constant: inset.left),
      content.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -(inset.right + Self.under)),
      content.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -(inset.bottom + Self.under)),
    ])
  }
  required init?(coder: NSCoder) { fatalError() }
  override var isFlipped: Bool { true }
  override func draw(_ dirtyRect: NSRect) {
    let r = NSRect(x: 0, y: 0, width: bounds.width - Self.under, height: bounds.height - Self.under)
    for (i, c) in Brand.panelUnder.enumerated().reversed() {
      let d = CGFloat(i + 1) * 4
      c.setFill()
      NSBezierPath(roundedRect: r.offsetBy(dx: d, dy: d), xRadius: 9, yRadius: 9).fill()
    }
    Brand.panel.setFill()
    let top = NSBezierPath(roundedRect: r, xRadius: 9, yRadius: 9)
    top.fill()
    Brand.panelEdge.setStroke()
    let edge = NSBezierPath(roundedRect: r.insetBy(dx: 0.5, dy: 0.5), xRadius: 8.5, yRadius: 8.5)
    edge.lineWidth = 1
    edge.stroke()
  }
}

extension Brand {

  // The "ff" mark, one colour, as a template (macOS tints it for the menu
  // bar). Drawn by make-icon.swift into Resources/MenuIcon(@2x).png.
  // Paused: the same mark, faded.
  private static let mark: NSImage? = {
    let r = Bundle.main.resourceURL
    let img = NSImage(size: NSSize(width: 18, height: 18))
    for name in ["MenuIcon.png", "MenuIcon@2x.png"] {
      if let rep = r.flatMap({ NSImageRep(contentsOf: $0.appendingPathComponent(name)) }) { rep.size = NSSize(width: 18, height: 18); img.addRepresentation(rep) }
    }
    if img.representations.isEmpty { return nil }
    img.isTemplate = true
    return img
  }()

  static func menuBarIcon(hollowDot: Bool = false) -> NSImage {
    guard let mark else { return NSImage(size: NSSize(width: 18, height: 18)) }
    if !hollowDot { return mark }
    let faded = NSImage(size: mark.size, flipped: false) { r in mark.draw(in: r, from: .zero, operation: .sourceOver, fraction: 0.45); return true }
    faded.isTemplate = true
    return faded
  }
}
