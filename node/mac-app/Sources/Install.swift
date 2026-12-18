// Putting Waffles where it belongs, once, without the install line.
//
// Three ways the app can find itself somewhere it shouldn't stay:
//
//   1. Downloaded in a browser and opened where it landed. macOS runs a
//      quarantined app that hasn't been moved from a read-only copy (App
//      Translocation), where it can't update itself. We copy it into
//      /Applications (or ~/Applications) and start the copy. (The download is
//      left alone: touching ~/Downloads would raise a permission prompt.)
//   2. Named yapping.app: an install from before the rename that just updated
//      itself (the old updater swaps the bundle in place, name and all). We
//      rename the bundle to Waffles.app where it stands. Full Disk Access
//      follows the signature (bundle id + certificate), not the path, so it
//      stays on.
//   3. First run of a copy someone dragged into Applications themselves: no
//      login agent yet.
//
// In each case the hand-over is the same as the install line's last steps:
// ~/.yapping/bin/{waffles,yap} link into the app, `yap service install`
// (re)writes the login agent for this copy and starts it, and this process
// leaves. That runs from a separate session after we exit, so launchd taking
// the old job down doesn't take the hand-over with it.
//
// YAP_NO_SETUP=1 skips all of it (development builds, tests).

import AppKit
import Darwin

enum Install {
  static let name = "Waffles.app"
  private static let fm = FileManager.default
  private static var bundle: URL { Bundle.main.bundleURL }

  // Call before taking the one-app lock. Either returns (nothing to do) or exits.
  static func settle() {
    if AppConfig.env["YAP_NO_SETUP"] == "1" { return }
    let here = bundle
    if here.path.contains("/AppTranslocation/") || (quarantined(here) && !inApplications(here)) {
      return moveToApplications()
    }
    if here.lastPathComponent.lowercased() == "yapping.app" {
      return renameInPlace()
    }
    guard inApplications(here) else { return }
    let agent = agentProgram()
    if agent == nil, !UserDefaults.standard.bool(forKey: "setupDone"), !AppConfig.startedByLaunchd {
      AppConfig.log("first run: setting up the login agent and links")
      return handOver(to: here, login: true, showWindow: true)
    }
    // The login agent starts another copy (say an old yapping.app beside this one): take over from it.
    if let agent, !agent.hasPrefix(here.path + "/"), let other = bundleOf(agent), other.path != here.path, isOurs(other) || !fm.fileExists(atPath: other.path) {
      AppConfig.log("the login agent starts \(other.path); moving it to \(here.path)")
      return handOver(to: here, login: true, showWindow: !AppConfig.background)
    }
  }

  // ── 1. Out of Downloads ─────────────────────────────────────────────────
  private static func moveToApplications() {
    let dir = fm.isWritableFile(atPath: "/Applications") ? URL(fileURLWithPath: "/Applications") : fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let dest = dir.appendingPathComponent(name)
    AppConfig.log("copying the app from \(originalURL(of: bundle)?.path ?? bundle.path) to \(dest.path)")
    let staging = dir.appendingPathComponent(".Waffles-install-\(getpid()).app")
    try? fm.removeItem(at: staging)
    guard Updater.run("/usr/bin/ditto", [bundle.path, staging.path]) == 0 else {
      AppConfig.log("couldn't copy the app into \(dir.path); running from here")
      return
    }
    _ = Updater.run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", staging.path])
    if fm.fileExists(atPath: dest.path) { _ = try? fm.trashItem(at: dest, resultingItemURL: nil) }
    if fm.fileExists(atPath: dest.path) { try? fm.removeItem(at: dest) }
    do { try fm.moveItem(at: staging, to: dest) } catch {
      try? fm.removeItem(at: staging)
      AppConfig.log("couldn't put the app in \(dir.path): \(error.localizedDescription); running from here")
      return
    }
    // The download itself stays where it is: touching ~/Downloads would make macOS
    // ask "Waffles would like to access files in your Downloads folder" (seen on 26.6).
    // Opening it again just lands here again and hands over to the copy in Applications.
    handOver(to: dest, login: true, showWindow: true)
  }

  // ── 2. yapping.app → Waffles.app ────────────────────────────────────────
  private static func renameInPlace() {
    let here = bundle
    let dest = here.deletingLastPathComponent().appendingPathComponent(name)
    if fm.fileExists(atPath: dest.path) {
      // Both? Keep this one (it is the one the login agent runs) under the new name.
      _ = try? fm.trashItem(at: dest, resultingItemURL: nil)
      if fm.fileExists(atPath: dest.path) { try? fm.removeItem(at: dest) }
    }
    lsregister(["-u", here.path]) // so System Settings' lists stop calling it "yapping"
    do { try fm.moveItem(at: here, to: dest) } catch {
      AppConfig.log("couldn't rename \(here.path) to \(name): \(error.localizedDescription); carrying on as it is")
      return
    }
    AppConfig.log("renamed \(here.path) to \(dest.path)")
    // Only start at login if it did before (someone may have switched that off).
    handOver(to: dest, login: agentProgram() != nil, showWindow: !AppConfig.background)
  }

  // ── The hand-over ───────────────────────────────────────────────────────
  private static func handOver(to app: URL, login: Bool, showWindow: Bool) {
    UserDefaults.standard.set(true, forKey: "setupDone")
    try? fm.createDirectory(atPath: AppConfig.home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    if showWindow { UserDefaults.standard.set(true, forKey: "showWindowOnce") }
    UserDefaults.standard.synchronize()
    let yap = app.appendingPathComponent("Contents/MacOS/yap").path
    link(yap)
    // Tell LaunchServices about this copy now, so Full Disk Access and Login Items show "Waffles" and its icon.
    lsregister(["-f", app.path])
    // Older copies of the app elsewhere (yapping.app in either Applications folder).
    for dir in ["/Applications", fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path] {
      for n in ["yapping.app", name] {
        let u = URL(fileURLWithPath: dir).appendingPathComponent(n)
        if u.path != app.path, fm.fileExists(atPath: u.path), isOurs(u) {
          AppConfig.log("moving the old copy at \(u.path) to the Bin")
          _ = try? fm.trashItem(at: u, resultingItemURL: nil)
        }
      }
    }
    let log = Updater.shq(AppConfig.home + "/app.log")
    let start = "/usr/bin/open -g\(showWindow ? "" : " -j") \(Updater.shq(app.path)) --args --background"
    let script = login
      ? "sleep 1; \(Updater.shq(yap)) service install >>\(log) 2>&1 || \(start)"
      : "sleep 1; \(start)"
    var env = AppConfig.env
    env["YAP_HOME"] = AppConfig.home
    env.removeValue(forKey: "YAP_SERVICE_QUIET")
    spawnDetached(["/bin/sh", "-c", script], env: env)
    AppConfig.log("handing over to \(app.path)")
    exit(0)
  }

  // ~/.yapping/bin/waffles and yap, links into this app (the install line makes
  // them; an update or a download fixes them). A real file there is left alone.
  static func link(_ yap: String) {
    let bin = AppConfig.home + "/bin"
    try? fm.createDirectory(atPath: bin, withIntermediateDirectories: true)
    for n in ["waffles", "yap"] {
      let p = bin + "/" + n
      var st = stat()
      if lstat(p, &st) == 0 && (st.st_mode & S_IFMT) != S_IFLNK { continue }
      try? fm.removeItem(atPath: p)
      try? fm.createSymbolicLink(atPath: p, withDestinationPath: yap)
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────
  private static func lsregister(_ args: [String]) {
    _ = Updater.run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", args)
  }

  static func agentProgram() -> String? {
    guard let d = fm.contents(atPath: AppConfig.servicePlist),
          let p = try? PropertyListSerialization.propertyList(from: d, format: nil) as? [String: Any],
          let args = p["ProgramArguments"] as? [String] else { return nil }
    return args.first
  }

  private static func bundleOf(_ exe: String) -> URL? {
    guard let r = exe.range(of: ".app/Contents/MacOS/", options: .backwards) else { return nil }
    return URL(fileURLWithPath: String(exe[..<r.lowerBound]) + ".app")
  }

  private static func isOurs(_ app: URL) -> Bool { Bundle(url: app)?.bundleIdentifier == AppConfig.bundleId }

  private static func inApplications(_ u: URL) -> Bool {
    let parent = u.deletingLastPathComponent().standardizedFileURL.path
    return parent == "/Applications" || parent == fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications").standardizedFileURL.path
  }

  private static func quarantined(_ u: URL) -> Bool {
    getxattr(u.path, "com.apple.quarantine", nil, 0, 0, 0) > 0
  }

  // Where a translocated app really is (Security.framework; not in the headers).
  private static func originalURL(of u: URL) -> URL? {
    guard u.path.contains("/AppTranslocation/"),
          let h = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY),
          let sym = dlsym(h, "SecTranslocateCreateOriginalPathForURL") else { return nil }
    typealias Fn = @convention(c) (CFURL, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Unmanaged<CFURL>?
    let f = unsafeBitCast(sym, to: Fn.self)
    return f(u as CFURL, nil)?.takeRetainedValue() as URL?
  }

  // A process in its own session, so nothing that ends us (launchd, a quit) ends it.
  private static func spawnDetached(_ argv: [String], env: [String: String]) {
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    posix_spawnattr_setflags(&attr, Int16(0x0400)) // POSIX_SPAWN_SETSID
    let cargs = argv.map { strdup($0) } + [nil]
    let cenv = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var pid: pid_t = 0
    let r = posix_spawn(&pid, argv[0], nil, &attr, cargs, cenv)
    if r != 0 { AppConfig.log("couldn't start the hand-over (\(r))") }
    posix_spawnattr_destroy(&attr)
    cargs.forEach { free($0) }
    cenv.forEach { free($0) }
  }
}
