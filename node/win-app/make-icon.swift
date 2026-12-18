// Writes Waffles.ico (the Windows app's icon, every size Windows asks for)
// from the Mac icon's 1024 px drawing: swift make-icon.swift <icon-1024.png> Waffles.ico
// (sh mac-app/build.sh, or `swift mac-app/make-icon.swift x.icns`, writes icon-1024.png.)
import AppKit
let src = NSImage(contentsOfFile: CommandLine.arguments[1])!
let out = URL(fileURLWithPath: CommandLine.arguments[2])
let sizes = [16, 20, 24, 32, 40, 48, 64, 256]
var pngs: [Data] = []
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
for px in sizes {
  let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.interpolationQuality = .high
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
  // The Mac drawing leaves a 10% margin for its shadow; Windows icons run closer to the edge.
  let p = CGFloat(px), m = p * 0.1 * 0.8
  src.draw(in: NSRect(x: -m, y: -m, width: p + 2 * m, height: p + 2 * m))
  NSGraphicsContext.restoreGraphicsState()
  let img = ctx.makeImage()!
  if px >= 256 { pngs.append(NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])!); continue }
  // Smaller sizes as classic 32-bit DIBs, which every Windows icon loader reads
  // (System.Drawing included): BITMAPINFOHEADER, BGRA rows bottom-up, then an all-clear AND mask.
  let rep = NSBitmapImageRep(cgImage: img)
  var d = Data()
  func le(_ v: Int, _ n: Int) { for i in 0..<n { d.append(UInt8((v >> (8 * i)) & 255)) } }
  le(40, 4); le(px, 4); le(px * 2, 4); le(1, 2); le(32, 2); le(0, 4); le(0, 4); le(0, 4); le(0, 4); le(0, 4); le(0, 4)
  for y in (0..<px).reversed() {
    for x in 0..<px {
      let c = rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
      let a = c.alphaComponent
      // colorAt gives straight (unpremultiplied) colour; DIB icons want straight too.
      d.append(UInt8((c.blueComponent * 255).rounded())); d.append(UInt8((c.greenComponent * 255).rounded())); d.append(UInt8((c.redComponent * 255).rounded())); d.append(UInt8((a * 255).rounded()))
    }
  }
  let maskRow = ((px + 31) / 32) * 4
  d.append(Data(count: maskRow * px))
  pngs.append(d)
}
// An .ico is a small directory of images (the 256 px one as PNG, Windows Vista and later).
var ico = Data()
func u16(_ v: Int) { ico.append(contentsOf: [UInt8(v & 255), UInt8(v >> 8 & 255)]) }
func u32(_ v: Int) { u16(v & 0xffff); u16(v >> 16) }
u16(0); u16(1); u16(sizes.count)
var offset = 6 + 16 * sizes.count
for (px, png) in zip(sizes, pngs) {
  ico.append(UInt8(px >= 256 ? 0 : px)); ico.append(UInt8(px >= 256 ? 0 : px)); ico.append(0); ico.append(0)
  u16(1); u16(32); u32(png.count); u32(offset)
  offset += png.count
}
pngs.forEach { ico.append($0) }
try! ico.write(to: out)
print("wrote \(out.path)")
