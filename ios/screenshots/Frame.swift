// Puts a screen of the app under its headline, in a plain device on Ordewell's dark.
//   frame <out.png> <width> <height> <phone|pad> <dark|light> <headline> <screen.png>
// Nothing of the screen itself is changed: it is whole, scaled, and has its corners cut. A phone gets the cut-out for the
// camera that a simulator's picture leaves out.
import AppKit

let args = Array(CommandLine.arguments.dropFirst())
let (out, width, height, pad, dark, words) = (args[0], Double(args[1])!, Double(args[2])!, args[3] == "pad", args[4] == "dark", args[5])
guard let screen = NSBitmapImageRep(data: try Data(contentsOf: URL(fileURLWithPath: args[6])))?.cgImage else { fatalError("no picture in \(args[6])") }

let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
// No alpha channel at all: the App Store takes no picture with one.
let c = CGContext(data: nil, width: Int(width), height: Int(height), bitsPerComponent: 8, bytesPerRow: 0, space: rgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
c.interpolationQuality = .high
// From the top, as a page is read.
c.translateBy(x: 0, y: height); c.scaleBy(x: 1, y: -1)

func colour(_ hex: Int, _ alpha: Double = 1) -> CGColor {
    CGColor(colorSpace: rgb, components: [Double(hex >> 16) / 255, Double(hex >> 8 & 255) / 255, Double(hex & 255) / 255, alpha])!
}
let u = width / 1206 // one pixel of the smallest picture

// The site's ground (#070d11), with the logo's cyan (#0891b2) as a light behind the device. Worked out here and not
// by CGGradient, whose fine grain no PNG can pack: each picture would be three times the size.
// A dark app is black to its edges and would sink into that ground, so behind it the light is stronger, and as tall as the device.
let middle = (x: width / 2, y: height * (dark ? 0.5 : 0.40)), strength = dark ? 0.62 : 0.46
let reach = width * (dark ? 1.25 : 0.95), tallness = dark ? max(reach, height * 0.8) : reach
let pixels = c.data!.assumingMemoryBound(to: UInt8.self), row = c.bytesPerRow
for y in 0..<Int(height) {
    for x in 0..<Int(width) {
        let away = min(1, hypot((Double(x) - middle.x) / reach, (Double(y) - middle.y) / tallness))
        let light = strength * (1 - away) * (1 - away)
        for (at, (ground, cyan)) in [(7.0, 8.0), (13.0, 145.0), (17.0, 178.0)].enumerated() {
            pixels[y * row + x * 4 + at] = UInt8((ground + (cyan - ground) * light).rounded())
        }
    }
}

// The headline.
let size = (pad ? 84 : 116) * u
let style = NSMutableParagraphStyle(); style.alignment = .center; style.lineHeightMultiple = 0.98
let title = NSAttributedString(string: words, attributes: [
    .font: NSFont.systemFont(ofSize: size, weight: .bold), .foregroundColor: NSColor(cgColor: colour(0xF5F7FA))!, .kern: -0.022 * size, .paragraphStyle: style,
])
let top = (pad ? 66 : 128) * u, room = (pad ? 188 : 256) * u
func tall(_ across: Double) -> Double { title.boundingRect(with: NSSize(width: across, height: 10_000), options: [.usesLineFragmentOrigin]).height }
// As narrow as its lines allow, so no word is left alone on the last one.
var across = pad ? width * 0.62 : width - 2 * 70 * u
let needs = tall(across)
while tall(across - 8 * u) <= needs { across -= 8 * u }
across += 8 * u
precondition(needs <= room * 1.12, "the headline \"\(words)\" does not fit its place")

// The device: a dark rim with a light edge, and the screen in it.
let shown = width * (pad ? 0.768 : 0.765), rim = (pad ? 24 : 22) * u
let box = CGRect(x: (width - shown) / 2, y: top + room + (pad ? 64 : 92) * u, width: shown, height: shown * Double(screen.height) / Double(screen.width))
let corner = shown * (pad ? 0.024 : 0.135)
func round(_ rect: CGRect, _ radius: Double) -> CGPath { CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil) }
let body = box.insetBy(dx: -rim, dy: -rim)
c.saveGState()
c.setShadow(offset: CGSize(width: 0, height: -30 * u), blur: 120 * u, color: colour(0x000000, dark ? 0.55 : 0.75))
let edge = (!dark ? 4 : pad ? 5 : 7) * u, metal = round(body.insetBy(dx: -edge, dy: -edge), corner + rim + edge)
c.addPath(metal); c.setFillColor(colour(0x5A6770)); c.fillPath()
c.restoreGState()
if dark {
    // The screen gives no light of its own here, so the edge is brighter, as metal lit from above.
    c.saveGState()
    c.addPath(metal); c.clip()
    let shine = CGGradient(colorsSpace: rgb, colors: [colour(0xC3D0D8), colour(0x7D8D97), colour(0x5F6E78)] as CFArray, locations: [0, 0.45, 1])!
    c.drawLinearGradient(shine, start: CGPoint(x: 0, y: body.minY), end: CGPoint(x: 0, y: body.maxY), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    c.restoreGState()
}
c.addPath(round(body, corner + rim)); c.setFillColor(colour(dark ? 0x0D1317 : 0x05080A)); c.fillPath()
c.saveGState()
c.addPath(round(box, corner)); c.clip()
c.translateBy(x: 0, y: box.midY * 2); c.scaleBy(x: 1, y: -1)
c.draw(screen, in: box)
c.restoreGState()
if !pad {
    let island = CGRect(x: width / 2 - shown * 0.155, y: box.minY + shown * 0.035, width: shown * 0.31, height: shown * 0.092)
    c.addPath(round(island, island.height / 2)); c.setFillColor(colour(0x000000)); c.fillPath()
}

// Last, so that the device's shadow never lies on the words.
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(cgContext: c, flipped: true)
title.draw(with: NSRect(x: (width - across) / 2, y: top + (room - needs) / 2, width: across, height: needs), options: [.usesLineFragmentOrigin])
NSGraphicsContext.restoreGraphicsState()

let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, "public.png" as CFString, 1, nil)!
CGImageDestinationAddImage(file, c.makeImage()!, nil)
guard CGImageDestinationFinalize(file) else { fatalError("could not write \(out)") }
