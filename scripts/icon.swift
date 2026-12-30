import AppKit

// Use the same vector mark as the web app, inset to the macOS icon grid.
let mark = NSImage(contentsOfFile: "mac/mark.svg")!
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let n = size * scale
        let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
        let inset = CGFloat((Double(n) * 0.096).rounded())
        let rect = CGRect(x: inset,y: inset,width: CGFloat(n)-2*inset,height: CGFloat(n)-2*inset)
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.25)
        shadow.shadowBlurRadius = inset*0.36
        shadow.shadowOffset = CGSize(width: 0,height: -inset*0.20)
        shadow.set()
        mark.draw(in: rect)
        NSGraphicsContext.restoreGraphicsState()
        let path = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try image.representation(using: .png,properties: [:])!.write(to: URL(filePath: CommandLine.arguments[1]).appending(path: path))
    }
}
