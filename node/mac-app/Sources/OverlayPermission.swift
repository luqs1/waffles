// Asking for Accessibility, for the overlay (Overlay.swift), in the same
// style as the WhatsApp permission window (Permissions.swift). Shown only
// when the person turns the overlay on and Waffles doesn't have it yet.
// Accessibility is what lets Waffles see which chat is open in WhatsApp
// (its header) and in Slack and Discord (their window titles). Without it
// the strip still sits beside those apps and shows the latest activity
// across each. Screen Recording is never asked for.
//
// Every string in this window: the title, the body, the three steps,
// "Open Privacy Settings", "Not Now", and the icon's tooltip (shared with
// the Full Disk Access window).

import AppKit

final class OverlayPermissionController: NSObject, NSWindowDelegate {
  static let paneURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
  private var window: NSWindow?
  private var timer: Timer?
  var onGranted: (() -> Void)?

  var isVisible: Bool { window?.isVisible ?? false }

  func show() {
    if AXRead.trusted { return }
    if window == nil { build() }
    NSApp.activate(ignoringOtherApps: true)
    window?.center()
    window?.makeKeyAndOrderFront(nil)
    timer?.invalidate()
    // Closes by itself once it's switched on.
    timer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      guard let self, AXRead.trusted else { return }
      self.close()
      self.onGranted?()
    }
  }

  func close() {
    timer?.invalidate()
    timer = nil
    window?.orderOut(nil)
  }

  func windowWillClose(_ notification: Notification) {
    timer?.invalidate()
    timer = nil
  }

  private func build() {
    let w = ShellWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 10), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    w.titlebarAppearsTransparent = true
    w.titleVisibility = .hidden
    w.isReleasedWhenClosed = false
    w.delegate = self
    w.backgroundColor = Brand.paper

    // The icon can be dragged into the Accessibility list, as into Full Disk Access.
    let icon = DraggableAppIcon(frame: NSRect(x: 0, y: 0, width: 64, height: 64))
    icon.toolTip = nil
    icon.translatesAutoresizingMaskIntoConstraints = false
    icon.widthAnchor.constraint(equalToConstant: 64).isActive = true
    icon.heightAnchor.constraint(equalToConstant: 64).isActive = true

    let titleText = "Let Waffles see which chat is open"
    let title = NSTextField(wrappingLabelWithString: "")
    title.attributedStringValue = Brand.display(titleText, size: 29, emphasis: "which chat is open")
    title.setAccessibilityLabel(titleText)
    title.preferredMaxLayoutWidth = 416
    title.isSelectable = false

    let body = NSTextField(wrappingLabelWithString: "")
    body.attributedStringValue = Brand.prose("To sit beside WhatsApp, Slack, Discord and Teams and show what your agents did in the chat you have open, Waffles needs Accessibility. It uses it to read the open chat's name and where the app's window is.\n\nWithout it, Waffles still sits beside those apps and shows your agents' latest activity in each.")
    body.preferredMaxLayoutWidth = 416
    body.isSelectable = false

    let steps = NSStackView()
    steps.orientation = .vertical
    steps.alignment = .leading
    steps.spacing = 10
    steps.translatesAutoresizingMaskIntoConstraints = false
    for (i, s) in [
      "Press Open Privacy Settings. The Accessibility list opens.",
      "Switch on Waffles. Not in the list? Drag the icon above into it.",
      "Come back here. This window closes by itself once it works.",
    ].enumerated() { steps.addArrangedSubview(step(i + 1, s)) }
    let paper = StackedPanel(inset: NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16))
    paper.content.addSubview(steps)
    NSLayoutConstraint.activate([
      steps.topAnchor.constraint(equalTo: paper.content.topAnchor), steps.bottomAnchor.constraint(equalTo: paper.content.bottomAnchor),
      steps.leadingAnchor.constraint(equalTo: paper.content.leadingAnchor), steps.trailingAnchor.constraint(equalTo: paper.content.trailingAnchor),
    ])

    let open = NSButton(title: "Open Privacy Settings", target: self, action: #selector(openSettings))
    open.keyEquivalent = "\r"
    open.controlSize = .large
    Brand.style(open, primary: true)
    let later = NSButton(title: "Not Now", target: self, action: #selector(notNow))
    later.controlSize = .large
    later.isBordered = false
    Brand.style(later, color: Brand.quiet)
    let buttons = NSStackView()
    buttons.orientation = .horizontal
    buttons.spacing = 9
    buttons.addView(later, in: .leading)
    buttons.addView(open, in: .trailing)
    buttons.translatesAutoresizingMaskIntoConstraints = false

    let stack = NSStackView(views: [icon, title, body, paper, buttons])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 0
    stack.setCustomSpacing(14, after: icon)
    stack.setCustomSpacing(8, after: title)
    stack.setCustomSpacing(18, after: body)
    stack.setCustomSpacing(24 - StackedPanel.under, after: paper)
    stack.edgeInsets = NSEdgeInsets(top: 42, left: 32, bottom: 28, right: 32 - StackedPanel.under)
    stack.translatesAutoresizingMaskIntoConstraints = false

    let content = NSView()
    content.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: content.topAnchor),
      stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
      stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      content.widthAnchor.constraint(equalToConstant: 480),
      title.widthAnchor.constraint(equalToConstant: 416),
      body.widthAnchor.constraint(equalToConstant: 416),
      paper.widthAnchor.constraint(equalToConstant: 416 + StackedPanel.under),
      buttons.widthAnchor.constraint(equalToConstant: 416),
    ])
    w.contentView = content
    w.initialFirstResponder = open
    window = w
  }

  private func step(_ n: Int, _ text: String) -> NSView {
    let num = NSTextField(labelWithString: "\(n)")
    num.font = Brand.mono(13)
    num.textColor = Brand.ink
    num.setAccessibilityLabel("Step \(n)")
    num.widthAnchor.constraint(equalToConstant: 16).isActive = true
    let t = NSTextField(wrappingLabelWithString: "")
    t.attributedStringValue = Brand.prose(text, color: Brand.ink)
    t.preferredMaxLayoutWidth = 358
    t.isSelectable = false
    t.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let row = NSStackView(views: [num, t])
    row.orientation = .horizontal
    row.alignment = .firstBaseline
    row.spacing = 10
    return row
  }

  // The person pressed it: macOS may first ask whether Waffles may use
  // Accessibility (that question also puts Waffles in the list), then the list opens.
  @objc private func openSettings() {
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    NSWorkspace.shared.open(Self.paneURL)
  }
  @objc private func notNow() { window?.close() }

  // For pictures: the window drawn without putting anything on screen (`--render-overlay-guide <png>`).
  func renderPNG(to path: String) -> Bool {
    if window == nil { build() }
    guard let view = window?.contentView else { return false }
    view.layoutSubtreeIfNeeded()
    view.setFrameSize(view.fittingSize)
    view.layoutSubtreeIfNeeded()
    guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
    view.cacheDisplay(in: view.bounds, to: rep)
    guard let data = rep.representation(using: .png, properties: [:]) else { return false }
    return (try? data.write(to: URL(fileURLWithPath: path))) != nil
  }
}
