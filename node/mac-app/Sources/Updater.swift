// Updates. The server publishes one small file, /dl/waffles-macos.json:
//
//   { "version": "0.3.0", "build": 202612161730, "minOS": "12.0",
//     "arm64": { "file": "Waffles-darwin-arm64.zip", "sha256": "…", "size": 41234567 },
//     "x64":   { "file": "Waffles-darwin-x64.zip",   "sha256": "…", "size": 43234567 },
//     "name": "Waffles", "notes": ["One plain line per change", "…at most three"] }
//
// `notes` and `name` are optional (apps from before them ignore both). The
// notes are kept before the swap and shown once after it (UpdateNote.swift).
// An update installed while the window is open shows "Updating Waffles…" in
// the window for a moment first (never more than ~1.5 s), and so does one
// that renames the app; a quiet one (window closed) just swaps.
//
// We look a minute after launch and every six hours. A newer build is
// downloaded to a temporary folder and checked three ways before anything
// is touched: the size and SHA-256 from the manifest, that it is Waffles
// (same bundle id, sealed and intact), and that it was signed by whoever
// signed the app that is running (its designated requirement), so a server
// that has been taken over can't hand out somebody else's app. Then the
// bundle is swapped in place and the app starts again. With "Update
// Automatically" on (the default) that happens by itself while the window is
// closed; otherwise the menu says "Restart to Update".

import AppKit
import CryptoKit
import Security

final class Updater {
  enum Phase: Equatable {
    case idle
    case checking
    case upToDate
    case downloading(String)
    case ready(String) // verified and waiting: the version
    case failed(String)
  }

  private(set) var phase: Phase = .idle { didSet { if phase != oldValue { onChange?() } } }
  var onChange: (() -> Void)?
  var mayRestartQuietly: () -> Bool = { true }
  var willRelaunch: () -> Void = {}
  // Put "Updating Waffles…" in the window, if it is open; true if it did. (version, big: the name changes)
  var showUpdating: (String, Bool) -> Bool = { _, _ in false }

  private var stagedNotes: [String] = []
  private var stagedName: String?
  private var installing = false

  private var staged: URL?
  private var stagedBuild = 0
  private var timer: Timer?
  private let session = URLSession(configuration: .ephemeral)

  var automatic: Bool {
    get { UserDefaults.standard.object(forKey: "autoUpdate") as? Bool ?? true }
    set { UserDefaults.standard.set(newValue, forKey: "autoUpdate"); if newValue { applyIfQuiet() } }
  }

  func start() {
    cleanLeftovers()
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in self?.check() }
    timer = Timer.scheduledTimer(withTimeInterval: 6 * 3600, repeats: true) { [weak self] _ in self?.check() }
  }

  // The window just closed, or the setting changed: a good moment.
  func applyIfQuiet() {
    if case .ready = phase, automatic, mayRestartQuietly() { install() }
  }

  private var installWhenReady = false

  func check(userAsked: Bool = false, installWhenReady now: Bool = false, server: String? = nil) {
    if now { installWhenReady = true }
    switch phase {
    case .checking, .downloading: return
    case .ready: if userAsked { install() }; return
    default: break
    }
    phase = .checking
    let base = (server ?? AppConfig.server) + "/dl/"
    // (waffles-mac.json is the manifest apps from before the rename read: kept
    // frozen at their last build, since they can't take this identity.)
    var req = URLRequest(url: URL(string: base + "waffles-macos.json")!)
    req.cachePolicy = .reloadIgnoringLocalCacheData
    req.timeoutInterval = 20
    session.dataTask(with: req) { [weak self] data, resp, err in
      DispatchQueue.main.async {
        guard let self else { return }
        guard let data, (resp as? HTTPURLResponse)?.statusCode == 200,
              let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
          return self.phase = userAsked ? .failed("Couldn't reach \(URL(string: AppConfig.server)?.host ?? "the server") to look for updates.") : .idle
        }
        let build = (m["build"] as? NSNumber)?.intValue ?? 0
        let version = m["version"] as? String ?? "?"
        guard build > AppConfig.build else { return self.phase = .upToDate }
        if let min = m["minOS"] as? String, !Self.osAtLeast(min) { return self.phase = .failed("Waffles \(version) needs macOS \(min) or later.") }
        guard let a = m[AppConfig.arch] as? [String: Any], let file = a["file"] as? String, let sha = a["sha256"] as? String,
              let url = URL(string: file, relativeTo: URL(string: base)) else { return self.phase = .failed("The update list has nothing for this Mac.") }
        self.stagedNotes = UpdateNote.clean((m["notes"] as? [Any])?.compactMap { $0 as? String } ?? [])
        self.stagedName = m["name"] as? String
        // The same version number again (a rebuild): name the build, so "Restart to Update to 0.2.0" isn't a riddle.
        let label = version == AppConfig.version ? "\(version) (\(build))" : version
        self.download(url, sha256: sha.lowercased(), size: (a["size"] as? NSNumber)?.intValue, version: label, build: build)
      }
    }.resume()
  }

  private func download(_ url: URL, sha256: String, size: Int?, version: String, build: Int) {
    phase = .downloading(version)
    session.downloadTask(with: url) { [weak self] tmp, resp, err in
      guard let self else { return }
      func fail(_ why: String) { DispatchQueue.main.async { AppConfig.log("update:", why); self.phase = .failed(why) } }
      guard let tmp, (resp as? HTTPURLResponse)?.statusCode == 200 else { return fail("The update didn't download (\(err?.localizedDescription ?? "the server said no")).") }
      do {
        let work = FileManager.default.temporaryDirectory.appendingPathComponent("Waffles-update-\(build)-\(getpid())")
        try? FileManager.default.removeItem(at: work)
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
        let zip = work.appendingPathComponent("Waffles.zip")
        try FileManager.default.moveItem(at: tmp, to: zip)
        let attrs = try FileManager.default.attributesOfItem(atPath: zip.path)
        if let size, (attrs[.size] as? NSNumber)?.intValue != size { return fail("The update is the wrong size; not installing it.") }
        guard try Self.sha256(of: zip) == sha256 else { return fail("The update doesn't match its checksum; not installing it.") }
        guard Self.run("/usr/bin/ditto", ["-x", "-k", zip.path, work.path]) == 0 else { return fail("The update couldn't be unpacked.") }
        let app = work.appendingPathComponent("Waffles.app")
        if let why = Self.whyNotOurs(app) { return fail(why) }
        DispatchQueue.main.async {
          self.staged = app
          self.stagedBuild = build
          self.phase = .ready(version)
          AppConfig.log("update: \(version.hasSuffix("(\(build))") ? version : "\(version) (\(build))") is downloaded and checked")
          if self.installWhenReady { self.install() } else { self.applyIfQuiet() }
        }
      } catch { fail("The update couldn't be prepared: \(error.localizedDescription)") }
    }.resume()
  }

  // Swap the bundle where it stands and start again.
  func install() {
    guard case .ready(let version) = phase, staged != nil, !installing else { return }
    installing = true
    // Say so in the window first, if it's open; then swap.
    let big = stagedName.map { $0 != (Bundle.main.infoDictionary?["CFBundleDisplayName"] as? String ?? AppConfig.appName) } ?? false
    if showUpdating(version, big) {
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.swap(version) }
    } else {
      swap(version)
    }
  }

  private func swap(_ version: String) {
    guard let staged else { installing = false; return }
    let current = Bundle.main.bundleURL
    let parent = current.deletingLastPathComponent()
    let incoming = parent.appendingPathComponent(".Waffles-update-\(stagedBuild).app")
    let outgoing = parent.appendingPathComponent(".Waffles-old-\(getpid()).app")
    let fm = FileManager.default
    do {
      try? fm.removeItem(at: incoming)
      try fm.moveItem(at: staged, to: incoming) // onto the app's own disk, so the swap below is two renames
      try fm.moveItem(at: current, to: outgoing)
      do { try fm.moveItem(at: incoming, to: current) } catch {
        try? fm.moveItem(at: outgoing, to: current)
        throw error
      }
    } catch {
      try? fm.removeItem(at: incoming)
      AppConfig.log("update: couldn't replace the app:", error.localizedDescription)
      installing = false
      phase = .failed("Waffles \(version) is ready, but this Mac wouldn't let the app be replaced. Run the install command again to update.")
      return
    }
    try? fm.removeItem(at: outgoing)
    UpdateNote.keepPending(build: stagedBuild, notes: stagedNotes)
    AppConfig.log("update: installed \(version); starting again")
    relaunch(showWindow: !mayRestartQuietly())
  }

  func relaunch(showWindow: Bool) {
    if showWindow { UserDefaults.standard.set(true, forKey: "showWindowOnce") }
    UserDefaults.standard.synchronize()
    willRelaunch()
    if AppConfig.startedByLaunchd {
      // launchd starts us again after any exit that isn't a clean one.
      exit(75)
    }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    var env = ""
    for k in ["WAFFLES_HOME", "WAFFLES_SERVER", "WAFFLES_PORT"] { if let v = AppConfig.env[k] { env += " --env \(k)=\(Self.shq(v))" } }
    p.arguments = ["-c", "sleep 1; /usr/bin/open -n\(env) \(Self.shq(Bundle.main.bundlePath)) --args --background"]
    try? p.run()
    exit(0)
  }

  // ── Checks ──────────────────────────────────────────────────────────────

  // nil if `app` is a sound copy of Waffles from the same signer (or the next
  // one this build names, WafflesNextSigner); else why not.
  static func whyNotOurs(_ app: URL) -> String? {
    let next = Bundle.main.infoDictionary?["WafflesNextSigner"] as? String ?? ""
    guard let b = Bundle(url: app), b.bundleIdentifier == AppConfig.bundleId else { return "The download isn't Waffles; not installing it." }
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else { return "The update's signature couldn't be read." }
    let strict = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
    var me: SecCode?
    var meStatic: SecStaticCode?
    guard SecCodeCopySelf([], &me) == errSecSuccess, let me, SecCodeCopyStaticCode(me, [], &meStatic) == errSecSuccess, let meStatic else { return "Waffles couldn't read its own signature." }
    var info: CFDictionary?
    SecCodeCopySigningInformation(meStatic, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
    let flags = ((info as? [String: Any])?[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
    let adHoc = flags & 0x2 != 0 // kSecCodeSignatureAdhoc
    if adHoc {
      // An ad-hoc build names no signer, so there is nobody to match: only that the update is intact.
      let st = SecStaticCodeCheckValidity(code, strict, nil)
      return st == errSecSuccess ? nil : "The update is damaged (\(st)); not installing it."
    }
    var mine: SecRequirement?
    guard SecCodeCopyDesignatedRequirement(meStatic, [], &mine) == errSecSuccess, let mine else { return "Waffles couldn't read its own signature." }
    var st = SecStaticCodeCheckValidity(code, strict, mine)
    if st == errSecSuccess { return nil }
    // A planned change of signer (say, to a Developer ID): the running app names who comes next.
    if !next.isEmpty {
      var req: SecRequirement?
      if SecRequirementCreateWithString(next as CFString, [], &req) == errSecSuccess, let req {
        st = SecStaticCodeCheckValidity(code, strict, req)
        if st == errSecSuccess { return nil }
      }
    }
    return "The update wasn't signed by Waffles' maker (\(st)); not installing it."
  }

  static func sha256(of url: URL) throws -> String {
    let fh = try FileHandle(forReadingFrom: url)
    defer { try? fh.close() }
    var h = SHA256()
    while true {
      let d = fh.readData(ofLength: 1 << 20)
      if d.isEmpty { break }
      h.update(data: d)
    }
    return h.finalize().map { String(format: "%02x", $0) }.joined()
  }

  @discardableResult
  static func run(_ exe: String, _ args: [String]) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exe)
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return -1 }
    p.waitUntilExit()
    return p.terminationStatus
  }

  static func shq(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

  static func osAtLeast(_ v: String) -> Bool {
    let p = v.split(separator: ".").map { Int($0) ?? 0 }
    return ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: p.first ?? 0, minorVersion: p.count > 1 ? p[1] : 0, patchVersion: p.count > 2 ? p[2] : 0))
  }

  // An update that was interrupted can leave a hidden bundle beside the app.
  private func cleanLeftovers() {
    let parent = Bundle.main.bundleURL.deletingLastPathComponent()
    for name in (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? [] where [".Waffles-old-", ".Waffles-update-"].contains(where: { name.hasPrefix($0) }) {
      try? FileManager.default.removeItem(at: parent.appendingPathComponent(name))
    }
  }
}
