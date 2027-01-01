import Foundation

struct MacUpdate: Equatable {
    let version: String
    let download: URL

    private static let repository = "jhdyck/homebridge-dashview"
    private static let endpoint = URL(string: "https://api.github.com/repos/\(repository)/releases?per_page=100")!

    private struct Release: Decodable {
        struct Asset: Decodable {
            let name: String
            let browser_download_url: String
            let state: String
        }
        let draft: Bool
        let prerelease: Bool
        let tag_name: String
        let assets: [Asset]
    }

    static func check(current: String) async throws -> MacUpdate? {
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("DashView-Sync", forHTTPHeaderField: "User-Agent")
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw Problem("GitHub is unavailable or limiting requests. Try again later.")
        }
        return try available(in: data, current: current)
    }

    // Plugin tags and Mac versions can differ. Only compare stable Mac ZIPs.
    static func available(in data: Data, current: String) throws -> MacUpdate? {
        let releases = try JSONDecoder().decode([Release].self, from: data)
        var latest: MacUpdate?
        for release in releases where !release.draft && !release.prerelease {
            let tag = release.tag_name
            guard tag.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]*$"#, options: .regularExpression) != nil else { continue }
            for asset in release.assets where asset.state == "uploaded" {
                let prefix = "DashView-Sync-", suffix = "-Mac.zip"
                guard asset.name.hasPrefix(prefix), asset.name.hasSuffix(suffix) else { continue }
                let version = String(asset.name.dropFirst(prefix.count).dropLast(suffix.count))
                let path = "https://github.com/\(repository)/releases/download/\(tag)/\(asset.name)"
                guard version.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+$"#, options: .regularExpression) != nil,
                      asset.browser_download_url == path, let url = URL(string: path) else { continue }
                if let latest, version.compare(latest.version, options: .numeric) != .orderedDescending { continue }
                latest = MacUpdate(version: version, download: url)
            }
        }
        guard let latest else { throw Problem("No published DashView Sync download was found on GitHub.") }
        return latest.version.compare(current, options: .numeric) == .orderedDescending ? latest : nil
    }
}
