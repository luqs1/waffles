// The move from the product's old name, on this Mac. The folder, the login
// agent and the `waffles` link are moved by the node (`waffles migrate-home
// --from-app`, node/src/rename-migrate.ts), which this asks first, before
// anything reads the home. What only the app can do is here: stop a copy of
// the old app that is still running, and carry its settings over.
//
// The app was signed as dev.luqmaan.yapping with a certificate of that name;
// it is now dev.luqmaan.waffles with its own (docs/ops/mac-identity.md). An
// old app can't update itself to this one, so people reinstall (over the old
// copy, in the same place). macOS sees a new app: Full Disk Access (or Files &
// Folders) and the login item must be allowed again. Settings come across,
// except the earlier answer about reading WhatsApp, so the app asks again with
// its usual walk-through (Permissions.swift) instead of assuming a grant that
// no longer applies, and `setupDone`, so a copy with no login agent sets one up.

import AppKit
import CryptoKit
import Foundation

enum Rename {
  static let oldBundleId = "dev.luqmaan.yapping"
  static var newHome: String { NSHomeDirectory() + "/.waffles" }
  static var oldHome: String { NSHomeDirectory() + "/.yapping" }
  static func isDefault(_ home: String) -> Bool {
    let h = (home as NSString).standardizingPath
    return h == (newHome as NSString).standardizingPath || h == (oldHome as NSString).standardizingPath
  }

  // The default home, after the node has moved it from its old name if need
  // be. If the node can't be asked, whichever folder exists (never moved here).
  static func defaultHome(node: String) -> String {
    let fm = FileManager.default
    if fm.isExecutableFile(atPath: node) {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: node)
      p.arguments = ["migrate-home", "--from-app"]
      var env = ProcessInfo.processInfo.environment
      env.removeValue(forKey: "WAFFLES_HOME")
      p.environment = env
      let out = Pipe()
      p.standardOutput = out
      p.standardError = FileHandle.standardError // app.log
      if (try? p.run()) != nil {
        DispatchQueue.global().asyncAfter(deadline: .now() + 15) { if p.isRunning { p.terminate() } }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let line = String(data: data, encoding: .utf8)?.split(separator: "\n").last.map(String.init) ?? ""
        if p.terminationStatus == 0, line.hasPrefix("/"), fm.fileExists(atPath: line) || line == newHome { return line }
      }
    }
    var dir: ObjCBool = false
    if fm.fileExists(atPath: newHome) { return newHome }
    if fm.fileExists(atPath: oldHome, isDirectory: &dir), dir.boolValue { return oldHome }
    return newHome
  }

  static func id(_ home: String) -> String {
    var h = home
    while h.count > 1 && h.hasSuffix("/") { h.removeLast() }
    return SHA256.hash(data: Data(h.utf8)).map { String(format: "%02x", $0) }.joined().prefix(12).description
  }

  // The old app, if it is still running (opened by hand, or by its login
  // agent): asked to quit, then made to. It holds the same home (its old path
  // is a link to it) and the one-app lock in it.
  static func stopOldApp() {
    let old = NSRunningApplication.runningApplications(withBundleIdentifier: oldBundleId)
    guard !old.isEmpty else { return }
    AppConfig.log("rename: the app from before the rename is running; stopping it")
    for a in old { a.terminate() }
    // (Before the run loop runs isTerminated never changes: ask the kernel.)
    let alive = { (a: NSRunningApplication) in kill(a.processIdentifier, 0) == 0 }
    for _ in 0..<50 { if !old.contains(where: alive) { break }; Thread.sleep(forTimeInterval: 0.1) }
    for a in old where alive(a) { a.forceTerminate() }
  }

  // Once: settings from the old bundle id (a new identity starts with none),
  // and the per-home ones from the old home's id to the new one's.
  static func carrySettings(bundleId: String, home: String) {
    let d = UserDefaults.standard
    if bundleId != oldBundleId, !d.bool(forKey: "rename.settingsCarried"), let old = d.persistentDomain(forName: oldBundleId) {
      for (k, v) in old where !k.hasPrefix("waAccess.") && k != "setupDone" && d.object(forKey: k) == nil { d.set(v, forKey: k) }
      d.set(true, forKey: "rename.settingsCarried")
      AppConfig.log("rename: settings carried over from \(oldBundleId); macOS will ask again for access to WhatsApp's data")
    }
    guard (home as NSString).standardizingPath == (newHome as NSString).standardizingPath else { return }
    let from = id(oldHome), to = id(newHome)
    let oldFrame = "NSWindow Frame yapping.main.\(from)", newFrame = "NSWindow Frame waffles.main.\(to)"
    if let v = d.string(forKey: oldFrame), d.object(forKey: newFrame) == nil { d.set(v, forKey: newFrame) }
  }
}
