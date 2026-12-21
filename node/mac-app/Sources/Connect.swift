import SwiftUI

// Check the same shell a new Terminal window starts. Finder and launchd
// don't inherit the user's interactive PATH. Don't run a shadowing binary.
enum TerminalCLI {
  enum Status { case checking, ready, missing, failed }
  static let shell = AppConfig.env["SHELL"] ?? "/bin/zsh"
  static var profile: String? {
    switch shell {
    case "/bin/zsh":
      guard AppConfig.env["ZDOTDIR"] == nil else { return nil }
      return ".zshrc"
    case "/bin/bash":
      return [".bash_profile", ".bash_login", ".profile"].first {
        FileManager.default.fileExists(atPath: NSHomeDirectory() + "/" + $0)
      } ?? ".bash_profile"
    default: return nil
    }
  }

  static func check(_ done: @escaping (Status) -> Void) {
    guard profile != nil else { return done(.failed) }
    DispatchQueue.global(qos: .utility).async {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: shell)
      p.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
      var env = AppConfig.env
      env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
      p.environment = env
      p.arguments = ["-lic", """
        path_to_cli=$(command -v waffles) || exit 42
        [[ "$path_to_cli" -ef "$1" ]] || exit 43
        exec "$1" --version
        """, "waffles-check", AppConfig.nodeBinary]
      p.standardInput = FileHandle.nullDevice
      p.standardOutput = FileHandle.nullDevice
      p.standardError = FileHandle.nullDevice
      do { try p.run() } catch { return DispatchQueue.main.async { done(.failed) } }
      DispatchQueue.global().asyncAfter(deadline: .now() + 8) {
        if p.isRunning { p.terminate() }
      }
      p.waitUntilExit()
      let status = p.terminationStatus
      DispatchQueue.main.async { done(status == 0 ? .ready : status == 42 ? .missing : .failed) }
    }
  }

  static func enable() throws {
    guard let profile else { throw CocoaError(.fileWriteUnknown) }
    if !FileManager.default.fileExists(atPath: AppConfig.home + "/bin/waffles") { Install.link(AppConfig.nodeBinary) }
    let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(profile)
    let line = #"export PATH="$HOME/.waffles/bin:$PATH""#
    let data = Data(("\n# Waffles\n" + line + "\n").utf8)
    if !FileManager.default.fileExists(atPath: file.path) {
      try data.write(to: file, options: .withoutOverwriting)
      return
    }
    let handle = try FileHandle(forUpdating: file)
    defer { try? handle.close() }
    let existing = try handle.readToEnd() ?? Data()
    guard existing.range(of: Data(("\n" + line + "\n").utf8)) == nil else { return }
    try handle.seekToEnd()
    try handle.write(contentsOf: data)
  }
}

struct Connect: View {
  let close: () -> Void
  @State private var app = "Claude"
  @State private var copied = false
  @State private var cli = TerminalCLI.Status.checking

  private var command: String {
    let prefix = app == "Codex" ? "codex mcp add waffles" : "claude mcp add -s user waffles"
    return prefix + " -- " + Updater.shq(AppConfig.nodeBinary) + " mcp"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("Connect your AI").font(.system(size: 26, weight: .bold))
      Text("Add Waffles as an MCP connector so your agent can search your conversations. Review the access you grant before connecting.")
        .fixedSize(horizontal: false, vertical: true)
      Picker("Choose your agent", selection: $app) {
        ForEach(["Claude", "ChatGPT", "Claude Code", "Codex"], id: \.self) { Text($0) }
      }.pickerStyle(.segmented).labelsHidden().onChange(of: app) { _ in copied = false }
      VStack(alignment: .leading, spacing: 9) {
        if app == "Claude" || app == "ChatGPT" {
          Text("Follow the setup guide in your browser. Sign in with the same Waffles account you used on this Mac.")
          Button("Add to " + app + " ↗") {
            let target = app == "Claude" ? "claude" : "chatgpt"
            if let url = URL(string: AppConfig.server + "/add?app=" + target) { NSWorkspace.shared.open(url) }
          }.buttonStyle(.borderedProminent)
        } else {
          Text("Run this in Terminal, then start a new " + app + " session.")
          Text(command).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
          Button(copied ? "Copied" : "Copy command") {
            NSPasteboard.general.clearContents()
            copied = NSPasteboard.general.setString(command, forType: .string)
          }
        }
      }.frame(height: 100, alignment: .topLeading)
      Text("Try asking “Open my chats.”").foregroundColor(.secondary)
      Divider()
      Text("Waffles CLI").font(.headline)
      HStack {
        switch cli {
        case .checking: Text("Checking waffles --version in a new shell…")
        case .ready: Label("Ready in new Terminal windows. Try waffles status.", systemImage: "checkmark.circle.fill")
        case .missing:
          Text("Add ~/.waffles/bin to PATH in ~/" + (TerminalCLI.profile ?? "") + ".")
          Spacer()
          Button("Enable in Terminal") {
            do { try TerminalCLI.enable(); check() } catch { cli = .failed }
          }
        case .failed:
          Text("Couldn’t verify your shell. Try this in Terminal:")
          Spacer()
          Button("Check again", action: check)
        }
      }
      if cli == .failed {
        Text(Updater.shq(AppConfig.nodeBinary) + " --version").font(.system(.caption, design: .monospaced)).textSelection(.enabled)
      }
      Divider()
      HStack {
        Text("Reopen from the Waffles menu → Connect your AI.").font(.caption).foregroundColor(.secondary)
        Spacer()
        Button("Done", action: close).keyboardShortcut(.cancelAction)
      }
    }.padding(28).frame(width: 530).background(Color.white).accentColor(Color(nsColor: Brand.accent)).onAppear(perform: check)
  }

  private func check() {
    cli = .checking
    TerminalCLI.check { cli = $0 }
  }
}
