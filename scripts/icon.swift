import AppKit

let source = URL(filePath: "mac/mark.svg")
let iconset = URL(filePath: CommandLine.arguments[1])
let resources = URL(filePath: CommandLine.arguments[2])

// Use the same three paths without the glass or background for the menu bar.
let svg = try XMLDocument(contentsOf: source)
let silhouette = try svg.nodes(forXPath: "//*[@id='silhouette']").first!
let template = """
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="12 11 78 78">
\(silhouette.xmlString)
</svg>
"""
let templateURL = resources.appending(path: "DashViewTemplate.svg")
try template.write(to: templateURL, atomically: true, encoding: .utf8)
precondition(NSImage(contentsOf: templateURL)?.size == NSSize(width: 18, height: 18))

let mark = NSImage(contentsOf: source)!
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let n = size * scale
        let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
        let inset = CGFloat((Double(n) * 0.096).rounded())
        let rect = CGRect(x: 0, y: 0, width: n, height: n).insetBy(dx: inset, dy: inset)
        let radius = rect.width * 0.225
        let mask = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.25)
        shadow.shadowBlurRadius = inset * 0.36
        shadow.shadowOffset = CGSize(width: 0, height: -inset * 0.20)
        shadow.set()
        NSColor.black.setFill()
        mask.fill()
        NSGraphicsContext.restoreGraphicsState()
        mask.addClip()
        mark.draw(in: rect)
        NSGraphicsContext.restoreGraphicsState()
        let path = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try image.representation(using: .png, properties: [:])!.write(to: iconset.appending(path: path))
    }
}
