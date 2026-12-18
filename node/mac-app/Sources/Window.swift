// The window: every chat in one place. It shows the node's own page (the
// same sidebar Claude shows, in its full layout: chat list beside the open
// chat) in a web view, under a transparent title bar so the page's two
// columns run to the top of the window like a Mac sidebar.

import AppKit
import WebKit

// What we add to the page so it sits well in a Mac window: room for the
// traffic lights and the title-bar strip (which drags the window), and no
// rubber-banding of the whole page.
private let shellCSS = """
html, body { overscroll-behavior: none; }
:root[data-shell="mac"] #yap[data-layout="full"] .l-head { padding-top: 46px; }
:root[data-shell="mac"] #yap[data-layout="full"] .chat { padding-top: 22px; }
:root[data-shell="mac"] #yap:not([data-layout="full"]) { padding-top: 30px; }
:root[data-shell="mac"] .l-title, :root[data-shell="mac"] .ch { cursor: default; -webkit-user-select: none; }
"""

// A window that may sit off every screen: how the build takes its pictures
// without putting anything in front of whoever is using the Mac.
final class ShellWindow: NSWindow {
  static let offscreen = AppConfig.args.contains("--snapshot") || AppConfig.args.contains("--snapshot-guide") || AppConfig.args.contains("--render-guide")
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
    Self.offscreen ? frameRect : super.constrainFrameRect(frameRect, to: screen)
  }
  func parkOffscreen() {
    // One pixel of it stays on a screen corner: the window server only draws windows that touch a screen.
    let f = NSScreen.main?.frame ?? .zero
    setFrameOrigin(NSPoint(x: f.maxX - 1, y: f.minY - frame.height + 1))
    orderFrontRegardless()
  }
}

final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
  let window: NSWindow
  private let web: WKWebView
  private let cover = CoverView()
  private var loadedBase: String?
  private var failed = false
  var onVisibility: ((Bool) -> Void)?
  var onResume: (() -> Void)?

  override init() {
    let w = ShellWindow(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
                     styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    w.title = "Waffles"
    w.titleVisibility = .hidden
    w.titlebarAppearsTransparent = true
    w.isReleasedWhenClosed = false
    w.minSize = NSSize(width: 400, height: 480)
    w.backgroundColor = Brand.paper
    w.tabbingMode = .disallowed
    w.center()
    if !ShellWindow.offscreen { w.setFrameAutosaveName("yapping.main.\(AppConfig.homeId)") }

    let conf = WKWebViewConfiguration()
    conf.websiteDataStore = .nonPersistent() // the page keeps nothing; the node has it all
    let js = "document.documentElement.dataset.shell='mac';var s=document.createElement('style');s.textContent=\(jsString(shellCSS));document.head.appendChild(s);"
    conf.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    web = WKWebView(frame: .zero, configuration: conf)
    web.setValue(false, forKey: "drawsBackground") // no white flash before the page paints
    web.allowsBackForwardNavigationGestures = false
    window = w
    super.init()

    web.navigationDelegate = self
    web.uiDelegate = self
    w.delegate = self
    let root = NSView()
    for v in [web, cover] as [NSView] {
      v.translatesAutoresizingMaskIntoConstraints = false
      root.addSubview(v)
      NSLayoutConstraint.activate([
        v.topAnchor.constraint(equalTo: root.topAnchor), v.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        v.leadingAnchor.constraint(equalTo: root.leadingAnchor), v.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      ])
    }
    w.contentView = root
    cover.button.target = self
    cover.button.action = #selector(resumePressed)
  }

  @objc private func resumePressed() { onResume?() }

  func show() {
    if ShellWindow.offscreen { return (window as! ShellWindow).parkOffscreen() }
    NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    onVisibility?(true)
  }

  var isVisible: Bool { window.isVisible }

  // Closing the window leaves yapping running in the menu bar.
  func windowWillClose(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    onVisibility?(false)
  }

  // Follow the node: load its page when it is up, cover the window when it isn't.
  func update(node: NodeSupervisor) {
    switch node.state {
    case .running:
      guard let base = node.baseURL else { return }
      if loadedBase != base || failed {
        loadedBase = base
        failed = false
        var req = URLRequest(url: URL(string: base + "/")!)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        web.load(req)
      }
      cover.isHidden = true
    case .starting:
      // Keep showing a page that is already up (the node may only be busy).
      if loadedBase == nil || failed { cover.show("Starting Waffles…", detail: "Your chats will be here in a moment.", button: nil) }
    case .paused:
      loadedBase = nil
      cover.show("Waffles is paused", detail: "Nothing is being read while it's paused. Your AI can't see new messages until you resume.", button: "Resume")
    case .missing:
      loadedBase = nil
      cover.show("Waffles is incomplete", detail: "Part of the app is missing. Install it again from waffles.to.", button: nil)
    }
  }

  func reload() {
    failed = true
    loadedBase = nil
  }

  // ── Web view ────────────────────────────────────────────────────────────
  private func isOurs(_ url: URL?) -> Bool {
    guard let url, let base = loadedBase, let b = URL(string: base) else { return false }
    return url.host == b.host && url.port == b.port
  }

  // Links to anywhere else (sign-in, invites, links in messages) open in the browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = action.request.url
    if isOurs(url) || url?.scheme == "about" || url?.scheme == "blob" || url?.scheme == "data" { return decisionHandler(.allow) }
    if let url, ["http", "https", "mailto"].contains(url.scheme ?? ""), action.navigationType == .linkActivated || action.targetFrame == nil { NSWorkspace.shared.open(url) }
    decisionHandler(.cancel)
  }

  // window.open(…)
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    return nil
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed = true }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed = true }

  // confirm() and alert() from the page, as sheets.
  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.beginSheetModal(for: window) { _ in completionHandler() }
  }
  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.addButton(withTitle: "OK")
    a.addButton(withTitle: "Cancel")
    a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
  }
  // Attaching a file.
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let p = NSOpenPanel()
    p.allowsMultipleSelection = parameters.allowsMultipleSelection
    p.beginSheetModal(for: window) { r in completionHandler(r == .OK ? p.urls : nil) }
  }

  // For the build's own screenshots (`--snapshot`).
  func loadForSnapshot(_ url: URL) {
    loadedBase = "\(url.scheme ?? "file")://\(url.host ?? "")" + (url.port.map { ":\($0)" } ?? "")
    cover.isHidden = true
    if url.isFileURL { web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent()) } else { web.load(URLRequest(url: url)) }
  }
  func evaluate(_ js: String) { web.evaluateJavaScript(js, completionHandler: nil) }
}

private func jsString(_ s: String) -> String {
  let d = try! JSONSerialization.data(withJSONObject: [s])
  let a = String(data: d, encoding: .utf8)!
  return String(a.dropFirst().dropLast())
}

// What the window shows while there is no page: the mark, a line, maybe a button.
final class CoverView: NSView {
  private let title = NSTextField(labelWithString: "")
  private let detail = NSTextField(wrappingLabelWithString: "")
  let button = NSButton(title: "", target: nil, action: nil)

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    let icon = NSImageView(image: NSApp.applicationIconImage ?? NSImage())
    icon.translatesAutoresizingMaskIntoConstraints = false
    icon.widthAnchor.constraint(equalToConstant: 96).isActive = true
    icon.heightAnchor.constraint(equalToConstant: 96).isActive = true
    // The brand kit's wordmark (Resources/Wordmark.png, 1472x452); the name in Helvetica Neue if it's missing.
    let mark: NSView
    if let wm = Bundle.main.image(forResource: "Wordmark") {
      wm.size = NSSize(width: 150, height: 46)
      let v = NSImageView(image: wm)
      v.imageScaling = .scaleProportionallyUpOrDown
      v.translatesAutoresizingMaskIntoConstraints = false
      v.widthAnchor.constraint(equalToConstant: 150).isActive = true
      v.heightAnchor.constraint(equalToConstant: 46).isActive = true
      mark = v
    } else {
      let t = NSTextField(labelWithString: "waffles")
      t.font = NSFont(name: "HelveticaNeue-Bold", size: 30) ?? .boldSystemFont(ofSize: 30)
      t.textColor = Brand.ink
      mark = t
    }
    title.font = .systemFont(ofSize: 15, weight: .semibold)
    detail.font = .systemFont(ofSize: 13)
    detail.textColor = .secondaryLabelColor
    detail.alignment = .center
    detail.preferredMaxLayoutWidth = 340
    button.bezelStyle = .rounded
    button.controlSize = .large
    button.keyEquivalent = "\r"
    let stack = NSStackView(views: [icon, mark, title, detail, button])
    stack.orientation = .vertical
    stack.alignment = .centerX
    stack.spacing = 8
    stack.setCustomSpacing(2, after: icon)
    stack.setCustomSpacing(28, after: mark)
    stack.setCustomSpacing(18, after: detail)
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -10),
    ])
  }
  required init?(coder: NSCoder) { fatalError() }

  override func updateLayer() { layer?.backgroundColor = Brand.paper.cgColor }
  override var wantsUpdateLayer: Bool { true }

  func show(_ t: String, detail d: String, button b: String?) {
    title.stringValue = t
    detail.stringValue = d
    button.isHidden = b == nil
    if let b { button.title = b }
    isHidden = false
  }
}
