// From desktop/ on macOS: swift build_icons.swift
import AppKit

let html = try String(contentsOfFile: "../index.html", encoding: .utf8)
let css = try String(contentsOfFile: "../style.css", encoding: .utf8)
let path = html.components(separatedBy: #"<div class="brand">"#)[1]
    .components(separatedBy: "<path d=\"")[1].components(separatedBy: "\"")[0]
let pine = css.components(separatedBy: "--pine:")[1].components(separatedBy: ";")[0]

// Keep the vector mark and its fill in sync with the header. Render a larger
// tile on Windows, where icons are frequently drawn at only 16 physical pixels.
func render(_ size: Int, windows: Bool = false) -> Data {
    let viewBox = windows ? "72 72 880 880" : "0 0 1024 1024"
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="2048" height="2048" viewBox="\(viewBox)">
      <defs>
        <linearGradient id="base" x1="0" y1="0" x2=".85" y2="1">
          <stop offset="0" stop-color="#ffffff"/><stop offset=".45" stop-color="#f1f8f4"/>
          <stop offset="1" stop-color="#a9cec6"/>
        </linearGradient>
        <radialGradient id="sky" cx=".97" cy=".04" r=".78">
          <stop offset="0" stop-color="#bbd5e4"/><stop offset="1" stop-color="#bbd5e4" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="warm" cx="0" cy=".9" r=".83">
          <stop offset="0" stop-color="#ffedd1"/><stop offset="1" stop-color="#fcfaf3" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="rim" x1=".2" y1="0" x2=".65" y2="1">
          <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#709991" stop-opacity=".32"/>
        </linearGradient>
      </defs>
      <rect x="100" y="100" width="824" height="824" rx="188" fill="url(#base)"/>
      <rect x="100" y="100" width="824" height="824" rx="188" fill="url(#sky)"/>
      <rect x="100" y="100" width="824" height="824" rx="188" fill="url(#warm)" stroke="url(#rim)" stroke-width="6"/>
      <g transform="translate(214 195) scale(13.8)" fill="#ffffff" opacity=".68"><path d="\(path)"/></g>
      <g transform="translate(214 190) scale(13.8)" fill="\(pine)"><path d="\(path)"/></g>
    </svg>
    """
    let image = NSImage(data: Data(svg.utf8))!
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                                  isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 32)!
    NSGraphicsContext.saveGraphicsState()
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    if !windows {
        context.cgContext.setShadow(offset: CGSize(width: 0, height: -Double(size) / 65),
                                    blur: Double(size) / 36, color: NSColor.black.withAlphaComponent(0.22).cgColor)
    }
    image.draw(in: NSRect(origin: .zero, size: bitmap.size))
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])!
}

let folder = URL(fileURLWithPath: "Aqua-\(UUID().uuidString).iconset")
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
defer { try? FileManager.default.removeItem(at: folder) }
for size in [16, 32, 128, 256, 512] {
    for scale in 1...2 {
        let name = "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"
        let png = render(size * scale)
        try png.write(to: folder.appendingPathComponent(name))
        if size * scale == 1024 { try png.write(to: URL(fileURLWithPath: "Aqua.png")) }
    }
}
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", "-o", "Aqua.icns", folder.path]
try tool.run()
tool.waitUntilExit()
guard tool.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }

// ICO directory followed by PNG representations. Width 0 denotes 256 px.
let sizes = [16, 32, 48, 64, 128, 256]
var directory = Data([0, 0, 1, 0, UInt8(sizes.count), 0]), images = Data()
for size in sizes {
    let side = UInt8(size % 256), png = render(size, windows: true)
    directory.append(contentsOf: [side, side, 0, 0, 1, 0, 32, 0])
    for n in [png.count, 6 + sizes.count * 16 + images.count] {
        withUnsafeBytes(of: UInt32(n).littleEndian) { directory.append(contentsOf: $0) }
    }
    images.append(png)
}
try (directory + images).write(to: URL(fileURLWithPath: "Aqua.ico"))
