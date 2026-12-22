import SwiftUI

enum Usage {
  enum Event: String {
    case setup = "mac_setup_completed"
    case launch = "mac_app_started"
    case overlay = "mac_overlay_toggled"
  }
  static let key = "shareUsage"
  static let session = UUID().uuidString
  static var available: Bool { AppConfig.isDefaultHome && AppConfig.server == AppConfig.defaultServer && AppConfig.env["WAFFLES_NO_SETUP"] != "1" }

  static func capture(_ event: Event) {
    guard available, UserDefaults.standard.bool(forKey: key) else { return }
    // Public ingestion token. Never include node state, identity or chat data.
    let body: [String: Any] = [
      "api_key": "phc_WYptPe3ouS3hMDDMFp28qGbI9UcbyZOM6aO8IYMvVBn", "event": event.rawValue,
      "distinct_id": session, "properties": ["$process_person_profile": false,
        "$geoip_disable": true, "version": AppConfig.version, "macos_major": Permissions.major] as [String: Any]
    ]
    var request = URLRequest(url: URL(string: "https://eu.i.posthog.com/i/v0/e/")!)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONSerialization.data(withJSONObject: body)
    request.httpShouldHandleCookies = false
    URLSession.shared.dataTask(with: request).resume()
  }
}

struct Welcome: View {
  let first: Bool
  let finish: (Bool) -> Void
  @State private var sharing = UserDefaults.standard.object(forKey: Usage.key) as? Bool ?? true
  @State private var disk = Permissions.hasFullDiskAccess() == true
  @State private var trusted = AXRead.trusted
  @State private var probing = false
  @State private var access: Permissions.Access?
  @State private var openedFiles = false

  var body: some View {
    VStack(spacing: 20) {
      Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 76, height: 76)
      VStack(spacing: 6) {
        Text(first ? "Welcome to Waffles" : "Permissions & usage").font(.system(size: 28, weight: .bold))
        Text("Choose how Waffles works on this Mac.").font(.title3).foregroundColor(.secondary)
      }
      Divider()
      row("See conversations locally", "Give waffles local access to your conversations so that it can connect your agents to your messages on WhatsApp, Slack, Teams, Discord etc.") {
        if Permissions.route != .none {
          if disk { enabled }
          else {
            Button("Disk Access", action: openDiskAccess).disabled(probing && Permissions.route == .filesAndFolders)
          }
        }
      }
      if Permissions.route == .filesAndFolders, !disk, let hint = filesHint {
        Text(hint).font(.callout).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      Divider()
      row("Accessibility", "Lets waffles see which chat applications are open to enhance your communication") {
        if trusted { enabled }
        else {
          Button("Open Accessibility") {
            AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            NSWorkspace.shared.open(OverlayPermissionController.paneURL)
          }
        }
      }
      if Usage.available {
        Divider()
        row("Share usage data", "Help us improve the product by sharing usage metadata.") {
          Toggle("Share usage data", isOn: $sharing).labelsHidden().toggleStyle(.switch)
        }
      }
      Divider()
      HStack {
        Link("Privacy policy", destination: URL(string: AppConfig.defaultServer + "/privacy")!)
        Text("·")
        Link("Terms", destination: URL(string: AppConfig.defaultServer + "/terms")!)
        Spacer()
        Button(first ? "Continue" : "Save") {
          finish(sharing)
        }.controlSize(.large).keyboardShortcut(.defaultAction)
      }
    }.padding(32).frame(width: 570).background(Color.white)
      .accentColor(Color(nsColor: Brand.accent))
      .onReceive(Timer.publish(every: 1.5, on: .main, in: .common).autoconnect()) { _ in
        trusted = AXRead.trusted
        guard Permissions.asksEveryLaunch, !probing else { return }
        probing = true
        Permissions.fullDiskAccessInChild { disk = $0 == true; probing = false }
      }
      // macOS 27: back from Files & Folders, see whether the switch took.
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        if openedFiles { tryReading() }
      }
  }

  // macOS 27 lists Waffles under Files & Folders only after it has tried to
  // read, so try first and open the list when that has been answered.
  private func openDiskAccess() {
    guard Permissions.route == .filesAndFolders else { NSWorkspace.shared.open(Permissions.paneURL); return }
    tryReading {
      // WhatsApp is installed but its chats look missing: macOS may be hiding them, so open the list anyway.
      guard !disk, access != .missing || Permissions.whatsAppInstalled else { return }
      openedFiles = true
      NSWorkspace.shared.open(Permissions.paneURL)
    }
  }

  private func tryReading(_ then: @escaping () -> Void = {}) {
    guard !probing else { return }
    probing = true
    Permissions.tryReading { access = $0; disk = $0 == .readable; probing = false; then() }
  }

  private var filesHint: String? {
    if openedFiles { return "In Files & Folders, find Waffles and switch on WhatsApp under it, then come back here." + (access == .missing ? " Not in the list? Open WhatsApp, check you’re signed in, then press Disk Access again." : "") }
    return access == .missing ? "Waffles can’t find WhatsApp on this Mac. Install it, sign in, then press Disk Access again. Or press Continue and do this later." : nil
  }

  private var enabled: some View { Label("Enabled", systemImage: "checkmark.circle.fill").foregroundColor(.green) }
  private func row<Content: View>(_ title: String, _ detail: String, @ViewBuilder action: () -> Content) -> some View {
    HStack(spacing: 18) {
      VStack(alignment: .leading, spacing: 5) {
        Text(title).font(.headline)
        Text(detail).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)
      }.frame(maxWidth: .infinity, alignment: .leading)
      VStack(spacing: 6) { action() }
    }
  }
}
