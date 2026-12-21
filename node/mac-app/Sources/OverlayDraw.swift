// The drawing over a chat app: thin marks under the message the person's
// agents are on, a draft by the text box, and the exchange in a small card
// when they click a mark. Design styles:
// (Thread, Halo, Companion, Ink; states Following, Live, Settled, Suggestion,
// Expanded, Off).
//
// One layer of geometry for all of them (OverlayGeometry.swift says where
// bubbles, the pane and the text box are; `MarkLayout` here places a mark
// under a bubble, sized to the room there is), and one renderer per style on
// top. A renderer only says what a style draws: its stroke beside the bubble
// (`decorate`), its words (`words`), and anything of its own (Companion's flight
// from the text box). Adding a style is a subclass and a name.
//
// The canvas is a transparent panel over the chat window that never takes the
// keyboard and lets every click through except on a mark, the draft's buttons
// or the open card. Strokes are CAShapeLayers, animated by Core Animation
// (stroke ends, dash phases), so drawing costs the app next to nothing.
// Reduce Motion: everything appears in its final state, nothing moves.

import AppKit
import QuartzCore

enum OverlayStyleName: String, CaseIterable { case thread, halo, companion, ink }

// ── What to draw ────────────────────────────────────────────────────────

struct OverlayStep: Equatable { var mine: Bool; var name: String; var text: String }

struct OverlayScene: Equatable {
  enum State: String { case off, following, live, settled }
  var state: State = .off
  var id = ""
  var fromEnd = 0 // which bubble, from the end of the chat
  var who = "Claude"
  var peer: String?
  var line = "" // the outcome, or what they are doing now
  var steps: [OverlayStep] = []
  var draft: String? // words the person may use; never sent from here
  var draftLabel: String?
  var app: ChatApp = .whatsapp

  static let off = OverlayScene()

  // From the node's `overlay` answer (node/src/overlay.ts). Nothing placed, or nothing to
  // say and nobody following: off, so nothing at all is drawn.
  static func from(_ v: [String: Any]?, app: ChatApp) -> OverlayScene {
    var s = OverlayScene()
    s.app = app
    guard let v, (v["chat"] as? [String: Any]) != nil else { return s }
    // The node says which state (node/src/overlay.ts `overlayState`); an older node doesn't, and then
    // it is worked out the same way from the items.
    let said = v["state"] as? String
    if said == "off" { return s }
    let items = v["items"] as? [[String: Any]] ?? []
    guard let it = items.first, said != "following" else {
      if said == "following" || v["following"] as? Bool == true { s.state = .following; s.id = "following" }
      return s
    }
    s.id = it["id"] as? String ?? ""
    s.state = said.map { $0 == "live" } ?? (it["active"] as? Bool == true) ? .live : .settled
    s.fromEnd = ((it["anchor"] as? [String: Any])?["fromEnd"] as? Int) ?? 0
    s.who = (it["who"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Claude"
    s.peer = it["peer"] as? String
    s.line = it["line"] as? String ?? ""
    s.steps = (it["steps"] as? [[String: Any]] ?? []).map { OverlayStep(mine: $0["who"] as? String != "them", name: $0["name"] as? String ?? "", text: $0["text"] as? String ?? "") }
    if s.state == .settled, said == nil || said == "suggestion", let sug = it["suggestion"] as? [String: Any], let t = sug["text"] as? String, !t.isEmpty {
      s.draft = t
      s.draftLabel = sug["label"] as? String
    }
    return s
  }
}

// ── Colours (Letter White, for a dark or a light chat) ──────────────────
// `overlayTint` recolours every style: the ink (the glyph's letters, the words), the
// accent (strokes, the glyph's bars, the live star) and the quieter words. peach is the
// first look (apricot strokes); oxblood is the site's #731615; midnight a near-black blue;
// mono black on a light chat and white on a dark one. On a dark chat each takes a light
// shade of itself, so it reads over WhatsApp's dark wallpaper and both bubbles.

enum OverlayTint: String, CaseIterable { case peach, oxblood, midnight, mono }

struct OverlayTheme: Equatable {
  let dark: Bool
  var tint: OverlayTint = .peach
  init(dark: Bool, tint: OverlayTint = .peach) { self.dark = dark; self.tint = tint }
  var ink: NSColor {
    switch tint {
    case .peach: return dark ? Brand.rgb(0xFF, 0xD1, 0xAD) : Brand.oxblood
    case .oxblood: return dark ? Brand.rgb(0xF2, 0xB8, 0xB2) : Brand.oxblood
    case .midnight: return dark ? Brand.rgb(0xCC, 0xD8, 0xF2) : Brand.rgb(0x14, 0x21, 0x3D)
    case .mono: return dark ? Brand.rgb(0xF5, 0xF5, 0xF5) : Brand.rgb(0x11, 0x11, 0x11)
    }
  }
  var accent: NSColor {
    switch tint {
    case .peach: return Brand.accent
    case .oxblood: return dark ? Brand.rgb(0xEE, 0x94, 0x8C) : Brand.rgb(0x8E, 0x20, 0x1C)
    case .midnight: return dark ? Brand.rgb(0x93, 0xAA, 0xDB) : Brand.rgb(0x22, 0x35, 0x5E)
    case .mono: return dark ? NSColor.white : Brand.rgb(0x11, 0x11, 0x11)
    }
  }
  var sub: NSColor {
    switch tint {
    case .peach: return dark ? Brand.rgb(0xE2, 0xBF, 0xA6) : Brand.rgb(0x75, 0x49, 0x42)
    case .oxblood: return dark ? Brand.rgb(0xD3, 0xA5, 0xA0) : Brand.rgb(0x7A, 0x4A, 0x47)
    case .midnight: return dark ? Brand.rgb(0xA9, 0xB5, 0xCE) : Brand.rgb(0x4A, 0x56, 0x72)
    case .mono: return dark ? Brand.rgb(0xBD, 0xBD, 0xBD) : Brand.rgb(0x4D, 0x4D, 0x4D)
    }
  }
  // Under a stroke on a light chat, a faint edge so a pale stroke holds its line.
  var edge: NSColor { tint == .peach ? Brand.oxblood : ink }
  var paper: NSColor { dark ? Brand.rgb(0x29, 0x26, 0x24) : Brand.rgb(0xFF, 0xFD, 0xF9) }
  var popline: NSColor { dark ? Brand.rgb(0x52, 0x45, 0x3E) : Brand.rgb(0xE4, 0xD9, 0xCF) }
  var text: NSColor { dark ? Brand.rgb(0xF0, 0xF2, 0xF5) : Brand.rgb(0x11, 0x1B, 0x21) }
  var shader: NSColor { dark ? NSColor(srgbRed: 0x14 / 255, green: 0x14 / 255, blue: 0x14 / 255, alpha: 0.8) : NSColor(white: 1, alpha: 0.7) }
  // WhatsApp's text box, to lay a draft over its placeholder.
  var field: NSColor { dark ? Brand.rgb(0x21, 0x21, 0x21) : NSColor.white } // sampled from WhatsApp for Mac (dark)
}

// ── Motion ──────────────────────────────────────────────────────────────

enum Motion {
  static var reduce: Bool { AppConfig.env["WAFFLES_OVERLAY_REDUCE"] == "1" || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  static func curve(_ a: Float, _ b: Float, _ c: Float, _ d: Float) -> CAMediaTimingFunction { CAMediaTimingFunction(controlPoints: a, b, c, d) }
  static let easeOut = CAMediaTimingFunction(name: .easeOut)
  static let easeInOut = CAMediaTimingFunction(name: .easeInEaseOut)

  static func appear(_ l: CALayer, duration: CFTimeInterval = 0.22, delay: CFTimeInterval = 0) {
    guard !reduce else { return }
    let a = CABasicAnimation(keyPath: "opacity")
    a.fromValue = 0
    a.toValue = l.opacity
    a.duration = duration
    a.beginTime = delay > 0 ? CACurrentMediaTime() + delay : 0
    a.fillMode = .backwards
    a.timingFunction = easeOut
    l.add(a, forKey: "appear")
  }
  // A stroke drawing itself from its start.
  static func trace(_ l: CAShapeLayer, duration: CFTimeInterval, curve c: CAMediaTimingFunction, delay: CFTimeInterval = 0) {
    guard !reduce else { return }
    let a = CABasicAnimation(keyPath: "strokeEnd")
    a.fromValue = 0
    a.toValue = 1
    a.duration = duration
    a.timingFunction = c
    a.beginTime = delay > 0 ? CACurrentMediaTime() + delay : 0
    a.fillMode = .backwards
    l.add(a, forKey: "trace")
  }
  // A short bright dash running along a stroke, fading in and out (CSS `stream`).
  static func stream(_ l: CAShapeLayer, length: CGFloat, dash: CGFloat, duration: CFTimeInterval, curve c: CAMediaTimingFunction) {
    l.lineDashPattern = [NSNumber(value: Double(dash * length)), NSNumber(value: Double((1 - dash) * length + 1))]
    guard !reduce else { l.isHidden = true; return }
    let phase = CABasicAnimation(keyPath: "lineDashPhase")
    phase.fromValue = dash * length
    phase.toValue = -length
    let fade = CAKeyframeAnimation(keyPath: "opacity")
    fade.values = [0, 1, 1, 0, 0]
    fade.keyTimes = [0, 0.15, 0.68, 0.85, 1]
    let g = CAAnimationGroup()
    g.animations = [phase, fade]
    g.duration = duration
    g.timingFunction = c
    g.repeatCount = .infinity
    l.add(g, forKey: "stream")
  }
}

// ── SVG path data, for the glyph and the strokes from the design ────────

enum SVGPath {
  static func parse(_ d: String, _ t: CGAffineTransform = .identity) -> CGPath {
    let p = CGMutablePath()
    var tokens: [String] = []
    var cur = ""
    var hasDot = false
    func flush() { if !cur.isEmpty { tokens.append(cur) }; cur = ""; hasDot = false }
    var prev: Character = " "
    for ch in d {
      if ch.isLetter && ch != "e" { flush(); tokens.append(String(ch)) }
      else if ch == "-" && prev != "e" { flush(); cur = "-" }
      else if ch == "." { if hasDot { flush() }; cur.append(ch); hasDot = true }
      else if ch.isNumber || ch == "e" { cur.append(ch) }
      else { flush() }
      prev = ch
    }
    flush()
    var i = 0
    var cmd: Character = "M"
    var pt = CGPoint.zero, start = CGPoint.zero, ctrl = CGPoint.zero
    var lastCmd: Character = " "
    func num() -> CGFloat { defer { i += 1 }; return CGFloat(Double(tokens[i]) ?? 0) }
    func isNum() -> Bool { i < tokens.count && !(tokens[i].first!.isLetter) }
    while i < tokens.count {
      if tokens[i].first!.isLetter { cmd = tokens[i].first!; i += 1 }
      let rel = cmd.isLowercase
      let o = rel ? pt : .zero
      switch cmd.uppercased().first! {
      case "M":
        pt = CGPoint(x: o.x + num(), y: o.y + num()); start = pt
        p.move(to: pt, transform: t)
        cmd = rel ? "l" : "L"
      case "L": pt = CGPoint(x: o.x + num(), y: o.y + num()); p.addLine(to: pt, transform: t)
      case "H": pt.x = (rel ? pt.x : 0) + num(); p.addLine(to: pt, transform: t)
      case "V": pt.y = (rel ? pt.y : 0) + num(); p.addLine(to: pt, transform: t)
      case "C":
        let c1 = CGPoint(x: o.x + num(), y: o.y + num()), c2 = CGPoint(x: o.x + num(), y: o.y + num())
        pt = CGPoint(x: o.x + num(), y: o.y + num()); ctrl = c2
        p.addCurve(to: pt, control1: c1, control2: c2, transform: t)
      case "S":
        let c1 = "CcSs".contains(lastCmd) ? CGPoint(x: 2 * pt.x - ctrl.x, y: 2 * pt.y - ctrl.y) : pt
        let c2 = CGPoint(x: o.x + num(), y: o.y + num())
        pt = CGPoint(x: o.x + num(), y: o.y + num()); ctrl = c2
        p.addCurve(to: pt, control1: c1, control2: c2, transform: t)
      case "Q":
        let c = CGPoint(x: o.x + num(), y: o.y + num())
        pt = CGPoint(x: o.x + num(), y: o.y + num()); ctrl = c
        p.addQuadCurve(to: pt, control: c, transform: t)
      case "T":
        let c = "QqTt".contains(lastCmd) ? CGPoint(x: 2 * pt.x - ctrl.x, y: 2 * pt.y - ctrl.y) : pt
        pt = CGPoint(x: o.x + num(), y: o.y + num()); ctrl = c
        p.addQuadCurve(to: pt, control: c, transform: t)
      case "Z": p.closeSubpath(); pt = start
      default: i += 1
      }
      lastCmd = cmd
      if cmd.uppercased() == "Z" { if isNum() { cmd = "L" } else { continue } }
      if !isNum() { continue }
    }
    return p
  }

  // A path's length, for dashes measured as parts of it.
  static func length(_ p: CGPath) -> CGFloat {
    var total: CGFloat = 0
    var last = CGPoint.zero, start = CGPoint.zero
    p.copy(dashingWithPhase: 0, lengths: [10000]).applyWithBlock { _ in }
    let flat = p.copy(strokingWithWidth: 0.0001, lineCap: .butt, lineJoin: .miter, miterLimit: 1)
    _ = flat
    p.applyWithBlock { e in
      let el = e.pointee
      switch el.type {
      case .moveToPoint: last = el.points[0]; start = last
      case .addLineToPoint: total += hypot(el.points[0].x - last.x, el.points[0].y - last.y); last = el.points[0]
      case .addQuadCurveToPoint:
        let c = el.points[0], e2 = el.points[1]
        var prev = last
        for k in 1...16 { let t = CGFloat(k) / 16; let q = CGPoint(x: (1 - t) * (1 - t) * last.x + 2 * (1 - t) * t * c.x + t * t * e2.x, y: (1 - t) * (1 - t) * last.y + 2 * (1 - t) * t * c.y + t * t * e2.y); total += hypot(q.x - prev.x, q.y - prev.y); prev = q }
        last = e2
      case .addCurveToPoint:
        let c1 = el.points[0], c2 = el.points[1], e2 = el.points[2]
        var prev = last
        for k in 1...20 {
          let t = CGFloat(k) / 20, u = 1 - t
          let q = CGPoint(x: u * u * u * last.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * e2.x, y: u * u * u * last.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * e2.y)
          total += hypot(q.x - prev.x, q.y - prev.y); prev = q
        }
        last = e2
      case .closeSubpath: total += hypot(start.x - last.x, start.y - last.y); last = start
      @unknown default: break
      }
    }
    return total
  }
}

// ── The two-f mark, as layers (its bars move while agents talk) ─────────

final class GlyphLayer: CALayer {
  static let f1 = "M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-100 H0Z M0 -66 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"
  static let f2 = "M0 -102 C0 -132 14 -157 42 -157 C71 -157 68 -122 51 -122 C40 -122 44 -137 38 -137 Q38 -137 38 -102 V-51 H0Z M0 -17 h38 V-9 Q38 28 -7 28 C-30 28 -29 0 -16 0 C-6 0 -8 10 -4 10 Q0 10 0 -10Z"
  static let bar1 = "M66 -96 H-18 Q-31 -96 -31 -83 V-83 Q-31 -70 -18 -70 H66Z M112 -96 H126 Q139 -96 139 -83 V-83 Q139 -70 126 -70 H112Z"
  static let bar2 = "M-4 -47 H-18 Q-31 -47 -31 -34 V-34 Q-31 -21 -18 -21 H-4Z M42 -47 H126 Q139 -47 139 -34 V-34 Q139 -21 126 -21 H42Z"

  let letters = CAShapeLayer()
  let bars = [CAShapeLayer(), CAShapeLayer()]
  let size: CGFloat
  private let unit: CGFloat

  init(size: CGFloat, theme: OverlayTheme) {
    self.size = size
    unit = size / 240
    super.init()
    frame = CGRect(x: 0, y: 0, width: size, height: size)
    // The design's viewBox is 240 units; its group is skewed (matrix(1 0 -.14 1 59.49 184)).
    let t = CGAffineTransform(a: 1, b: 0, c: -0.14, d: 1, tx: 59.49, ty: 184).concatenating(CGAffineTransform(scaleX: unit, y: unit))
    let lp = CGMutablePath()
    lp.addPath(SVGPath.parse(Self.f1, t))
    lp.addPath(SVGPath.parse(Self.f2, CGAffineTransform(translationX: 70, y: 0).concatenating(t)))
    letters.path = lp
    letters.fillColor = theme.ink.cgColor
    addSublayer(letters)
    for (i, b) in bars.enumerated() {
      b.path = SVGPath.parse(i == 0 ? Self.bar1 : Self.bar2, t)
      b.fillColor = theme.accent.cgColor
      b.frame = bounds
      addSublayer(b)
    }
    letters.frame = bounds
  }
  override init(layer: Any) { size = 0; unit = 0; super.init(layer: layer) }
  required init?(coder: NSCoder) { fatalError() }

  // Live: the bars slide a little, one after the other (CSS `bar`).
  func talk() {
    guard !Motion.reduce else { return }
    for (i, b) in bars.enumerated() {
      let x = CAKeyframeAnimation(keyPath: "transform.translation.x")
      x.values = [-0.45, 0.45, -0.45]
      let o = CAKeyframeAnimation(keyPath: "opacity")
      o.values = [0.65, 1, 0.65]
      let g = CAAnimationGroup()
      g.animations = [x, o]
      g.duration = 2.6
      g.timingFunction = Motion.easeInOut
      g.repeatCount = .infinity
      g.timeOffset = i == 1 ? 1.3 : 0
      b.add(g, forKey: "talk")
    }
  }
  // Following: the top bar breathes, slowly (CSS `watch`).
  func watch() {
    guard !Motion.reduce else { return }
    let o = CABasicAnimation(keyPath: "opacity")
    o.fromValue = 0.52
    o.toValue = 1
    o.duration = 3
    o.autoreverses = true
    o.repeatCount = .infinity
    o.timingFunction = Motion.easeInOut
    bars[0].add(o, forKey: "watch")
  }
  // Companion, live: the mark floats (CSS `float`).
  func float() {
    guard !Motion.reduce else { return }
    let y = CAKeyframeAnimation(keyPath: "transform.translation.y")
    y.values = [0, -2, -1, 0]
    y.keyTimes = [0, 0.44, 0.66, 1]
    let r = CAKeyframeAnimation(keyPath: "transform.rotation.z")
    r.values = [0, -6 * CGFloat.pi / 180, 2 * CGFloat.pi / 180, 0]
    r.keyTimes = [0, 0.44, 0.66, 1]
    let g = CAAnimationGroup()
    g.animations = [y, r]
    g.duration = 3
    g.timingFunction = Motion.easeInOut
    g.repeatCount = .infinity
    add(g, forKey: "float")
  }
}

// ── A mark: the glyph and a few words, under a bubble ───────────────────

final class MarkLayer: CALayer {
  enum Kind { case rest, live, settled }
  let kind: Kind
  let glyph: GlyphLayer
  let words = CATextLayer()
  let who = CATextLayer()
  var underline: CAShapeLayer?
  private(set) var size = CGSize.zero
  let theme: OverlayTheme
  var hovered = false { didSet { if hovered != oldValue { refreshText() } } }
  private var attributed: NSAttributedString?
  private var whoText: NSAttributedString?

  init(kind: Kind, theme: OverlayTheme, glyphSize: CGFloat, scale: CGFloat) {
    self.kind = kind
    self.theme = theme
    glyph = GlyphLayer(size: glyphSize, theme: theme)
    super.init()
    anchorPoint = .zero
    for t in [words, who] {
      t.contentsScale = scale
      t.isWrapped = false
      t.truncationMode = .none
      t.anchorPoint = .zero
      // A soft halo behind the letters, so they read over any bubble or wallpaper.
      t.shadowColor = theme.shader.cgColor
      t.shadowOpacity = 1
      t.shadowRadius = 1.6
      t.shadowOffset = .zero
      addSublayer(t)
    }
    addSublayer(glyph)
    if kind == .rest { opacity = 0.84 }
  }
  override init(layer: Any) { kind = .rest; glyph = GlyphLayer(layer: layer); theme = OverlayTheme(dark: true); super.init(layer: layer) }
  required init?(coder: NSCoder) { fatalError() }

  var fontSize: CGFloat { kind == .rest ? 12 : 14 }
  var italic: Bool { kind != .rest }

  // `lead`: names before the words, in small sans with an apricot arrow (Thread, live).
  func set(lead: (String, String?)?, text: String) {
    if let (a, b) = lead {
      let s = NSMutableAttributedString(string: a, attributes: [.font: Brand.text(12, .medium), .foregroundColor: theme.ink])
      if let b {
        s.append(NSAttributedString(string: " → ", attributes: [.font: NSFont(name: "Georgia", size: 15) ?? Brand.text(15), .foregroundColor: theme.accent, .baselineOffset: -1]))
        s.append(NSAttributedString(string: b, attributes: [.font: Brand.text(12, .medium), .foregroundColor: theme.ink]))
      }
      if !text.isEmpty { s.append(NSAttributedString(string: " · ", attributes: [.font: Brand.text(12), .foregroundColor: theme.sub])) }
      whoText = s
    } else { whoText = nil }
    let font = italic ? (NSFont(name: "Georgia-Italic", size: fontSize) ?? .systemFont(ofSize: fontSize)) : Brand.text(fontSize)
    attributed = text.isEmpty ? nil : NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: kind == .rest ? theme.sub : theme.ink])
    refreshText()
  }

  private func refreshText() {
    if var a = attributed, hovered, kind != .rest {
      let m = NSMutableAttributedString(attributedString: a)
      m.addAttributes([.underlineStyle: NSUnderlineStyle.single.rawValue, .underlineColor: theme.ink.withAlphaComponent(0.6)], range: NSRange(location: 0, length: m.length))
      a = m
      words.string = a
    } else {
      words.string = attributed
    }
    who.string = whoText
  }

  // Lays out within `maxWidth`; false when even the glyph alone doesn't fit.
  @discardableResult
  func fit(maxWidth: CGFloat) -> Bool {
    let h: CGFloat = kind == .rest ? 22 : 24
    let gap: CGFloat = kind == .rest ? 4 : 5
    let gx: CGFloat = 0
    glyph.position = CGPoint(x: gx + glyph.size / 2, y: h / 2)
    glyph.bounds = CGRect(x: 0, y: 0, width: glyph.size, height: glyph.size)
    var x = gx + glyph.size + gap
    let lineH = lineHeight((words.string as? NSAttributedString)?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont ?? Brand.text(fontSize))
    let whoW = whoText.map { ceil($0.size().width) } ?? 0
    let wordsW = attributed.map { ceil($0.size().width) + 2 } ?? 0
    var room = maxWidth - x
    if whoW > 0 {
      let w = min(whoW, room)
      let wh = lineHeight(NSFont(name: "Georgia", size: 15) ?? Brand.text(15))
      who.frame = CGRect(x: x, y: ((h - wh) / 2).rounded(), width: w, height: wh)
      who.isHidden = w < 20
      x += who.isHidden ? 0 : w
      room = maxWidth - x
    } else { who.isHidden = true }
    let ww = min(wordsW, max(0, room))
    words.frame = CGRect(x: x, y: ((h - lineH) / 2).rounded(), width: ww, height: lineH)
    words.isHidden = ww < 24
    if !words.isHidden { x += ww }
    if let u = underline {
      u.frame = CGRect(x: words.frame.minX, y: words.frame.maxY - 4, width: words.frame.width, height: 6)
      u.isHidden = words.isHidden
      if let p = u.path, p.boundingBox.width > 0 {
        let s = max(1, words.frame.width) / 150
        var t = CGAffineTransform(scaleX: s, y: 1)
        u.path = SVGPath.parse(MarkLayer.nibPath, t)
        _ = withUnsafeMutablePointer(to: &t) { $0 }
      }
    }
    size = CGSize(width: x, height: h)
    bounds = CGRect(origin: .zero, size: size)
    return maxWidth >= glyph.size + 2
  }
  static let nibPath = "M1 4 Q50 -.5 113 2 T148 3.5 Q142 3 131 5"
}

// One line of a font, exactly: text layers this tall draw where they are put.
func lineHeight(_ f: NSFont) -> CGFloat { ceil(f.ascender - f.descender + f.leading) }
// Shortened with an ellipsis to fit `w`, by us (a text layer's own truncation draws it off its line).
func fitted(_ a: NSAttributedString, _ w: CGFloat) -> NSAttributedString {
  if a.size().width <= w { return a }
  let m = NSMutableAttributedString(attributedString: a)
  while m.length > 1 {
    m.deleteCharacters(in: NSRange(location: m.length - 1, length: 1))
    let t = NSMutableAttributedString(attributedString: m)
    while t.string.hasSuffix(" ") { t.deleteCharacters(in: NSRange(location: t.length - 1, length: 1)) }
    t.append(NSAttributedString(string: "…", attributes: a.attributes(at: 0, effectiveRange: nil)))
    if t.size().width <= w { return t }
  }
  return m
}

// ── The renderer every style shares ─────────────────────────────────────

class StyleRenderer {
  class var style: OverlayStyleName { .thread }
  let host: CALayer // the chat window's layer (top-left origin, window coordinates)
  let pane = CALayer() // clips to the conversation
  let dock = CALayer() // over the text box
  var theme: OverlayTheme
  let scale: CGFloat
  private(set) var scene = OverlayScene.off
  private(set) var geo = ChatGeometry.empty
  var mark: MarkLayer?
  var art = CALayer() // the style's stroke, in pane coordinates
  var lastBubble: CGRect?
  var pop: PopLayer?
  var popOpen = false
  var draft: DraftLayer?
  var restDock: MarkLayer?
  var markFrameInWindow: CGRect?
  var visible = false

  required init(host: CALayer, theme: OverlayTheme, scale: CGFloat) {
    self.host = host
    self.theme = theme
    self.scale = scale
    pane.masksToBounds = true
    pane.anchorPoint = .zero
    dock.anchorPoint = .zero
    host.addSublayer(pane)
    host.addSublayer(dock)
    art.anchorPoint = .zero
    pane.addSublayer(art)
  }

  func teardown() { pane.removeFromSuperlayer(); dock.removeFromSuperlayer(); pop?.removeFromSuperlayer() }

  // ── What a style says ──
  // Words for a mark, longest first; the first that fits is used.
  func words(_ s: OverlayScene) -> [(lead: (String, String?)?, text: String)] {
    switch s.state {
    case .following: return [(nil, "Following"), (nil, "")]
    case .live:
      let both = s.peer.map { "\(s.who) and \($0)" } ?? s.who
      return [(nil, s.line.isEmpty ? "\(both) are talking" : s.line), (nil, s.peer.map { "With \($0)" } ?? s.who), (nil, "")]
    default:
      return settledWords(s)
    }
  }
  func settledWords(_ s: OverlayScene) -> [(lead: (String, String?)?, text: String)] {
    let names = s.peer.map { "\(s.who) → \($0)" } ?? s.who
    return s.line.isEmpty ? [(nil, names), (nil, "")] : [(nil, s.line), (nil, "")]
  }
  // The stroke beside the bubble; `b` in pane coordinates; `mine`: the bubble is on the right.
  func decorate(_ art: CALayer, bubble b: CGRect, mine: Bool, kind: MarkLayer.Kind) {}
  // How far in from the bubble's edge the mark starts.
  var inset: CGFloat { 5 }
  var drawsRestUnderBubble: Bool { true }
  func glyphSize(_ k: MarkLayer.Kind) -> CGFloat { k == .rest ? 15 : 17 }
  func didBuild(_ m: MarkLayer) {}
  func styleWords(_ m: MarkLayer) {}

  // ── Shared: the scene changed ──
  func set(_ s: OverlayScene, theme t: OverlayTheme) {
    let rebuild = s != scene || t.dark != theme.dark
    theme = t
    guard rebuild else { return }
    let was = scene
    scene = s
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if was.id != s.id || was.state != s.state { closePop() }
    mark?.removeFromSuperlayer(); mark = nil
    restDock?.removeFromSuperlayer(); restDock = nil
    art.sublayers?.forEach { $0.removeFromSuperlayer() }
    lastBubble = nil
    if s.state != .off && (s.state != .following || drawsRestUnderBubble) {
      let kind: MarkLayer.Kind = s.state == .following ? .rest : s.state == .live ? .live : .settled
      let m = MarkLayer(kind: kind, theme: theme, glyphSize: glyphSize(kind), scale: scale)
      if kind == .live { m.glyph.talk() }
      if kind == .rest { m.glyph.watch() }
      didBuild(m)
      pane.addSublayer(m)
      mark = m
      Motion.appear(m)
      m.isHidden = true
    }
    if s.state == .following && !drawsRestUnderBubble {
      let r = MarkLayer(kind: .rest, theme: theme, glyphSize: 15, scale: scale)
      r.set(lead: nil, text: "Following")
      r.glyph.watch()
      dock.addSublayer(r)
      restDock = r
      Motion.appear(r)
      r.isHidden = true
    }
    // A draft waits: by the text box.
    if let d = s.draft {
      if draft?.text != d { draft?.removeFromSuperlayer(); draft = DraftLayer(text: d, theme: theme, scale: scale, ink: Self.style == .ink); dock.addSublayer(draft!); Motion.appear(draft!, duration: 0.3) }
    } else { draft?.removeFromSuperlayer(); draft = nil }
    CATransaction.commit()
    if let m = mark { animateIn(m, from: was) }
  }
  // After a new mark is placed the first time (Companion flies there).
  func animateIn(_ m: MarkLayer, from: OverlayScene) {}

  // ── Shared: every frame ──
  func layout(_ g: ChatGeometry) {
    geo = g
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    pane.frame = g.pane
    dock.frame = CGRect(origin: .zero, size: g.window.size)
    markFrameInWindow = nil
    placeDock(g)
    guard let m = mark else { art.isHidden = true; return }
    let anchor = g.composerOnly ? 0 : scene.state == .following ? 0 : scene.fromEnd
    guard var b = g.bubble(fromEnd: anchor)?.frame else { hide(m); return }
    let mine = g.bubble(fromEnd: anchor)!.mine
    b = b.offsetBy(dx: -g.pane.minX, dy: -g.pane.minY)
    let W = g.pane.width, H = g.pane.height
    let edge = mine ? b.maxX - inset : b.minX + inset
    let top = b.maxY + 2
    var available = (mine ? edge : W - edge) - 12
    // A bubble right below on the same side leaves no room; one on the other side leaves some.
    if let next = g.bubbles.first(where: { $0.fromEnd == anchor - 1 }) {
      let o = next.frame.offsetBy(dx: -g.pane.minX, dy: -g.pane.minY)
      if o.minY < top + 23 { available = min(available, mine ? edge - o.maxX - 8 : o.minX - edge - 8) }
    }
    if b.maxY <= 0 || b.minY >= H || top >= H || available < 22 { hide(m); return }
    // The longest words that fit.
    var placed = false
    for w in words(scene) {
      m.set(lead: w.lead, text: w.text)
      styleWords(m)
      m.fit(maxWidth: available)
      if m.size.width <= available + 0.5 { placed = true; break }
    }
    if !placed { hide(m); return }
    m.isHidden = false
    art.isHidden = false
    m.position = CGPoint(x: (mine ? edge - m.size.width : edge).rounded(), y: top.rounded())
    m.hovered = hoverMark
    markFrameInWindow = m.frame.offsetBy(dx: g.pane.minX, dy: g.pane.minY)
    if b.size != lastBubble?.size || b.minX != lastBubble?.minX {
      art.sublayers?.forEach { $0.removeFromSuperlayer() }
      art.frame = CGRect(origin: .zero, size: CGSize(width: W, height: H))
      art.opacity = m.kind == .rest ? 0.55 : 1
      decorate(art, bubble: b, mine: mine, kind: m.kind)
      artDY = 0
      lastBubble = b
    }
    // Strokes ride with the bubble as it scrolls.
    art.frame.origin.y = b.minY - lastBubble!.minY
    if popOpen { placePop() }
  }
  var artDY: CGFloat = 0
  var hoverMark = false

  private func hide(_ m: MarkLayer) {
    m.isHidden = true
    art.isHidden = true
    if popOpen { closePop() }
  }

  private func placeDock(_ g: ChatGeometry) {
    guard let c = g.composer else { draft?.isHidden = true; restDock?.isHidden = true; return }
    if let r = restDock {
      r.fit(maxWidth: 120)
      // At the right end of the text box, clear of what the person types and of the buttons apps draw inside the field (WhatsApp's emoji button) (Companion, following).
      r.isHidden = !composerEmpty
      r.position = CGPoint(x: (c.maxX - r.size.width - 34).rounded(), y: (c.midY - r.size.height / 2).rounded())
    }
    if let d = draft {
      d.isHidden = !composerEmpty
      d.place(in: c)
    }
  }
  var composerEmpty = true

  // ── Clicks ──
  // Window coordinates (top left). Where a click lands on something of ours.
  func hit(_ p: CGPoint) -> Hit? {
    if popOpen, let pp = pop, pp.frame.insetBy(dx: -2, dy: -2).contains(p) {
      if pp.closeFrame.contains(CGPoint(x: p.x - pp.frame.minX, y: p.y - pp.frame.minY)) { return .closePop }
      return .pop
    }
    if let d = draft, !d.isHidden {
      let f = d.frame.offsetBy(dx: dock.frame.minX, dy: dock.frame.minY)
      if f.contains(p) {
        let local = CGPoint(x: p.x - f.minX, y: p.y - f.minY)
        return d.copyFrame.contains(local) ? .copyDraft : .draft
      }
    }
    if let mf = markFrameInWindow, mf.insetBy(dx: -4, dy: -3).contains(p), scene.state == .live || scene.state == .settled { return .mark }
    return nil
  }
  enum Hit { case mark, pop, closePop, draft, copyDraft }

  func togglePop() { popOpen ? closePop() : openPop() }
  func openPop() {
    guard let m = mark, !m.isHidden, !scene.steps.isEmpty || !scene.line.isEmpty else { return }
    pop?.removeFromSuperlayer()
    let title = scene.state == .live ? (scene.peer.map { "\(scene.who) → \($0)" } ?? scene.who) : (scene.line.isEmpty ? (scene.peer.map { "\(scene.who) → \($0)" } ?? scene.who) : scene.line)
    let p = PopLayer(title: title, steps: scene.steps, theme: theme, scale: scale, width: min(310, geo.pane.width - 24))
    host.addSublayer(p)
    pop = p
    popOpen = true
    placePop()
    Motion.appear(p, duration: 0.16)
  }
  func closePop() {
    pop?.removeFromSuperlayer()
    pop = nil
    popOpen = false
  }
  private func placePop() {
    guard let p = pop, let mf = markFrameInWindow, let m = mark else { closePop(); return }
    let g = geo
    let paneW = g.pane
    let w = p.bounds.width, h = p.bounds.height
    let mine = m.position.x + m.size.width > paneW.width - 30 || (g.bubble(fromEnd: scene.fromEnd)?.mine ?? false)
    let x = max(paneW.minX + 12, min(paneW.maxX - w - 12, mine ? mf.maxX - w : mf.minX))
    let bubbleTop = (g.bubble(fromEnd: scene.state == .following ? 0 : scene.fromEnd)?.frame.minY ?? mf.minY)
    let above = bubbleTop - h - 8
    let y = above > paneW.minY + 6 ? above : min(paneW.maxY - h - 6, mf.maxY + 6)
    CATransaction.begin(); CATransaction.setDisableActions(true)
    p.frame = CGRect(x: x.rounded(), y: y.rounded(), width: w, height: h)
    CATransaction.commit()
  }

  // ── Shared drawing helpers ──
  // A round apricot stroke along `path` (art coordinates).
  func stitch(_ path: CGPath, width: CGFloat, opacity: Float = 1) -> CAShapeLayer {
    let l = CAShapeLayer()
    l.frame = art.bounds
    l.path = path
    l.fillColor = nil
    l.strokeColor = theme.accent.cgColor
    l.lineWidth = width
    l.lineCap = .round
    l.lineJoin = .round
    l.opacity = opacity
    l.contentsScale = scale
    if !theme.dark {
      l.shadowColor = theme.edge.cgColor
      l.shadowOpacity = 0.26
      l.shadowRadius = 0.6
      l.shadowOffset = .zero
    }
    return l
  }
  func stitch(_ d: String, width: CGFloat, in frame: CGRect, flip: Bool, opacity: Float = 1) -> CAShapeLayer {
    let l = CAShapeLayer()
    l.frame = frame
    var t = CGAffineTransform.identity
    if flip { t = CGAffineTransform(translationX: frame.width, y: 0).scaledBy(x: -1, y: 1) }
    l.path = SVGPath.parse(d, t)
    l.fillColor = nil
    l.strokeColor = theme.accent.cgColor
    l.lineWidth = width
    l.lineCap = .round
    l.lineJoin = .round
    l.opacity = opacity
    l.contentsScale = scale
    if !theme.dark {
      l.shadowColor = theme.edge.cgColor
      l.shadowOpacity = 0.26
      l.shadowRadius = 0.6
      l.shadowOffset = .zero
    }
    return l
  }
}

// ── Thread: a fine line down the margin that blooms at the message ──────

final class ThreadRenderer: StyleRenderer {
  override class var style: OverlayStyleName { .thread }
  override var inset: CGFloat { 6 }
  override func words(_ s: OverlayScene) -> [(lead: (String, String?)?, text: String)] {
    guard s.state == .live else { return super.words(s) }
    return [((s.who, s.peer), s.line), ((s.who, s.peer), ""), (nil, s.peer.map { "With \($0)" } ?? s.who), (nil, "")]
  }
  // spec.md, Thread: origin at the message's bottom left (mirrored for the person's own, on the
  // right). The line starts min(160, height + 106) above it at x −15, runs down to (−15, −8) and
  // curls, via (−15, 14), into (1, 14): the middle of the mark's line. Its top third fades in.
  override func decorate(_ art: CALayer, bubble b: CGRect, mine: Bool, kind: MarkLayer.Kind) {
    let sx: CGFloat = mine ? -1 : 1, ox = mine ? b.maxX : b.minX, oy = b.maxY
    func P(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + sx * x, y: oy + y) }
    let L = min(160, b.height + 106)
    // spec.md: where there's no margin for x −15 (WhatsApp leaves little past the person's own
    // bubbles), the gutter form: x −6, ending at (3, 14), with a smaller star.
    let room = mine ? art.bounds.width - b.maxX : b.minX
    let gutter = room < 19
    let mx: CGFloat = gutter ? -max(2, min(6, room - 3)) : -15
    let path = CGMutablePath()
    path.move(to: P(mx, -L))
    path.addLine(to: P(mx, -8))
    path.addQuadCurve(to: P(gutter ? 3 : 1, 14), control: P(mx, 14))
    let box = path.boundingBox.insetBy(dx: -3, dy: -3)
    let route = stitch(path, width: 1.25, opacity: 0.42)
    let feather = CAGradientLayer()
    feather.frame = box
    feather.colors = [NSColor.clear.cgColor, NSColor.black.cgColor, NSColor.black.cgColor]
    feather.locations = [0, 0.34, 1]
    let maskHost = CALayer()
    maskHost.frame = art.bounds
    maskHost.addSublayer(feather)
    route.mask = maskHost
    art.addSublayer(route)
    Motion.trace(route, duration: 0.78, curve: Motion.curve(0.25, 0.8, 0.35, 1))
    if kind == .live {
      let travel = stitch(path, width: 1.8)
      Motion.stream(travel, length: SVGPath.length(path), dash: 0.18, duration: 3.6, curve: Motion.curve(0.4, 0, 0.3, 1))
      art.addSublayer(travel)
    }
    // At y −7 on the line: a 14 × 16 star that blooms while they talk; a dot after, and while following.
    let fl = CAShapeLayer()
    let c = P(mx, -7)
    fl.frame = CGRect(x: c.x - 9, y: c.y - 9, width: 18, height: 18)
    if gutter { fl.setAffineTransform(CGAffineTransform(scaleX: 0.58, y: 0.58)) }
    fl.path = kind == .live ? SVGPath.parse("M0-8 Q1-1 7 0 Q1 1 0 8 Q-1 1-7 0 Q-1-1 0-8", CGAffineTransform(translationX: 9, y: 9)) : CGPath(ellipseIn: CGRect(x: 7, y: 7, width: 4, height: 4), transform: nil)
    fl.fillColor = theme.accent.cgColor
    fl.contentsScale = scale
    art.addSublayer(fl)
    if kind == .live, !Motion.reduce {
      let s = CAKeyframeAnimation(keyPath: "transform.scale")
      let k: CGFloat = gutter ? 0.58 : 1
      s.values = [0.75 * k, 0.75 * k, 1.18 * k, 0.75 * k]
      s.keyTimes = [0, 0.53, 0.73, 1]
      let o = CAKeyframeAnimation(keyPath: "opacity")
      o.values = [0.6, 0.6, 1, 0.6]
      o.keyTimes = [0, 0.53, 0.73, 1]
      let g = CAAnimationGroup()
      g.animations = [s, o]
      g.duration = 3.6
      g.timingFunction = Motion.easeInOut
      g.repeatCount = .infinity
      fl.add(g, forKey: "bloom")
    } else { Motion.appear(fl, duration: 0.3, delay: 0.5) }
  }
}

// ── Halo: a fine stroke that hugs the bottom of the message ─────────────

final class HaloRenderer: StyleRenderer {
  override class var style: OverlayStyleName { .halo }
  override func decorate(_ art: CALayer, bubble b: CGRect, mine: Bool, kind: MarkLayer.Kind) {
    guard b.width > 8 else { return } // no bubble to hug (Slack, Discord)
    let w = b.width.rounded(), h = b.height.rounded()
    let rad: CGFloat = geo.bubbles.isEmpty ? 3 : 10
    let d = "M0 \(h - 10) Q0 \(h + 1) \(rad) \(h + 1) H\(w - rad) Q\(w) \(h + 1) \(w) \(h - 10)"
    let frame = CGRect(x: b.minX, y: b.minY, width: w, height: h + 3)
    let route = stitch(d, width: 1.5, in: frame, flip: false, opacity: 0.42)
    // Drawn from the side the mark sits on.
    if mine { route.path = SVGPath.parse(d, CGAffineTransform(translationX: w, y: 0).scaledBy(x: -1, y: 1)) }
    art.addSublayer(route)
    Motion.trace(route, duration: 0.78, curve: Motion.curve(0.25, 0.8, 0.35, 1))
    if kind == .live {
      let sh = stitch(d, width: 2, in: frame, flip: mine)
      sh.shadowColor = theme.accent.cgColor
      sh.shadowOpacity = 1
      sh.shadowRadius = 3
      sh.shadowOffset = .zero
      Motion.stream(sh, length: SVGPath.length(sh.path!), dash: 0.22, duration: 3.8, curve: Motion.easeInOut)
      art.addSublayer(sh)
    }
  }
}

// ── Ink: a hooked stroke from the message, and the words written out ───

final class InkRenderer: StyleRenderer {
  override class var style: OverlayStyleName { .ink }
  override var inset: CGFloat { 8 }
  override func words(_ s: OverlayScene) -> [(lead: (String, String?)?, text: String)] {
    guard s.state == .live else { return super.words(s) }
    return [(nil, s.line.isEmpty ? (s.peer.map { "Checking with \($0)" } ?? "\(s.who) is on it") : s.line), (nil, s.peer.map { "With \($0)" } ?? s.who), (nil, "")]
  }
  override func didBuild(_ m: MarkLayer) {
    guard m.kind == .settled else { return }
    let u = CAShapeLayer()
    u.fillColor = nil
    u.strokeColor = theme.accent.cgColor
    u.lineWidth = 1.65
    u.lineCap = .round
    u.lineJoin = .round
    u.contentsScale = scale
    u.anchorPoint = .zero
    u.path = SVGPath.parse(MarkLayer.nibPath)
    m.underline = u
    m.addSublayer(u)
    Motion.trace(u, duration: 0.62, curve: Motion.curve(0.32, 0, 0.15, 1), delay: 0.24)
    // The words appear as if written, left to right (CSS `showInk`).
    if !Motion.reduce {
      let mask = CALayer()
      mask.backgroundColor = NSColor.black.cgColor
      mask.anchorPoint = .zero
      mask.frame = CGRect(x: -8, y: -8, width: 2000, height: 60)
      m.words.mask = mask
      let a = CABasicAnimation(keyPath: "bounds.size.width")
      a.fromValue = 0
      a.toValue = 2000
      a.duration = 0.56 * 6 // the mask is wider than the words; this keeps the words' own reveal about .56 s
      a.timingFunction = Motion.easeOut
      mask.add(a, forKey: "write")
    }
  }
  override func decorate(_ art: CALayer, bubble b: CGRect, mine: Bool, kind: MarkLayer.Kind) {
    let edge = mine ? b.maxX : b.minX
    let x = mine ? edge - 33 + 9 : edge - 24
    let frame = CGRect(x: x, y: b.maxY - 13, width: 33, height: 37)
    let nib = stitch("M13 1C-5 13 2 33 26 27 Q18 27 19 25 M26 27 Q24 30 20 34", width: 1.65, in: frame, flip: mine)
    art.addSublayer(nib)
    Motion.trace(nib, duration: 0.62, curve: Motion.curve(0.32, 0, 0.15, 1))
  }
}

// ── Companion: the mark rests by the text box and goes to the message ───

final class CompanionRenderer: StyleRenderer {
  override class var style: OverlayStyleName { .companion }
  override var drawsRestUnderBubble: Bool { false }
  override func glyphSize(_ k: MarkLayer.Kind) -> CGFloat { k == .live ? 21 : k == .rest ? 15 : 17 }
  override func didBuild(_ m: MarkLayer) {
    if m.kind == .live { m.glyph.removeAllAnimations(); m.glyph.bars.forEach { $0.removeAllAnimations() }; m.glyph.float() }
  }
  override func words(_ s: OverlayScene) -> [(lead: (String, String?)?, text: String)] {
    guard s.state == .live else { return super.words(s) }
    return [(nil, s.line.isEmpty ? (s.peer.map { "Talking with \($0)" } ?? "\(s.who) is on it") : s.line), (nil, s.peer.map { "With \($0)" } ?? s.who), (nil, "")]
  }
  // When agents start: the mark leaves the text box and flies, in a low arc, to the message.
  override func animateIn(_ m: MarkLayer, from: OverlayScene) {
    guard m.kind == .live, from.state != .live, !Motion.reduce else { return }
    DispatchQueue.main.async { [weak self] in self?.fly(m) }
  }
  private func fly(_ m: MarkLayer) {
    guard let c = geo.composer, !m.isHidden else { return }
    let src = CGPoint(x: c.maxX - 68 + 10.5, y: c.midY)
    let gl = m.glyph
    let dstInPane = CGPoint(x: m.frame.minX + gl.position.x, y: m.frame.minY + gl.position.y)
    let dst = CGPoint(x: dstInPane.x + geo.pane.minX, y: dstInPane.y + geo.pane.minY)
    let sprite = GlyphLayer(size: 21, theme: theme)
    sprite.position = dst
    host.addSublayer(sprite)
    gl.opacity = 0
    let dx = dst.x - src.x, dy = dst.y - src.y
    var pos: [NSValue] = [], tf: [NSValue] = []
    for i in 0...30 {
      let t = CGFloat(i) / 30, s = sin(t * .pi)
      pos.append(NSValue(point: CGPoint(x: src.x + dx * t, y: src.y + dy * t - 18 * s)))
      var x = CATransform3DMakeScale(0.74 + 0.26 * t + 0.16 * s, 0.74 + 0.26 * t + 0.16 * s, 1)
      x = CATransform3DRotate(x, -12 * s * .pi / 180, 0, 0, 1)
      tf.append(NSValue(caTransform3D: x))
    }
    let p = CAKeyframeAnimation(keyPath: "position"); p.values = pos
    let r = CAKeyframeAnimation(keyPath: "transform"); r.values = tf
    let g = CAAnimationGroup()
    g.animations = [p, r]
    g.duration = 0.64
    g.timingFunction = Motion.curve(0.23, 0.76, 0.31, 1)
    g.fillMode = .forwards
    g.isRemovedOnCompletion = false
    // A faint trail along the arc.
    let trail = CAShapeLayer()
    let arc = CGMutablePath()
    arc.move(to: src)
    arc.addQuadCurve(to: dst, control: CGPoint(x: src.x + dx * 0.5, y: src.y + dy * 0.5 - 36))
    trail.path = arc
    trail.fillColor = nil
    trail.strokeColor = theme.accent.cgColor
    trail.lineWidth = 1.25
    trail.lineCap = .round
    trail.opacity = 0
    host.insertSublayer(trail, below: sprite)
    let ts = CAKeyframeAnimation(keyPath: "strokeEnd"); ts.values = [0, 0.28, 1]; ts.keyTimes = [0, 0.28, 1]
    let tb = CAKeyframeAnimation(keyPath: "strokeStart"); tb.values = [0, 0, 0.88]; tb.keyTimes = [0, 0.28, 1]
    let to = CAKeyframeAnimation(keyPath: "opacity"); to.values = [0, 0.74, 0]; to.keyTimes = [0, 0.28, 1]
    let tg = CAAnimationGroup(); tg.animations = [ts, tb, to]; tg.duration = 0.64; tg.timingFunction = g.timingFunction
    CATransaction.begin()
    CATransaction.setCompletionBlock { sprite.removeFromSuperlayer(); trail.removeFromSuperlayer(); gl.opacity = 1 }
    sprite.add(g, forKey: "fly")
    trail.add(tg, forKey: "trail")
    CATransaction.commit()
  }
}

// ── The draft by the text box (Suggestion) ──────────────────────────────

final class DraftLayer: CALayer {
  let text: String
  let theme: OverlayTheme
  private let glyph: GlyphLayer
  private let words = CATextLayer()
  private let copy = CATextLayer()
  private let back = CALayer()
  private(set) var copyFrame = CGRect.zero
  private var nib: CAShapeLayer?
  var copied = false { didSet { copy.string = copyLabel } }

  init(text: String, theme: OverlayTheme, scale: CGFloat, ink: Bool) {
    self.text = text
    self.theme = theme
    glyph = GlyphLayer(size: 17, theme: theme)
    super.init()
    anchorPoint = .zero
    // Over WhatsApp's placeholder, in the box's own colour, so only the draft shows.
    back.backgroundColor = theme.field.cgColor
    back.cornerRadius = 8
    back.anchorPoint = .zero
    addSublayer(back)
    addSublayer(glyph)
    for t in [words, copy] {
      t.contentsScale = scale
      t.anchorPoint = .zero
      t.truncationMode = .none
      addSublayer(t)
    }
    words.opacity = 0.78
    copy.string = copyLabel
    if ink {
      let n = CAShapeLayer()
      n.fillColor = nil
      n.strokeColor = theme.accent.cgColor
      n.lineWidth = 1.65
      n.lineCap = .round
      n.contentsScale = scale
      n.anchorPoint = .zero
      addSublayer(n)
      nib = n
    }
  }
  override init(layer: Any) { text = ""; theme = OverlayTheme(dark: true); glyph = GlyphLayer(layer: layer); super.init(layer: layer) }
  required init?(coder: NSCoder) { fatalError() }

  private var copyLabel: NSAttributedString {
    NSAttributedString(string: copied ? "Copied" : "Copy", attributes: [.font: Brand.text(11, .medium), .foregroundColor: theme.ink])
  }

  // Inside the text box, from its left edge, as wide as there is room.
  func place(in c: CGRect) {
    let h: CGFloat = 30
    let font = NSFont(name: "Georgia-Italic", size: 14) ?? .systemFont(ofSize: 14)
    let copyW = ceil(copyLabel.size().width) + 14
    let room = c.width - 6 - 17 - 7 - 8 - copyW
    let s = NSAttributedString(string: text.replacingOccurrences(of: "\n", with: " "), attributes: [.font: font, .foregroundColor: theme.ink])
    let ww = min(ceil(s.size().width) + 2, max(0, room))
    words.string = fitted(s, ww)
    glyph.position = CGPoint(x: 2 + 8.5, y: h / 2)
    let lh = lineHeight(font), ch = lineHeight(Brand.text(11, .medium))
    words.frame = CGRect(x: 2 + 17 + 7, y: ((h - lh) / 2).rounded(), width: ww, height: lh)
    copy.frame = CGRect(x: words.frame.maxX + 8, y: ((h - ch) / 2).rounded(), width: copyW, height: ch)
    copy.alignmentMode = .center
    copyFrame = copy.frame.insetBy(dx: -4, dy: -6)
    let total = copy.frame.maxX + 4
    back.frame = CGRect(x: -2, y: 3, width: total + 4, height: h - 6)
    if let n = nib {
      n.frame = CGRect(x: words.frame.minX, y: words.frame.maxY - 3, width: ww, height: 6)
      n.path = SVGPath.parse(MarkLayer.nibPath, CGAffineTransform(scaleX: max(1, ww) / 150, y: 1))
    }
    bounds = CGRect(x: 0, y: 0, width: total, height: h)
    position = CGPoint(x: (c.minX + 2).rounded(), y: (c.midY - h / 2).rounded())
  }
}

// ── The card with the exchange (Expanded): the only card ────────────────

final class PopLayer: CALayer {
  private(set) var closeFrame = CGRect.zero
  init(title: String, steps: [OverlayStep], theme: OverlayTheme, scale: CGFloat, width: CGFloat) {
    super.init()
    anchorPoint = .zero
    backgroundColor = theme.paper.cgColor
    cornerRadius = 13
    borderWidth = 1
    borderColor = theme.popline.cgColor
    shadowColor = NSColor.black.cgColor
    shadowOpacity = 0.18
    shadowRadius = 12
    shadowOffset = CGSize(width: 0, height: -8)
    let pad: CGFloat = 14
    let inner = width - pad * 2
    let g = GlyphLayer(size: 17, theme: theme)
    g.position = CGPoint(x: pad + 8.5, y: 12 + 10)
    addSublayer(g)
    let t = CATextLayer()
    t.contentsScale = scale
    t.anchorPoint = .zero
    let tf = NSFont(name: "Georgia-Italic", size: 16) ?? .systemFont(ofSize: 16)
    let tw = inner - 17 - 6 - 26
    t.string = fitted(NSAttributedString(string: title, attributes: [.font: tf, .foregroundColor: theme.ink]), tw)
    let th = lineHeight(tf)
    t.frame = CGRect(x: pad + 17 + 6, y: 12 + 10 - th / 2, width: inner - 17 - 6 - 26, height: th)
    addSublayer(t)
    let x = CAShapeLayer()
    x.path = SVGPath.parse("M5 5l14 14M19 5 5 19", CGAffineTransform(scaleX: 15.0 / 24, y: 15.0 / 24))
    x.strokeColor = theme.sub.cgColor
    x.lineWidth = 1.8 * 24 / 15 * 0.6
    x.lineCap = .round
    x.frame = CGRect(x: width - pad - 20, y: 14, width: 15, height: 15)
    addSublayer(x)
    closeFrame = x.frame.insetBy(dx: -6, dy: -6)
    // The steps, beside a fine apricot rule.
    var y: CGFloat = 12 + 20 + 9
    let top = y
    for s in steps {
      let a = NSMutableAttributedString(string: s.mine ? "↗ " : "↙ ", attributes: [.font: Brand.text(12, .medium), .foregroundColor: theme.ink])
      a.append(NSAttributedString(string: s.name + "  ", attributes: [.font: Brand.text(12, .bold), .foregroundColor: theme.text]))
      a.append(NSAttributedString(string: s.text, attributes: [.font: Brand.text(13), .foregroundColor: theme.text]))
      // Measured the way the layer lays it out (Core Text), so nothing is cut.
      let fs = CTFramesetterCreateWithAttributedString(a)
      let fit = CTFramesetterSuggestFrameSizeWithConstraints(fs, CFRange(location: 0, length: 0), nil, CGSize(width: inner - 11, height: 400), nil)
      let h = min(ceil(fit.height) + 2, 5 * 18)
      let l = CATextLayer()
      l.contentsScale = scale
      l.anchorPoint = .zero
      l.isWrapped = true
      l.string = a
      l.frame = CGRect(x: pad + 11, y: y, width: inner - 11, height: h)
      addSublayer(l)
      y += h + 7
    }
    if !steps.isEmpty {
      let rule = CALayer()
      rule.backgroundColor = theme.accent.cgColor
      rule.frame = CGRect(x: pad, y: top, width: 1, height: y - 7 - top)
      addSublayer(rule)
    }
    bounds = CGRect(x: 0, y: 0, width: width, height: y + 12 - (steps.isEmpty ? 9 : 7))
  }
  override init(layer: Any) { super.init(layer: layer) }
  required init?(coder: NSCoder) { fatalError() }
}

// ── The canvas over the chat window ─────────────────────────────────────

final class CanvasView: NSView {
  override var isFlipped: Bool { true }
  var onMouseDown: ((CGPoint) -> Void)?
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with e: NSEvent) { onMouseDown?(convert(e.locationInWindow, from: nil)) }
  override func hitTest(_ point: NSPoint) -> NSView? { self }
}

// A borderless panel the size of the screen the chat window is on. It never
// becomes key or main and doesn't activate Waffles when clicked.
final class OverlayCanvas: NSPanel {
  let canvas = CanvasView()
  let windowLayer = CALayer() // at the chat window's frame
  private(set) var renderer: StyleRenderer?
  private var screenFrame: NSRect = .zero
  private var scale: CGFloat = 2
  var theme = OverlayTheme(dark: true)

  init() {
    super.init(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    isFloatingPanel = true
    level = .floating
    hidesOnDeactivate = false
    becomesKeyOnlyIfNeeded = true
    isReleasedWhenClosed = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    ignoresMouseEvents = true
    animationBehavior = .none
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient, .stationary]
    setAccessibilityTitle("Waffles")
    canvas.wantsLayer = true
    canvas.layerContentsRedrawPolicy = .never
    contentView = canvas
    windowLayer.anchorPoint = .zero
    canvas.layer?.addSublayer(windowLayer)
  }
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  func use(_ style: OverlayStyleName) {
    if let r = renderer, type(of: r).style == style { return }
    renderer?.teardown()
    let cls: StyleRenderer.Type = [.thread: ThreadRenderer.self, .halo: HaloRenderer.self, .companion: CompanionRenderer.self, .ink: InkRenderer.self][style]!
    renderer = cls.init(host: windowLayer, theme: theme, scale: scale)
  }

  // Follow the chat window (screen, top-left coordinates): cover its screen, put the layer on it.
  func follow(_ g: ChatGeometry) {
    let cocoaWin = cocoa(g.window)
    let screen = NSScreen.screens.first { $0.frame.contains(NSPoint(x: cocoaWin.midX, y: cocoaWin.midY)) } ?? NSScreen.screens.first { $0.frame.intersects(cocoaWin) } ?? NSScreen.main
    if let s = screen, s.frame != screenFrame {
      screenFrame = s.frame
      scale = s.backingScaleFactor
      setFrame(s.frame, display: false)
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    // The screen's top in top-left coordinates.
    let screenTop = (NSScreen.screens.first?.frame.height ?? 0) - screenFrame.maxY
    windowLayer.frame = CGRect(x: g.window.minX - screenFrame.minX, y: g.window.minY - screenTop, width: g.window.width, height: g.window.height)
    CATransaction.commit()
    if !isVisible { orderFrontRegardless() }
  }
}
