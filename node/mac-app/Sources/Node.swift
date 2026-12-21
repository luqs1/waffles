// The node, as our child. The app starts `waffles daemon` (the binary beside our
// executable), keeps it running, and talks to its local API. Because the
// node is the app's child, macOS counts what it reads as Waffles.app reading
// it: one name in System Settings, one permission. It is the only node on
// this Mac allowed to read WhatsApp (WAFFLES_APP); every other `waffles` proxies to it.

import Foundation

struct NodeHealth {
  var version = ""
  var connected = false
  var signedIn = false
  var base = ""
  var ready = true // false while the node is still starting (it answers 503)
}

// The local API on 127.0.0.1 (node/src/api.ts).
final class LocalAPI {
  private let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 4
    c.connectionProxyDictionary = [:] // loopback never goes through a proxy
    return URLSession(configuration: c)
  }()

  // The port the node wrote down, then the default (as client.ts does).
  func ports() -> [Int] {
    var out: [Int] = []
    if let d = FileManager.default.contents(atPath: AppConfig.home + "/api.json"),
       let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let p = j["port"] as? Int, p > 0 { out.append(p) }
    let fallback = Int(AppConfig.env["WAFFLES_PORT"] ?? "") ?? AppConfig.defaultPort
    if !out.contains(fallback) { out.append(fallback) }
    return out
  }

  var nodePid: Int32? {
    guard let d = FileManager.default.contents(atPath: AppConfig.home + "/api.json"),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let p = j["pid"] as? Int else { return nil }
    return Int32(p)
  }

  var token: String {
    (try? String(contentsOfFile: AppConfig.home + "/local-token", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  // Is this home's node answering? Calls back on the main queue.
  func health(_ done: @escaping (NodeHealth?) -> Void) {
    var left = ports()
    func next() {
      guard !left.isEmpty else { return DispatchQueue.main.async { done(nil) } }
      let base = "http://127.0.0.1:\(left.removeFirst())"
      session.dataTask(with: URL(string: base + "/health")!) { data, _, _ in
        guard let data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (j["app"] as? String) == "waffles", j["home"] as? String == AppConfig.homeId else { return next() }
        // A node that is still starting answers ok:false; it is there.
        let h = NodeHealth(version: j["version"] as? String ?? "", connected: j["connected"] as? Bool ?? false,
                           signedIn: j["signedIn"] as? Bool ?? false, base: base, ready: j["ok"] as? Bool ?? false)
        DispatchQueue.main.async { done(h) }
      }.resume()
    }
    next()
  }

  func rpc(_ base: String, _ method: String, _ params: [String: Any] = [:], _ done: @escaping ([String: Any]?) -> Void) {
    var req = URLRequest(url: URL(string: base + "/rpc")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    req.setValue(token, forHTTPHeaderField: "x-waffles-token")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["method": method, "params": params])
    session.dataTask(with: req) { data, _, _ in
      let j = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      DispatchQueue.main.async { done(j?["result"] as? [String: Any]) }
    }.resume()
  }
}

final class NodeSupervisor {
  enum State: Equatable {
    case starting
    case running
    case paused
    case missing // no `waffles` in the bundle
  }

  let api = LocalAPI()
  private(set) var state: State = .starting
  private(set) var health: NodeHealth?
  // A node for this home that we did not start (an older install's launchd job, a terminal).
  private(set) var external = false
  private(set) var user: [String: Any]?
  private(set) var whatsapp: [String: Any]?
  private(set) var status: [String: Any]?
  var onChange: (() -> Void)?
  // Extra environment for the node at each start (the app's hold on reading WhatsApp, Permissions.swift).
  var extraEnv: () -> [String: String] = { [:] }

  private var child: Process?
  private var timer: Timer?
  private var nextSpawn = Date.distantPast
  private var backoff: TimeInterval = 2
  private var misses = 0
  private var quitting = false

  var paused: Bool {
    get { UserDefaults.standard.bool(forKey: "paused.\(AppConfig.homeId)") }
    set { UserDefaults.standard.set(newValue, forKey: "paused.\(AppConfig.homeId)") }
  }
  var baseURL: String? { health?.base }

  func start() {
    if paused { state = .paused }
    timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.tick() }
    tick()
  }

  func tick() {
    guard !quitting else { return }
    if paused { return set(.paused, nil) }
    api.health { [weak self] h in
      guard let self, !self.quitting, !self.paused else { return }
      if let h, !h.ready {
        self.misses = 0
        return self.set(.starting, nil)
      }
      if let h {
        self.misses = 0
        self.backoff = 2
        if self.child == nil {
          // Somebody else's node. If it is our own binary left over from a
          // previous run of the app (a crash, an update), take it back under
          // supervision; otherwise leave it alone and just show it.
          if let pid = self.api.nodePid, self.isOurBinary(pid) {
            AppConfig.log("taking over a node left from an earlier run (pid \(pid))")
            kill(pid, SIGTERM)
            self.nextSpawn = Date().addingTimeInterval(1.5)
            return self.set(.starting, nil)
          }
          self.external = true
        } else {
          self.external = false
        }
        self.set(.running, h)
        self.refreshDetails(h.base)
      } else {
        self.misses += 1
        if let c = self.child, c.isRunning {
          // Alive but not answering: starting up, or busy. Never start a second one.
          if self.misses >= 3 { self.set(.starting, nil) }
          return
        }
        self.external = false
        self.set(.starting, nil)
        if Date() >= self.nextSpawn { self.spawn() }
      }
    }
  }

  private func isOurBinary(_ pid: Int32) -> Bool {
    var buf = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return false }
    let path = (String(cString: buf) as NSString).resolvingSymlinksInPath
    return path == (AppConfig.nodeBinary as NSString).resolvingSymlinksInPath
  }

  private func spawn() {
    guard FileManager.default.isExecutableFile(atPath: AppConfig.nodeBinary) else { return set(.missing, nil) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: AppConfig.nodeBinary)
    p.arguments = ["daemon"]
    var env = AppConfig.env
    env["WAFFLES_HOME"] = AppConfig.home
    if FileManager.default.fileExists(atPath: AppConfig.sidebarHTML) { env["WAFFLES_UI"] = AppConfig.sidebarHTML }
    // Marks this node as the app's: the one program on this Mac that reads
    // WhatsApp's files (node/src/mac.ts). Also lets it say "Waffles.app".
    env["WAFFLES_APP"] = Bundle.main.bundlePath
    // No email bridge in releases (the owner, 2026-12-17: agents reach email
    // themselves). WAFFLES_EMAIL=1 in the app's environment still turns it on.
    env.removeValue(forKey: "WAFFLES_WA_HOLD")
    for (k, v) in extraEnv() { env[k] = v }
    p.environment = env
    try? FileManager.default.createDirectory(atPath: AppConfig.home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let logPath = AppConfig.home + "/daemon.log"
    if !FileManager.default.fileExists(atPath: logPath) { FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600]) }
    if let fh = FileHandle(forWritingAtPath: logPath) {
      fh.seekToEndOfFile()
      p.standardOutput = fh
      p.standardError = fh
    }
    p.standardInput = FileHandle.nullDevice
    p.terminationHandler = { [weak self] proc in
      DispatchQueue.main.async {
        guard let self, self.child === proc else { return }
        self.child = nil
        guard !self.quitting, !self.paused else { return }
        AppConfig.log("node exited (\(proc.terminationStatus)); starting it again in \(Int(self.backoff))s")
        self.nextSpawn = Date().addingTimeInterval(self.backoff)
        self.backoff = min(self.backoff * 2, 30)
        self.set(.starting, nil)
      }
    }
    do {
      try p.run()
      child = p
      misses = 0
      AppConfig.log("started the node (pid \(p.processIdentifier)) for \(AppConfig.home)")
    } catch {
      AppConfig.log("couldn't start the node:", error.localizedDescription)
      nextSpawn = Date().addingTimeInterval(backoff)
      backoff = min(backoff * 2, 30)
    }
  }

  // After the menu changed something in the node: show it now, not at the next poll.
  func refreshNow() {
    DispatchQueue.main.async { [weak self] in
      guard let self, let base = self.health?.base else { return }
      self.refreshDetails(base)
    }
  }

  private func refreshDetails(_ base: String) {
    api.rpc(base, "status") { [weak self] r in
      guard let self, let r else { return }
      self.status = r
      self.user = r["user"] as? [String: Any]
      self.onChange?()
    }
    api.rpc(base, "bridge", ["network": "whatsapp", "op": "status"]) { [weak self] r in
      guard let self, let r else { return }
      self.whatsapp = r
      self.onChange?()
    }
  }

  private func set(_ s: State, _ h: NodeHealth?) {
    let changed = s != state || h?.base != health?.base || h?.connected != health?.connected || h?.signedIn != health?.signedIn
    state = s
    health = h
    if h == nil { whatsapp = nil; status = nil }
    if changed { onChange?() }
  }

  // Stop our child: ask, then insist. Blocks for at most ~3 seconds.
  private func stopChild() {
    guard let c = child, c.isRunning else { child = nil; return }
    c.terminate()
    let until = Date().addingTimeInterval(3)
    while c.isRunning && Date() < until { usleep(50_000) }
    if c.isRunning { kill(c.processIdentifier, SIGKILL) }
    child = nil
  }

  func pause() {
    paused = true
    stopChild()
    set(.paused, nil)
  }

  func resume() {
    paused = false
    nextSpawn = .distantPast
    backoff = 2
    set(.starting, nil)
    tick()
  }

  // After a permission changed: a fresh process sees it.
  func restart() {
    guard !paused, !external else { return }
    stopChild()
    nextSpawn = .distantPast
    set(.starting, nil)
    tick()
  }

  func shutdown() {
    quitting = true
    timer?.invalidate()
    stopChild()
  }
}
