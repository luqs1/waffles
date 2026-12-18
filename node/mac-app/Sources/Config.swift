// Where things are: the bundle's pieces, the node's home folder, the launchd
// job. Mirrors node/src/paths.ts and node/src/service.ts, so the app and the
// `yap` command agree about which node they mean.

import AppKit
import CryptoKit

enum AppConfig {
  static let bundleId = "dev.luqmaan.yapping"
  static let defaultServer = "https://waffles.to"
  static let fallbackServer = "https://yap.luqmaan.dev" // the same server, under its old name
  static let appName = "Waffles"
  static let defaultPort = 7790

  static let env = ProcessInfo.processInfo.environment
  static let args = CommandLine.arguments

  // ~/.yapping, or YAP_HOME. Kept exactly as given (not resolved): the node
  // names its home by a hash of this same string.
  static let home: String = env["YAP_HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? (NSHomeDirectory() + "/.yapping")
  static let isDefaultHome = (home as NSString).standardizingPath == ((NSHomeDirectory() + "/.yapping") as NSString).standardizingPath

  static let homeId: String = {
    // Node's path.resolve() drops a trailing slash; do the same.
    var h = home
    while h.count > 1 && h.hasSuffix("/") { h.removeLast() }
    return SHA256.hash(data: Data(h.utf8)).map { String(format: "%02x", $0) }.joined().prefix(12).description
  }()

  // The launchd job that starts us at login (service.ts writes it).
  static let serviceLabel = isDefaultHome ? bundleId : "\(bundleId).\(homeId)"
  static var servicePlist: String { NSHomeDirectory() + "/Library/LaunchAgents/\(serviceLabel).plist" }
  static var startedByLaunchd: Bool { env["XPC_SERVICE_NAME"] == serviceLabel }

  // The node: the `yap` binary beside our own executable.
  static let yapBinary: String = env["YAP_BIN"] ?? Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/yap").path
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
    var s = env["YAP_SERVER"] ?? (nodeConfig()["server"] as? String) ?? defaultServer
    if s.hasSuffix("/") { s = String(s.dropLast()) }
    // Nothing named: waffles.to, or the old address while waffles.to doesn't answer. The
    // node decides (node/src/paths.ts probeServer) and keeps its answer in server-reach.json.
    if env["YAP_SERVER"] == nil, s == defaultServer,
       let d = FileManager.default.contents(atPath: home + "/server-reach.json"),
       let r = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
       let reached = r["server"] as? String, let at = (r["at"] as? NSNumber)?.doubleValue,
       Date().timeIntervalSince1970 * 1000 - at < 30 * 60_000 {
      return reached
    }
    return s
  }

  static func log(_ items: Any...) {
    let f = ISO8601DateFormatter()
    FileHandle.standardError.write(Data("\(f.string(from: Date())) app: \(items.map { "\($0)" }.joined(separator: " "))\n".utf8))
  }
}

// Brand colours (~/labs/waffles-launch/brand: letters #151515, accent #FF9459
// on white). Light only: the window is always the light page.
enum Brand {
  static let ink = NSColor(srgbRed: 0x15 / 255, green: 0x15 / 255, blue: 0x15 / 255, alpha: 1)
  static let accent = NSColor(srgbRed: 0xFF / 255, green: 0x94 / 255, blue: 0x59 / 255, alpha: 1)
  static let paperLight = NSColor.white
  static let paper = paperLight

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
