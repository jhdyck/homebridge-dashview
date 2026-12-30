import SwiftUI
import EventKit
import ServiceManagement

private struct Link: Codable, Equatable {
    var address = ""
    var key = ""
    var personal = ""
    var work = ""
    var groceries = ""
}

private struct Appointment: Encodable {
    let title: String
    let start, end: Int
    let source: String
    let all_day: Bool
}

private struct Snapshot: Encodable {
    let groceries: [String]
    let events: [Appointment]
}

private struct Problem: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private func title(_ raw: String?) -> String {
    let cleaned = (raw ?? "").components(separatedBy: .controlCharacters)
        .joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? "Untitled" : String(String.UnicodeScalarView(cleaned.unicodeScalars.prefix(160)))
}

@MainActor
private final class Sync: ObservableObject {
    @Published var form = Link()
    @Published var calendars: [EKCalendar] = []
    @Published var lists: [EKCalendar] = []
    @Published var status = "Allow access to choose what appears on HomeView."
    @Published var busy = false
    @Published var paired = false
    @Published var confirmDisconnect = false
    @Published var loginStatus = SMAppService.mainApp.status
    @Published var loginError: String?
    @Published var lastSuccess: Date?
    @Published var syncFailed = false
    var loginEnabled: Bool { loginStatus == .enabled || loginStatus == .requiresApproval }
    var canConnect: Bool {
        !form.address.isEmpty && form.key.count >= 30 && !form.personal.isEmpty &&
        form.personal != form.work && !form.groceries.isEmpty
    }

    func setLogin(_ enabled: Bool) {
        loginError = nil
        do {
            if enabled { try SMAppService.mainApp.register() }
            else { try SMAppService.mainApp.unregister() }
        } catch {
            loginError = "Check that Homebridge DashView Sync is in Applications. " + error.localizedDescription
        }
        loginStatus = SMAppService.mainApp.status
    }

    func syncNow() async {
        if let saved { await send(saved) }
    }

    private let store = EKEventStore()
    private let file = URL.applicationSupportDirectory.appending(path: "Homebridge DashView Sync/connection.json")
    private var saved: Link?
    private var timer: Timer?
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)

    init() {
        if let data = try? Data(contentsOf: file), let link = try? JSONDecoder().decode(Link.self, from: data) {
            saved = link
            form = link
            paired = true
            Task { await send(link) }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                if let self, let link = self.saved { await self.send(link) }
            }
        }
    }

    func allow() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            guard try await store.requestFullAccessToEvents(),
                  try await store.requestFullAccessToReminders() else {
                throw Problem("Allow full access to Calendars and Reminders in System Settings → Privacy & Security.")
            }
            try refresh()
            status = "Choose a calendar and reminders list. A work calendar is optional."
        } catch { status = error.localizedDescription }
    }

    private func refresh() throws {
        guard EKEventStore.authorizationStatus(for: .event) == .fullAccess,
              EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else {
            throw Problem("Allow access to Calendars and Reminders to continue.")
        }
        calendars = store.calendars(for: .event)
        lists = store.calendars(for: .reminder)
    }

    private func snapshot(_ link: Link) async throws -> Snapshot {
        try refresh()
        guard let home = calendars.first(where: { $0.calendarIdentifier == link.personal }),
              link.work.isEmpty || calendars.contains(where: { $0.calendarIdentifier == link.work }),
              link.work != link.personal,
              let list = lists.first(where: { $0.calendarIdentifier == link.groceries }) else {
            throw Problem("Choose a calendar and reminders list. Check that each account is available on this Mac.")
        }
        let start = Date()
        let end = Calendar.current.date(byAdding: .day, value: 7, to: start)!
        let query = store.predicateForEvents(withStart: start, end: end, calendars: [home] + calendars.filter { $0.calendarIdentifier == link.work })
        let events = store.events(matching: query).filter {
            $0.status != .canceled && $0.endDate > start &&
            !($0.attendees ?? []).contains(where: { $0.isCurrentUser && $0.participantStatus == .declined })
        }.sorted { $0.startDate < $1.startDate }.prefix(200).map { event in
            Appointment(title: title(event.title), start: Int(event.startDate.timeIntervalSince1970),
                        end: Int(event.endDate.timeIntervalSince1970),
                        source: event.calendar.calendarIdentifier == link.work ? "work" : "personal",
                        all_day: event.isAllDay)
        }
        let pending = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: [list])
        let items: [String]? = await withCheckedContinuation { continuation in
            store.fetchReminders(matching: pending) { rows in
                continuation.resume(returning: rows?.filter { !$0.isCompleted }.prefix(200).map { title($0.title) })
            }
        }
        guard let items else { throw Problem("Could not read Reminders. Check access and try again.") }
        return Snapshot(groceries: items, events: events)
    }

    func connect() async {
        form.address = form.address.trimmingCharacters(in: .whitespacesAndNewlines)
        form.key = form.key.trimmingCharacters(in: .whitespacesAndNewlines)
        await send(form, connect: true)
    }

    private func send(_ link: Link, connect: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            guard let url = URL(string: link.address), ["http","https"].contains(url.scheme),
                  url.host != nil, url.user == nil, url.password == nil, url.query == nil,
                  url.fragment == nil, ["","/"].contains(url.path), link.key.count >= 30 else {
                throw Problem("Enter the DashView address, including http:// and port, and paste the sync key.")
            }
            if connect, let old = saved, old.address != link.address, old.key == link.key {
                throw Problem("For a new address, reset the key on the destination DashView and paste the new key.")
            }
            var request = URLRequest(url: url.appending(path: "sync/apple"), timeoutInterval: 15)
            request.httpMethod = "POST"
            request.setValue("1", forHTTPHeaderField: "X-DashView")
            request.setValue("Bearer " + link.key, forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(await snapshot(link))
            let (_, response) = try await session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 204 else {
                throw Problem("Sync rejected. Check the address, software version and sync key in DashView Settings.")
            }
            if connect {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(),
                    withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                try JSONEncoder().encode(link).write(to: file, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                saved = link
                paired = true
            }
            lastSuccess = Date()
            syncFailed = false
            status = "Last synced " + Date().formatted(date: .omitted, time: .standard)
        } catch {
            syncFailed = true
            status = error.localizedDescription
        }
    }

    func disconnect() {
        do {
            try FileManager.default.removeItem(at: file)
            saved = nil
            paired = false
            lastSuccess = nil
            syncFailed = false
            form.key = ""
            status = "Sync stopped. Reset the key in DashView to clear the last snapshot."
        } catch { status = error.localizedDescription }
    }
}

@main
struct DashViewSync: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    var body: some Scene {
        Settings { EmptyView() }
    }
}

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let sync = Sync()
    private var item: NSStatusItem?
    private var preferences: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let glyph = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            NSColor.black.setFill()
            for (index, height) in [8,14,16,8].enumerated() {
                let rect = NSRect(x: CGFloat(index)*4.5+1, y: (18-CGFloat(height))/2 + [0,1,-1,0][index],
                                  width: 2.6, height: CGFloat(height))
                NSBezierPath(roundedRect: rect, xRadius: 1.3, yRadius: 1.3).fill()
            }
            return true
        }
        glyph.isTemplate = true
        statusItem.button?.image = glyph
        statusItem.button?.toolTip = "Homebridge DashView Sync"
        statusItem.button?.setAccessibilityLabel("Homebridge DashView Sync")
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        item = statusItem
        if !sync.paired { showSettings() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showSettings()
        return true
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ label: String, _ symbol: String, _ action: Selector?, key: String = "", enabled: Bool = true) {
            let row = menu.addItem(withTitle: label, action: action, keyEquivalent: key)
            row.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            row.target = self
            row.isEnabled = enabled
        }
        let summary = sync.busy ? "Syncing…" : sync.syncFailed ? "Sync needs attention" :
            sync.lastSuccess.map { "Last synced " + $0.formatted(date: .omitted, time: .standard) } ?? "Not connected"
        add(summary, sync.syncFailed ? "exclamationmark.circle" : "clock", nil, enabled: false)
        menu.addItem(.separator())
        add("Sync Now", "arrow.triangle.2.circlepath", #selector(syncNow), key: "r", enabled: sync.paired && !sync.busy)
        add("Settings…", "gearshape", #selector(showSettings), key: ",")
        menu.addItem(.separator())
        add("Quit Homebridge DashView Sync", "power", #selector(quit), key: "q")
    }

    @objc private func syncNow() { Task { await sync.syncNow() } }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func showSettings() {
        sync.loginStatus = SMAppService.mainApp.status
        if preferences == nil {
            let controller = NSHostingController(rootView: Connection(sync: sync))
            let window = NSWindow(contentViewController: controller)
            window.styleMask = [.titled, .closable, .fullSizeContentView]
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.title = "Homebridge DashView Sync"
            window.isReleasedWhenClosed = false
            window.center()
            preferences = window
        }
        NSApp.activate()
        preferences?.makeKeyAndOrderFront(nil)
    }
}

private struct Connection: View {
    @ObservedObject var sync: Sync

    func picker(_ label: String, _ selection: Binding<String>, _ choices: [EKCalendar]) -> some View {
        Picker(label, selection: selection) {
            Text(label.hasPrefix("Work") ? "None" : "Choose…").tag("")
            if !selection.wrappedValue.isEmpty && !choices.contains(where: { $0.calendarIdentifier == selection.wrappedValue }) {
                Text("Unavailable").tag(selection.wrappedValue)
            }
            ForEach(choices, id: \.calendarIdentifier) { item in
                Text(item.title + " · " + item.source.title).tag(item.calendarIdentifier)
            }
        }.disabled(choices.isEmpty)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Image(nsImage: NSApplication.shared.applicationIconImage)
                    .resizable().frame(width: 64, height: 64).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Homebridge DashView Sync").font(.title2.bold())
                    Text("Updates every minute while your Mac is awake.")
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if sync.busy { ProgressView().controlSize(.small) }
            }.padding(.horizontal, 18).padding(.top, 10)
            Form {
                Section {
                    TextField("Server", text: $sync.form.address, prompt: Text("http://HOMEBRIDGE-IP:8789"))
                        .autocorrectionDisabled()
                    SecureField("Sync key", text: $sync.form.key, prompt: Text("Calendar & Reminders"))
                } footer: {
                    Text("Use the address and key from DashView on your trusted network. HTTP is unencrypted.")
                }
                Section {
                    if !sync.calendars.isEmpty || !sync.lists.isEmpty {
                        picker("Personal calendar", $sync.form.personal, sync.calendars)
                        picker("Work calendar (optional)", $sync.form.work, sync.calendars)
                        picker("Reminders list", $sync.form.groceries, sync.lists)
                    }
                    Button(sync.calendars.isEmpty ? "Allow Calendar and Reminders Access…" : "Refresh Sources") {
                        Task { await sync.allow() }
                    }.disabled(sync.busy)
                } footer: {
                    Text("Sends incomplete reminder titles and seven days of event titles and times. Your dashboard hides work events outside work hours.")
                }
                Section {
                    Toggle("Open at login", isOn: Binding(get: { sync.loginEnabled }, set: sync.setLogin))
                        .toggleStyle(.switch)
                    if sync.loginStatus == .requiresApproval {
                        Button("Approve in Login Items…") { SMAppService.openSystemSettingsLoginItems() }
                    }
                    if let error = sync.loginError { Text(error).foregroundStyle(.secondary) }
                } footer: {
                    Text("Closing this window keeps Homebridge DashView Sync in the menu bar.")
                }
            }.formStyle(.grouped).scrollContentBackground(.hidden)
            Divider()
            HStack {
                if sync.paired {
                    Button("Disconnect…", role: .destructive) { sync.confirmDisconnect = true }.disabled(sync.busy)
                }
                Text(sync.status).font(.callout).foregroundStyle(.secondary)
                    .textSelection(.enabled).lineLimit(4).help(sync.status)
                Spacer()
                Button("Save & Sync") { Task { await sync.connect() } }
                    .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(sync.busy || !sync.canConnect)
            }.padding(16)
        }
        .frame(width: 510, height: 606)
        .background(Color(nsColor: .windowBackgroundColor).ignoresSafeArea())
        .tint(Color(red: 0.68, green: 0.08, blue: 0.15))
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            sync.loginStatus = SMAppService.mainApp.status
        }
        .alert("Disconnect this Mac?", isPresented: $sync.confirmDisconnect) {
            Button("Cancel", role: .cancel) {}
            Button("Disconnect", role: .destructive) { sync.disconnect() }
        } message: {
            Text("Sync will stop. Reset the key in DashView to clear data on Homebridge.")
        }
    }
}
