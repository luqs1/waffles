// Waffles.app (was yapping.app): the node with a face.
//
// The app is what runs all the time. It starts at login (a launchd agent
// that runs this executable with --background), keeps the node (`yap`, beside
// this executable) running as its child, sits in the menu bar, and has a
// window with every chat in it. Because the node is the app's child, macOS
// shows one name for all of it: yapping.
//
//   yapping                 open the window
//   yapping --background    no window: menu bar only (how login starts it)
//   yapping --probe         print whether yapping has Full Disk Access (never raises a prompt), and exit
//   yapping --background --self-check   print the menu while running, paused and resumed, then quit
//   yapping --check-update <path to a yapping.app>   would the updater accept it? (for build.sh)
//   yapping --snapshot <url> <png> [w h]             render a page in the window and save a picture
//   yapping --snapshot-guide choose|blocked|every <png>   the Full Disk Access walk-through, as a picture

import AppKit

if AppConfig.args.contains("--probe") {
  print(Permissions.probeJSON())
  exit(0)
}
if AppConfig.args.contains("--version") {
  print("\(AppConfig.version) (\(AppConfig.build))")
  exit(0)
}
if let i = AppConfig.args.firstIndex(of: "--check-update"), AppConfig.args.count > i + 1 {
  if let why = Updater.whyNotOurs(URL(fileURLWithPath: AppConfig.args[i + 1])) { print("no: \(why)"); exit(1) }
  print("yes")
  exit(0)
}

// In the wrong place, or under the old name? Move, then hand over (Install.swift).
if !ShellWindow.offscreen && !AppConfig.args.contains("--self-check") { Install.settle() }

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private var statusItem: NSStatusItem!
  private let node = NodeSupervisor()
  private let updater = Updater()
  private var permissions: PermissionController!
  private var main: MainWindowController?
  private var lockFD: Int32 = -1
  private var quitFromMenu = false
  private var permissionShownOnce = false
  private var chooseShownOnce = false
  private var grantedAt: Date?
  private var relaunchedForGrant = false
  private var lastAccessCheck = Date.distantPast
  private var lastAccessKey = ""
  private var signals: [DispatchSourceSignal] = []
  private let showNote = Notification.Name("\(AppConfig.bundleId).show.\(AppConfig.homeId)")

  // ── Launch ──────────────────────────────────────────────────────────────

  func applicationWillFinishLaunching(_ notification: Notification) {
    NSApp.appearance = NSAppearance(named: .aqua) // light only, like the brand
    // One app per home. A second launch hands over to the first and leaves.
    if ShellWindow.offscreen { _ = NSApp.setActivationPolicy(.accessory); return }
    try? FileManager.default.createDirectory(atPath: AppConfig.home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    lockFD = open(AppConfig.home + "/app.lock", O_CREAT | O_RDWR, 0o600)
    if lockFD < 0 || flock(lockFD, LOCK_EX | LOCK_NB) != 0 {
      if !AppConfig.background { DistributedNotificationCenter.default().postNotificationName(showNote, object: nil, userInfo: nil, deliverImmediately: true) }
      exit(0)
    }
    NSApp.setActivationPolicy(AppConfig.background || ShellWindow.offscreen ? .accessory : .regular)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    if !ShellWindow.offscreen {
      // One line per start, for whoever reads app.log: which copy, and whether macOS lets it read other apps' data.
      AppConfig.log("Waffles \(AppConfig.version) (\(AppConfig.build)) started from \(Bundle.main.bundlePath)\(AppConfig.startedByLaunchd ? " by launchd" : ""); Full Disk Access: \(Permissions.hasFullDiskAccess().map { $0 ? "on" : "off" } ?? "can't tell on this macOS")")
    }
    NSApp.mainMenu = buildMainMenu()
    permissions = PermissionController(
      // Full Disk Access just went on: a fresh node reads without being asked.
      onGranted: { [weak self] in self?.grantedAt = Date(); self?.node.restart() },
      // They chose the system question: let the node read now (macOS asks).
      onAskEachTime: { [weak self] in self?.node.restart() },
      // macOS 27: back from Files & Folders. Reading again asks nothing there, so just try.
      onReturned: { [weak self] in
        guard let self, Permissions.route == .filesAndFolders, self.permissions.need == .blocked else { return }
        self.node.restart()
      })
    // On macOS 15–26 the node doesn't touch WhatsApp until the person has
    // chosen how (Permissions.swift); after that it reads as usual.
    node.extraEnv = { Permissions.shouldHold(fullDiskAccess: Permissions.hasFullDiskAccess()) ? ["YAP_WA_HOLD": "1"] : [:] }
    if ShellWindow.offscreen { return takePictures() }
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem.button?.image = Brand.menuBarIcon()
    statusItem.button?.toolTip = "Waffles"
    let menu = NSMenu()
    menu.delegate = self
    menu.autoenablesItems = false
    statusItem.menu = menu

    permissions.onChange = { [weak self] in self?.refresh() }
    node.onChange = { [weak self] in self?.refresh() }
    updater.onChange = { [weak self] in self?.refresh() }
    updater.mayRestartQuietly = { [weak self] in !(self?.main?.isVisible ?? false) }
    updater.willRelaunch = { [weak self] in self?.node.shutdown() }

    // launchd, the installer and `kill` say SIGTERM: quit properly, taking the node with us.
    for sig in [SIGTERM, SIGINT] {
      signal(sig, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
      src.setEventHandler { [weak self] in self?.quit() }
      src.resume()
      signals.append(src)
    }

    // `kill -USR1 <pid>`: look for an update now, and install it if there is one.
    signal(SIGUSR1, SIG_IGN)
    let usr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    usr1.setEventHandler { [weak self] in self?.updater.check(userAsked: true, installWhenReady: true) }
    usr1.resume()
    signals.append(usr1)

    DistributedNotificationCenter.default().addObserver(forName: showNote, object: nil, queue: .main) { [weak self] _ in self?.showWindow() }

    node.start()
    updater.start()
    if AppConfig.args.contains("--self-check") { return selfCheck() }
    if !AppConfig.background || UserDefaults.standard.bool(forKey: "showWindowOnce") {
      UserDefaults.standard.removeObject(forKey: "showWindowOnce")
      showWindow()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showWindow()
    return true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  // ⌘Q in the window: most people mean "close this", not "stop giving Claude
  // my chats". Ask once which they want. Logging out or shutting down never asks.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    let system = NSAppleEventManager.shared().currentAppleEvent?.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason)) != nil
    if quitFromMenu || system || node.state == .paused { return .terminateNow }
    // Asked to quit while somebody else is in front: System Settings, after
    // Full Disk Access was switched on ("Quit & Reopen", "Quit Now"). Come
    // back by ourselves, so the new permission takes and nothing stops.
    if !NSApp.isActive {
      if permissions.isVisible || grantedAt != nil { updater.relaunch(showWindow: false) }
      return .terminateNow
    }
    let key = "quitChoice"
    if let c = UserDefaults.standard.string(forKey: key) {
      if c == "quit" { return .terminateNow }
      main?.window.close()
      return .terminateCancel
    }
    let a = NSAlert()
    a.messageText = "Keep Waffles running?"
    a.informativeText = "Waffles keeps your chats ready for your AI while it runs in the menu bar. If you quit, your AI can't see new messages until you open Waffles again."
    a.addButton(withTitle: "Keep Running")
    a.addButton(withTitle: "Quit")
    a.showsSuppressionButton = true
    a.suppressionButton?.title = "Do this every time"
    let quit = a.runModal() == .alertSecondButtonReturn
    if a.suppressionButton?.state == .on { UserDefaults.standard.set(quit ? "quit" : "keep", forKey: key) }
    if quit { return .terminateNow }
    main?.window.close()
    return .terminateCancel
  }

  func applicationWillTerminate(_ notification: Notification) { node.shutdown() }

  // ── Window ──────────────────────────────────────────────────────────────

  @objc func showWindow() {
    if main == nil {
      let m = MainWindowController()
      m.onResume = { [weak self] in self?.node.resume() }
      m.onVisibility = { [weak self] visible in if !visible { self?.updater.applyIfQuiet() } }
      main = m
    }
    main?.update(node: node)
    main?.show()
  }

  @objc func reloadWindow() {
    main?.reload()
    main?.update(node: node)
  }

  // ── State ───────────────────────────────────────────────────────────────

  // What the node says is wrong with WhatsApp's database, if anything.
  private var whatsappProblem: String? {
    guard let w = node.whatsapp else { return nil }
    // The node's `problem` (the same as error.code): wa_db_unreadable, wa_not_installed, wa_not_signed_in, wa_read_failed.
    for k in ["problem", "code", "reason"] { if let v = w[k] as? String, v.hasPrefix("wa_") { return v } }
    if let r = w["reason"] as? String, r.contains("Full Disk Access") { return "wa_db_unreadable" }
    return nil
  }
  private var whatsappReading: Bool { (node.whatsapp?["status"] as? String) == "linked" }

  private func refresh() {
    main?.update(node: node)
    statusItem.button?.image = Brand.menuBarIcon(hollowDot: node.state != .running)
    statusItem.button?.appearsDisabled = node.state == .paused

    // Does WhatsApp need Full Disk Access? Asked when the node's answer
    // changes, and now and then. The walk-through opens by itself only
    // twice: whenever macOS has refused the read (once per run), and the
    // first time ever that macOS is going to keep asking. After that it
    // waits in the menu.
    guard node.state == .running, !node.external, node.whatsapp != nil else { return }
    // Switched on, node restarted, still refused: this run of the app is
    // what macOS judged. Start the whole app again, once.
    if let g = grantedAt, whatsappProblem == "wa_db_unreadable", !relaunchedForGrant, Date().timeIntervalSince(g) > 4, Date().timeIntervalSince(g) < 60 {
      relaunchedForGrant = true
      AppConfig.log("Full Disk Access is on but the node still can't read; starting the app again")
      return updater.relaunch(showWindow: false)
    }
    let key = "\(whatsappProblem ?? "-")/\(whatsappReading)/\(node.user != nil)"
    guard key != lastAccessKey || Date().timeIntervalSince(lastAccessCheck) > 300 else { return }
    lastAccessKey = key
    lastAccessCheck = Date()
    permissions.update(problem: whatsappProblem, reading: whatsappReading) { [weak self] need in
      guard let self else { return }
      switch need {
      case .choose:
        // The first time WhatsApp can come in, and nothing has been read yet:
        // the moment to explain and ask. Once signed in, once per run.
        if self.node.user != nil, !self.chooseShownOnce { self.chooseShownOnce = true; self.permissions.show() }
      case .blocked:
        if !self.permissionShownOnce { self.permissionShownOnce = true; self.permissions.show() }
      case .everyLaunch:
        // Not for someone who chose "Ask Each Time" with the reasons in front of them.
        if Permissions.choice != "ask", !UserDefaults.standard.bool(forKey: "fdaGuideShown") {
          UserDefaults.standard.set(true, forKey: "fdaGuideShown")
          self.permissions.show()
        }
      case .none: break
      }
    }
  }

  private func statusLines() -> [String] {
    var out: [String] = []
    switch node.state {
    case .paused: out.append("Paused: nothing is being read")
    case .missing: out.append("The node is missing from the app")
    case .starting: out.append("Starting…")
    case .running:
      if let u = node.user, let name = u["name"] as? String {
        out.append("Signed in as \(name)")
        out.append(node.health?.connected == true ? "Connected" : "Not connected to the server yet")
      } else {
        out.append("Not signed in yet")
      }
      if permissions.need == .blocked {
        out.append("WhatsApp: macOS won't let Waffles read it")
      } else if permissions.need == .choose || whatsappProblem == "wa_needs_access" {
        out.append("WhatsApp: waiting for you to let Waffles read it")
      } else if let w = node.whatsapp {
        switch w["status"] as? String {
        case "linked":
          // Import progress, when the node reports it.
          if let p = w["import"] as? [String: Any], let done = p["done"] as? Int, let total = p["total"] as? Int, total > 0, done < total {
            out.append("WhatsApp: bringing in all history, \(done) of \(total)")
          } else if (w["stalled"] as? [String: Any])?["code"] as? String == "wa_app_closed" {
            out.append("WhatsApp: open WhatsApp so new messages come in")
          } else if whatsappProblem == "wa_read_failed" {
            out.append("WhatsApp: couldn't be read just now")
          } else {
            out.append("WhatsApp: reading from this Mac")
          }
        default:
          switch whatsappProblem {
          case "wa_not_installed": out.append("WhatsApp: the Mac app isn't installed")
          case "wa_not_signed_in": out.append("WhatsApp: open it and sign in")
          default: out.append("WhatsApp: not switched on")
          }
        }
      }
      out.append(contentsOf: otherSourceLines())
      if let a = agentLine() { out.append(a) }
      if node.external { out.append("Running outside the app (an older install)") }
    }
    return out
  }

  // Slack, Teams and email, once the person has connected them: one line each
  // (the node's `status` lists the bridges that are on). Off ones say nothing.
  private func otherSourceLines() -> [String] {
    guard let bridges = node.status?["bridges"] as? [String: Any] else { return [] }
    var out: [String] = []
    for (key, name) in [("slack", "Slack"), ("teams", "Teams"), ("email", "Email")] {
      guard let b = bridges[key] as? [String: Any], (b["status"] as? String) == "linked" else { continue }
      let stalled = (b["stalled"] as? [String: Any])?["code"] as? String
      if let p = b["import"] as? [String: Any], let done = p["done"] as? Int, let total = p["total"] as? Int, total > 0, done < total {
        out.append("\(name): importing \(done) of \(total)")
      } else if let code = stalled, code.hasSuffix("_app_closed") {
        out.append("\(name): open \(key == "email" ? "Mail" : name) so new messages come in")
      } else if stalled != nil || b["error"] is [String: Any] {
        out.append("\(name): couldn't be read just now")
      } else {
        out.append("\(name): reading (read-only)")
      }
    }
    return out
  }

  // The always-on agent (node `agent` / `yap agent`): one line, from the node's status.
  private var agent: [String: Any]? { node.status?["agent"] as? [String: Any] }
  private func agentLine() -> String? {
    guard let a = agent else { return nil }
    guard a["on"] as? Bool == true else { return "Agent: off" }
    if a["problem"] is String { return "Agent: needs Claude Code installed" }
    let t = a["today"] as? [String: Any] ?? [:]
    let turns = t["turns"] as? Int ?? 0, cap = t["turnsPerDay"] as? Int ?? 0
    if let over = a["over"] as? String { return "Agent: resting till tomorrow (\(over))" }
    if a["working"] is String { return "Agent: working · \(turns) of \(cap) turns today" }
    if (a["quiet"] as? [String: Any])?["now"] as? Bool == true { return "Agent: quiet hours · \(turns) of \(cap) turns today" }
    return "Agent: on · \(turns) of \(cap) turns today"
  }

  // ── Menu bar ────────────────────────────────────────────────────────────

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    func add(_ title: String, _ action: Selector?, key: String = "", enabled: Bool = true, on: Bool = false) {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
      i.target = self
      i.isEnabled = enabled && action != nil
      i.state = on ? .on : .off
      menu.addItem(i)
    }
    for line in statusLines() { add(line, nil) }
    menu.addItem(.separator())
    add("Open Waffles", #selector(showWindow), key: "o")
    switch permissions.need {
    case .blocked, .choose: add("Let Waffles Read WhatsApp…", #selector(showPermission))
    case .everyLaunch: add("Stop macOS Asking Every Time…", #selector(showPermission))
    case .none: break
    }
    if let a = agent, node.state == .running {
      menu.addItem(.separator())
      let digest = a["digest"] as? Int ?? 0
      if digest > 0 { add("Your Agent Picked Up \(digest) Thing\(digest == 1 ? "" : "s")…", #selector(showWindow)) }
      add("Always-On Agent", #selector(toggleAgent), on: a["on"] as? Bool == true)
    }
    menu.addItem(.separator())
    if node.state == .paused {
      add("Resume", #selector(togglePause))
    } else {
      add("Pause", #selector(togglePause), enabled: !node.external)
    }
    add("Start at Login", #selector(toggleLogin), on: FileManager.default.fileExists(atPath: AppConfig.servicePlist))
    menu.addItem(.separator())
    switch updater.phase {
    case .ready(let v): add("Restart to Update to \(v)", #selector(installUpdate))
    case .downloading(let v): add("Downloading Waffles \(v)…", nil)
    case .checking: add("Looking for updates…", nil)
    case .upToDate: add("Waffles \(AppConfig.version) is up to date", #selector(checkUpdate))
    case .failed(let why):
      add(why, nil)
      add("Check for Updates…", #selector(checkUpdate))
    case .idle: add("Check for Updates…", #selector(checkUpdate))
    }
    add("Update Automatically", #selector(toggleAuto), on: updater.automatic)
    menu.addItem(.separator())
    add("Quit Waffles", #selector(quit), key: "q")
  }

  @objc private func showPermission() { permissions.show() }
  // The kill switch, from the menu: the node stops any turn in flight at once.
  @objc private func toggleAgent() {
    guard let base = node.health?.base else { return }
    let on = agent?["on"] as? Bool == true
    node.api.rpc(base, "agent", ["op": on ? "off" : "on"]) { [weak self] _ in self?.node.refreshNow() }
  }
  @objc private func togglePause() { node.state == .paused ? node.resume() : node.pause() }
  @objc private func checkUpdate() { updater.check(userAsked: true) }
  @objc private func installUpdate() { updater.install() }
  @objc private func toggleAuto() { updater.automatic.toggle() }
  @objc private func quit() {
    quitFromMenu = true
    NSApp.terminate(nil)
  }

  // Start at login is the launchd agent `yap service install` writes. From
  // here it only writes or removes the file (YAP_SERVICE_QUIET): loading it
  // now would start a second copy of us, and unloading it would stop this one.
  @objc private func toggleLogin() {
    let on = FileManager.default.fileExists(atPath: AppConfig.servicePlist)
    let p = Process()
    p.executableURL = URL(fileURLWithPath: AppConfig.yapBinary)
    p.arguments = ["service", on ? "uninstall" : "install"]
    var env = AppConfig.env
    env["YAP_HOME"] = AppConfig.home
    env["YAP_SERVICE_QUIET"] = "1"
    p.environment = env
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try? p.run()
    p.waitUntilExit()
  }

  // ── Main menu (so ⌘C, ⌘V, ⌘W, ⌘R work in the window) ─────────────────────

  private func buildMainMenu() -> NSMenu {
    let bar = NSMenu()
    func sub(_ title: String, _ items: [NSMenuItem]) {
      let m = NSMenu(title: title)
      items.forEach { m.addItem($0) }
      let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
      i.submenu = m
      bar.addItem(i)
    }
    func item(_ t: String, _ a: Selector?, _ k: String = "", mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: t, action: a, keyEquivalent: k)
      i.keyEquivalentModifierMask = mods
      i.target = target
      return i
    }
    sub("Waffles", [
      item("About Waffles", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
      item("Check for Updates…", #selector(checkUpdate), target: self),
      .separator(),
      item("Hide Waffles", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", mods: [.command, .option]),
      .separator(),
      item("Quit Waffles", #selector(NSApplication.terminate(_:)), "q"),
    ])
    sub("Edit", [
      item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", mods: [.command, .shift]), .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    sub("View", [
      item("Reload", #selector(reloadWindow), "r", target: self),
      item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", mods: [.command, .control]),
    ])
    let win = NSMenu(title: "Window")
    [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Close", #selector(NSWindow.performClose(_:)), "w"), .separator(),
     item("Waffles", #selector(showWindow), "0", target: self)].forEach { win.addItem($0) }
    let wi = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
    wi.submenu = win
    bar.addItem(wi)
    NSApp.windowsMenu = win
    return bar
  }

  private func takePictures() {
    if let i = AppConfig.args.firstIndex(of: "--snapshot"), AppConfig.args.count > i + 2 { snapshot(Array(AppConfig.args[(i + 1)...])) }
    // `--render-guide choose|blocked|every <png>`: the same, drawn off screen (no screen capture, no window shown).
    if let i = AppConfig.args.firstIndex(of: "--render-guide"), AppConfig.args.count > i + 2 {
      let kind = AppConfig.args[i + 1]
      let ok = permissions.renderPNG(kind == "blocked" ? .blocked : kind == "choose" ? .choose : .everyLaunch, to: AppConfig.args[i + 2])
      print(ok ? "wrote \(AppConfig.args[i + 2])" : "couldn't draw the guide")
      exit(ok ? 0 : 1)
    }
    if let i = AppConfig.args.firstIndex(of: "--snapshot-guide"), AppConfig.args.count > i + 2 {
      let kind = AppConfig.args[i + 1]
      permissions.showForSnapshot(kind == "blocked" ? .blocked : kind == "choose" ? .choose : .everyLaunch)
      capture(permissions.windowNumber, AppConfig.args[i + 2], after: 1.5)
    }
  }

  // `yapping --background --self-check`: start as usual, print what the menu
  // says once the node is up, pause, print, resume, print, quit. For build.sh
  // and for checking a build without clicking anything.
  private func selfCheck() {
    func dump(_ label: String) {
      menuNeedsUpdate(statusItem.menu!)
      print("── \(label)")
      for i in statusItem.menu!.items { print(i.isSeparatorItem ? "   ────" : "   \(i.state == .on ? "✓" : " ") \(i.title)\(i.isEnabled ? "" : "   (info)")") }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
      dump("running")
      self.togglePause()
      dump("paused")
      self.togglePause()
      DispatchQueue.main.asyncAfter(deadline: .now() + 7) {
        dump("resumed")
        self.quit()
      }
    }
  }

  // ── Pictures for the README (`--snapshot <url> <png> [w h]`) ─────────────

  private func snapshot(_ a: [String]) {
    guard let url = URL(string: a[0]) else { exit(2) }
    let out = a[1]
    showWindow()
    guard let main else { exit(2) }
    if a.count > 3, let w = Double(a[2]), let h = Double(a[3]) { main.window.setContentSize(NSSize(width: w, height: h)) }
    main.loadForSnapshot(url)
    capture(main.window.windowNumber, out, after: 4)
  }

  private func capture(_ window: Int, _ out: String, after: TimeInterval) {
    DispatchQueue.main.asyncAfter(deadline: .now() + after) {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
      p.arguments = ["-x", "-o", "-l", "\(window)", out]
      try? p.run()
      p.waitUntilExit()
      print(FileManager.default.fileExists(atPath: out) ? "wrote \(out)" : "screencapture couldn't save \(out)")
      exit(0)
    }
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
