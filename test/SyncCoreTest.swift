import Foundation

@main
struct CoreTest {
    static func checkCleanup() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.resolvingSymlinksInPath().appending(path: UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        let cache = root.appending(path: "Caches/" + AppFiles.identifier)
        let other = root.appending(path: "Caches/another.app")
        let settings = root.appending(path: "Preferences/" + AppFiles.identifier + ".plist")
        let support = root.appending(path: "Application Support/Homebridge DashView Sync")
        let connection = support.appending(path: "connection.json")
        let unrelated = support.appending(path: "keep.txt")
        for url in [cache.appending(path: "data"), other, settings, connection, unrelated] {
            try manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data().write(to: url)
        }
        try AppFiles.removeData(in: root)
        try AppFiles.removeData(in: root)
        for url in [cache, settings, connection] { precondition(!manager.fileExists(atPath: url.path)) }
        for url in [other, unrelated] { precondition(manager.fileExists(atPath: url.path)) }
        try manager.removeItem(at: unrelated)
        try AppFiles.removeData(in: root)
        precondition(!manager.fileExists(atPath: support.path))
        let linked = root.appending(path: "HTTPStorages")
        try manager.createSymbolicLink(at: linked, withDestinationURL: root)
        let protectedFile = root.appending(path: AppFiles.identifier)
        try Data().write(to: protectedFile)
        do {
            try AppFiles.removeData(in: root)
            preconditionFailure("Unexpectedly followed a linked folder")
        } catch is Problem { }
        precondition(manager.fileExists(atPath: protectedFile.path))
    }

    static func checkUpdates() throws {
        func release(_ version: String, draft: Bool = false, preview: Bool = false,
                     host: String = "github.com", state: String = "uploaded") -> [String: Any] {
            let file = "DashView-Sync-\(version)-Mac.zip"
            let url = "https://\(host)/jhdyck/homebridge-dashview/releases/download/v3.0.0/\(file)"
            return ["draft": draft, "prerelease": preview, "tag_name": "v3.0.0",
                    "assets": [["name": file, "state": state, "browser_download_url": url]]]
        }
        let data = try JSONSerialization.data(withJSONObject: [
            release("2.0.0", draft: true), release("2.0.0", preview: true),
            release("2.0.0-beta.1"), release("2.0.0", host: "example.com"),
            release("2.0.0", state: "starter"), release("1.10.0"), release("1.9.0")
        ])
        let update = try MacUpdate.available(in: data, current: "1.9.9")
        precondition(update?.version == "1.10.0")
        precondition(update?.download.lastPathComponent == "DashView-Sync-1.10.0-Mac.zip")
        for current in ["1.10.0", "1.10.1", "3.0.0"] {
            let result = try MacUpdate.available(in: data, current: current)
            precondition(result == nil)
        }
        do {
            _ = try MacUpdate.available(in: Data("[]".utf8), current: "1.0.0")
            preconditionFailure("No Mac downloads incorrectly reported as up to date")
        } catch is Problem { }
    }

    static func main() async throws {
        try checkUpdates()
        try checkCleanup()
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Paris")!
        let rule = Visibility(scheduled: true, periods: [
            Hours(days: [2,3,4,5], start: 540, end: 1020),
            Hours(days: [6], start: 480, end: 960)])
        func day(_ d: Int, _ hour: Int) -> Date {
            calendar.date(from: DateComponents(year: 2027,month: 1,day: d,hour: hour))!
        }
        precondition(rule.until(day(4,8),calendar: calendar) == nil)
        precondition(rule.until(day(4,9),calendar: calendar) == day(4,17))
        precondition(rule.until(day(8,8),calendar: calendar) == day(8,16))
        precondition(rule.until(day(8,16),calendar: calendar) == nil)
        precondition(rule.until(day(9,13),calendar: calendar) == nil)
        precondition(Visibility().until(day(9,13)) == .distantFuture)
        precondition(!Hours(days: []).valid && !Hours(start: 1200,end: 100).valid)
        precondition(title("⏰\nMeeting") == "⏰ Meeting")
        for address in ["http://example.org", "file:///tmp", "http://a:b@localhost", "http://127.0.0.1/x"] {
            precondition((try? ConnectionInfo(address: address).destination()) == nil)
        }
        // Setup must be savable before either calendar or reminder access.
        let key = String(repeating: "A", count: 43)
        let draft = ConnectionInfo(address: " http://homebridge.local:8789\n", key: key + "\n").normalized
        precondition(draft.setupError == nil && draft.keyBytes?.count == 32)
        precondition(!draft.hasSources && !draft.valid)
        let restoredDraft = try JSONDecoder().decode(ConnectionInfo.self, from: JSONEncoder().encode(draft))
        precondition(restoredDraft == draft)
        var selected = draft
        selected.lists = ["one"]
        precondition(selected.valid)
        selected.lists = []
        selected.calendars = ["one":Visibility()]
        precondition(selected.valid)
        selected.key = String(repeating: "!", count: 43)
        precondition(selected.setupError != nil && !selected.valid)
        selected = draft
        selected.address = "http://127.0.0.1:8789"
        precondition(selected.setupError == nil)
        selected.address = "https://example.com/invalid"
        precondition(selected.setupError != nil)
        var link = ConnectionInfo(address: "http://127.0.0.1:48790", calendars: ["one":rule,"two":Visibility()], lists:["a","b"])
        let restored = try JSONDecoder().decode(ConnectionInfo.self, from: JSONEncoder().encode(link))
        precondition(link == restored)
        if let line = readLine(), !line.isEmpty {
            link.key = line
            let snapshot = Snapshot(groceries:["🥬 Greens","Tea"],events:[
                Appointment(title:"⏰ Meeting", start:1800000000, end:1800000100, all_day:false, visible_until:1800000090)])
            try await Transport.upload(snapshot,to:link)
        }
        print("Sync core passed")
    }
}
