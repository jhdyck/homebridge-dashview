import Foundation
import CryptoKit
import Security

struct Problem: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

struct Hours: Codable, Equatable, Identifiable {
    var id = UUID()
    var days: Set<Int> = [2,3,4,5,6] // Calendar weekday numbering
    var start = 9 * 60
    var end = 17 * 60
    var valid: Bool { !days.isEmpty && (0..<1440).contains(start) && (1...1440).contains(end) && start < end }

    func closingTime(at now: Date, calendar: Calendar) -> Date? {
        guard valid, days.contains(calendar.component(.weekday, from: now)) else { return nil }
        let minute = calendar.component(.hour, from: now)*60 + calendar.component(.minute, from: now)
        guard minute >= start && minute < end else { return nil }
        if end == 1440 { return calendar.dateInterval(of: .day, for: now)?.end }
        return calendar.nextDate(after: now, matching: DateComponents(hour: end/60, minute: end%60),
                                 matchingPolicy: .nextTime)
    }
}

struct Visibility: Codable, Equatable {
    var scheduled = false
    var periods = [Hours()]
    var valid: Bool { !scheduled || (!periods.isEmpty && periods.allSatisfy(\.valid)) }
    func until(_ now: Date, calendar: Calendar = .current) -> Date? {
        if !scheduled { return .distantFuture }
        return periods.compactMap { $0.closingTime(at: now, calendar: calendar) }.max()
    }
}

struct ConnectionInfo: Codable, Equatable {
    var address = ""
    var key = ""
    var calendars = [String: Visibility]()
    var lists = Set<String>()
    var hasSources: Bool { !calendars.isEmpty || !lists.isEmpty }
    var normalized: Self {
        var copy = self
        copy.address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return copy
    }
    var keyBytes: Data? {
        guard key.utf8.count == 43,
              key.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 45 || $0 == 95 }) else { return nil }
        let encoded = key.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let bytes = Data(base64Encoded: encoded + "="), bytes.count == 32,
              bytes.base64EncodedString() == encoded + "=" else { return nil }
        return bytes
    }
    var setupError: String? {
        if address.isEmpty { return "Enter your Homebridge server address in Connection." }
        if (try? destination()) == nil { return "Use the server address shown in Homebridge, including http:// and the port." }
        if keyBytes == nil { return "Paste the full 43-character sync key from Homebridge in Connection." }
        if !calendars.values.allSatisfy(\.valid) { return "Check the days and hours for each scheduled calendar." }
        return nil
    }
    var valid: Bool { hasSources && setupError == nil }
    func destination() throws -> URL {
        guard let c = URLComponents(string: address), let url = c.url,
              let host = c.host?.lowercased(), !host.isEmpty,
              c.user == nil, c.password == nil, c.query == nil, c.fragment == nil,
              ["","/"].contains(c.path), (1...65535).contains(c.port ?? 443),
              c.scheme == "https" || (c.scheme == "http" && Self.local(host)) else {
            throw Problem("Use the local server address in DashView settings or a secure HTTPS address.")
        }
        return url
    }
    private static func local(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") || host == "[::1]" { return true }
        let pieces = host.components(separatedBy: ".")
        let ip = pieces.compactMap { UInt8($0) }
        guard ip.count == 4, pieces == ip.map({ String($0) }) else { return false }
        return ip[0] == 10 || ip[0] == 127 || (ip[0] == 192 && ip[1] == 168) ||
            (ip[0] == 172 && (16...31).contains(ip[1]))
    }
}

struct Appointment: Encodable {
    let title: String
    let start, end: Int
    let source = "personal"
    let all_day: Bool
    let visible_until: Int?
}

struct Snapshot: Encodable {
    let groceries: [String]
    let events: [Appointment]
}

func title(_ raw: String?) -> String {
    let text = (raw ?? "").components(separatedBy: .newlines.union(.init(charactersIn: Unicode.Scalar(0)!...Unicode.Scalar(31)!)))
        .joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    let prefix = text.unicodeScalars.prefix(160)
    return prefix.isEmpty ? "Untitled" : String(String.UnicodeScalarView(prefix))
}

// The saved destination, secret and selections are one Keychain item. There
// is no automatic migration from old installations or plaintext fallback.
enum Vault {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "local.homebridge.dashview.sync.v2",
         kSecAttrAccount as String: "DashView Sync"]
    }
    static func load() throws -> ConnectionInfo? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let result = SecItemCopyMatching(q as CFDictionary, &value)
        if result == errSecItemNotFound { return nil }
        guard result == errSecSuccess, let data = value as? Data else {
            throw Problem("Could not read the connection. Unlock your login keychain and reopen DashView Sync.")
        }
        return try JSONDecoder().decode(ConnectionInfo.self, from: data)
    }
    static func save(_ link: ConnectionInfo) throws {
        let attrs = [kSecValueData as String: try JSONEncoder().encode(link)]
        var result = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if result == errSecItemNotFound {
            result = SecItemAdd(query.merging(attrs) { _, value in value } as CFDictionary, nil)
        }
        guard result == errSecSuccess else { throw Problem("Keychain could not save this connection.") }
    }
    static func clear() throws {
        let result = SecItemDelete(query as CFDictionary)
        if result != errSecSuccess && result != errSecItemNotFound {
            throw Problem("Keychain could not remove this connection. Unlock it and try again.")
        }
    }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum Transport {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.timeoutIntervalForResource = 20
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()
    private static func send(_ url: URL, body: Data) async throws -> Data {
        var request = URLRequest(url: url, timeoutInterval: 12)
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (bytes,response) = try await session.bytes(for: request)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401: throw Problem("Sync key rejected. Copy the current key from Homebridge and try again.")
        case 404,405: throw Problem("Check the server port and update Homebridge DashView to 1.1.0 or later.")
        case 503: throw Problem("DashView is starting. Try again in a moment.")
        default: throw Problem("The server could not accept the sync. Check the address and plugin version.")
        }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 32 else { throw Problem("Unexpected response from the sync server.") }
            data.append(byte)
        }
        guard data.count == 32 else { throw Problem("Check that the address belongs to Homebridge DashView.") }
        return data
    }
    static func upload(_ snapshot: Snapshot, to link: ConnectionInfo) async throws {
        let url = try link.destination().appending(path: "sync/v2")
        guard let bytes = link.keyBytes else {
            throw Problem("Copy the full sync key from Homebridge.")
        }
        let key = SymmetricKey(data: bytes)
        let payload = try JSONEncoder().encode(snapshot)
        guard payload.count <= 512*1024 else { throw Problem("This selection is too large to sync.") }
        let challenge = try await send(url.appending(path: "challenge"), body: Data())
        let box = try AES.GCM.seal(payload, using: key, authenticating: challenge)
        guard let sealed = box.combined else { throw Problem("Could not encrypt this update.") }
        let receipt = try await send(url, body: challenge + sealed)
        guard HMAC<SHA256>.isValidAuthenticationCode(receipt, authenticating:
            Data("DashView accepted v2".utf8) + challenge + box.tag, using: key) else {
            throw Problem("The server did not confirm this update.")
        }
    }
}
