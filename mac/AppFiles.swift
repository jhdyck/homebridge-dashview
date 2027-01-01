import Foundation

enum AppFiles {
    static let identifier = "local.homebridge.dashview.sync"

    // Only remove known app-owned locations in this user's Library.
    static func removeData(in library: URL) throws {
        let manager = FileManager.default
        let paths = [
            "Application Support/\(identifier)",
            "Caches/\(identifier)",
            "HTTPStorages/\(identifier)",
            "HTTPStorages/\(identifier).binarycookies",
            "Saved Application State/\(identifier).savedState",
            "Preferences/\(identifier).plist"
        ]
        func remove(_ url: URL) throws {
            guard url.deletingLastPathComponent().resolvingSymlinksInPath().path ==
                  url.deletingLastPathComponent().standardizedFileURL.path else {
                throw Problem("Could not safely remove \(url.lastPathComponent) from a linked folder.")
            }
            do { try manager.removeItem(at: url) }
            catch CocoaError.fileNoSuchFile { }
        }
        for path in paths { try remove(library.appending(path: path)) }

        let support = library.appending(path: "Application Support/Homebridge DashView Sync")
        if manager.fileExists(atPath: support.path) {
            try remove(support.appending(path: "connection.json"))
            if try manager.contentsOfDirectory(atPath: support.path).isEmpty {
                try remove(support)
            }
        }
    }
}
