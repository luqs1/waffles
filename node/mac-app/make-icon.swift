// Draws Waffles' icons from the brand's own SVGs (mac-app/brand/):
//   the app icon: the "ff" mark on a white rounded square (Apple's 824pt-in-1024 grid)
//   the menu-bar icon: the one-colour mark, as a template image (macOS tints it)
//   swift make-icon.swift AppIcon.icns     (also writes icon-1024.png and MenuIcon.png, MenuIcon@2x.png beside it)
// Needs macOS 13+ to build (NSImage reads SVG); the app it makes runs on 12.
import AppKit

let here = (CommandLine.arguments[0] as NSString).deletingLastPathComponent
let brand = (here.isEmpty ? "." : here) + "/brand"
func svg(_ name: String) -> NSImage {
  guard let d = FileManager.default.contents(atPath: "\(brand)/\(name)"), let i = NSImage(data: d) else { fatalError("can't read \(brand)/\(name)") }
  return i
}
let mark = svg("waffles-icon.svg")          // letters #151515, crossbars #FF9459, transparent
let mono = svg("waffles-menubar.svg")       // all black, transparent
let S: CGFloat = 1024
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
func rgb(_ hex: Int, _ a: CGFloat = 1) -> CGColor {
  CGColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}

func drawIcon(_ ctx: CGContext) {
  let body = CGRect(x: 100, y: 100, width: 824, height: 824)
  let shape = CGPath(roundedRect: body, cornerWidth: 186, cornerHeight: 186, transform: nil)
  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: rgb(0x000000, 0.25))
  ctx.addPath(shape); ctx.setFillColor(rgb(0xffffff)); ctx.fillPath()
  ctx.restoreGState()
  // A hairline so white-on-white still has an edge.
  ctx.addPath(CGPath(roundedRect: body.insetBy(dx: 1, dy: 1), cornerWidth: 185, cornerHeight: 185, transform: nil))
  ctx.setStrokeColor(rgb(0x151515, 0.08)); ctx.setLineWidth(2); ctx.strokePath()
  // The mark: its SVG is 240 square with the glyph centred; 240 → 760 puts the glyph at about 540pt.
  let g = NSGraphicsContext(cgContext: ctx, flipped: false)
  NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = g
  mark.draw(in: NSRect(x: 132, y: 132, width: 760, height: 760))
  NSGraphicsContext.restoreGraphicsState()
}

func png(_ px: Int, _ path: String, _ draw: (CGContext) -> Void) {
  let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.interpolationQuality = .high
  draw(ctx)
  let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.icns"
let dir = { let d = (out as NSString).deletingLastPathComponent; return d.isEmpty ? "." : d }()
let set = NSTemporaryDirectory() + "waffles-\(getpid()).iconset"
try! FileManager.default.createDirectory(atPath: set, withIntermediateDirectories: true)
for (pt, scale) in [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)] {
  let px = pt * scale
  png(px, "\(set)/icon_\(pt)x\(pt)\(scale == 2 ? "@2x" : "").png") { ctx in ctx.scaleBy(x: CGFloat(px) / S, y: CGFloat(px) / S); drawIcon(ctx) }
}
png(1024, dir + "/icon-1024.png") { drawIcon($0) }
// Menu bar: 18pt square, the glyph filling most of it (its SVG has ~12% margin).
for (px, name) in [(18, "MenuIcon.png"), (36, "MenuIcon@2x.png")] {
  png(px, "\(dir)/\(name)") { ctx in
    let g = NSGraphicsContext(cgContext: ctx, flipped: false)
    NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = g
    let p = CGFloat(px)
    mono.draw(in: NSRect(x: -p * 0.14, y: -p * 0.14, width: p * 1.28, height: p * 1.28))
    NSGraphicsContext.restoreGraphicsState()
  }
}
let p = Process()
p.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
p.arguments = ["-c", "icns", set, "-o", out]
try! p.run(); p.waitUntilExit()
try? FileManager.default.removeItem(atPath: set)
print("wrote", out)
