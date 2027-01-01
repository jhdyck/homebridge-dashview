import SwiftUI
import EventKit
import ServiceManagement
import IOKit.ps
import IOKit.pwr_mgt

@MainActor
private final class Sync: ObservableObject {
    @Published var tab = 0
    @Published var expanded: String?
    @Published var search = ""
    @Published var form = ConnectionInfo()
    @Published var calendars: [EKCalendar] = []
    @Published var lists: [EKCalendar] = []
    @Published var status = "Enter the server address and sync key from Homebridge."
    @Published var busy = false
    @Published var paired = false
    @Published var confirmDisconnect = false
    @Published var loginStatus = SMAppService.mainApp.status
    @Published var loginError: String?
    @Published var lastSuccess: Date?
    @Published var syncFailed = false
    var hasChanges: Bool { saved != nil && form != saved }
    var saveLabel: String { form.hasSources || paired ? "Save & Sync" : "Save Connection" }
    var savedDetails: Bool { saved != nil }

    var loginEnabled: Bool { loginStatus == .enabled || loginStatus == .requiresApproval }
    private func changeLogin(_ enabled: Bool) throws {
        let service = SMAppService.mainApp
        defer { loginStatus = service.status }
        if enabled {
            guard service.status != .enabled && service.status != .requiresApproval else { return }
            try service.register()
        } else if service.status == .enabled || service.status == .requiresApproval {
            try service.unregister()
        }
    }

    func setLogin(_ enabled: Bool) {
        loginError = nil
        do {
            try changeLogin(enabled)
            if loginEnabled != enabled {
                loginError = "macOS did not apply the change. Check Login Items."
            }
        } catch {
            loginError = "Check that DashView Sync is in Applications. " + error.localizedDescription
        }
    }

    func refreshSettings() {
        loginStatus = SMAppService.mainApp.status
        refresh()
    }

    private let store = EKEventStore()
    private var saved: ConnectionInfo?
    private var timer: Timer?

    private var powerSource: CFRunLoopSource?
    private var assertion: IOPMAssertionID = 0
    private var observing: [NSObjectProtocol] = []
    private var pendingRefresh: Task<Void, Never>?
    private var cached: Snapshot?
    private var cachedAt = Date.distantPast
    private var cachedWindows: [String: Date] = [:]
    private var revision = 0
    @Published var powerStatus = ""
    @Published var preventIdle = UserDefaults.standard.bool(forKey: "syncOnPower") {
        didSet {
            UserDefaults.standard.set(preventIdle, forKey: "syncOnPower")
            updatePower()
        }
    }

    func updatePower() {
        let onAC = IOPSGetTimeRemainingEstimate() == kIOPSTimeRemainingUnlimited
        let needed = preventIdle && paired && onAC && powerSource != nil
        if needed && assertion == 0 {
            var token: IOPMAssertionID = 0
            if IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                    IOPMAssertionLevel(kIOPMAssertionLevelOn), "DashView Sync on external power" as CFString,
                    &token) == kIOReturnSuccess { assertion = token }
        } else if !needed && assertion != 0 {
            IOPMAssertionRelease(assertion)
            assertion = 0
        }
        let message = !preventIdle ? "" : !paired ? "Starts after you connect." :
            !onAC ? "Paused on battery." : assertion != 0 ? "Active on external power." : "Power management unavailable."
        if message != powerStatus { powerStatus = message }
    }

    private func changed() {
        revision += 1
        cached = nil
        guard paired else { return }
        pendingRefresh?.cancel()
        pendingRefresh = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            guard let self, let link = self.saved else { return }
            await self.send(link)
        }
    }

    private func startMonitoring() {
        updatePower()
        timer?.invalidate()
        timer = nil
        cached = nil
        pendingRefresh?.cancel()
        guard paired else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.tick() }
        }
        timer?.tolerance = 4
    }

    private func windows(_ link: ConnectionInfo) -> [String: Date] {
        let now = Date()
        return link.calendars.compactMapValues { $0.until(now) }
    }

    private func tick() async {
        guard let link = saved, !busy else { return }
        updatePower()
        let needsRead = cached == nil || Date().timeIntervalSince(cachedAt) >= 900 ||
            windows(link) != cachedWindows ||
            (!link.calendars.isEmpty && EKEventStore.authorizationStatus(for: .event) != .fullAccess) ||
            (!link.lists.isEmpty && EKEventStore.authorizationStatus(for: .reminder) != .fullAccess)
        if needsRead || syncFailed || Date().timeIntervalSince(lastSuccess ?? .distantPast) >= 110 {
            await send(link, reuse: !needsRead)
        }
    }

    init() {
        powerSource = IOPSNotificationCreateRunLoopSource({ pointer in
            guard let pointer else { return }
            let owner = Unmanaged<Sync>.fromOpaque(pointer).takeUnretainedValue()
            Task { @MainActor in owner.updatePower() }
        }, Unmanaged.passUnretained(self).toOpaque())?.takeRetainedValue()
        if let source = powerSource { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
        for name in [Notification.Name.EKEventStoreChanged, .NSSystemTimeZoneDidChange, .NSCalendarDayChanged] {
            observing.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.changed() }
            })
        }
        observing.append(NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification,
            object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.updatePower(); self?.changed() }
        })
        refresh()
        do {
            if let link = try Vault.load() {
                saved = link
                form = link
                paired = link.valid
                if paired { Task { await syncNow() } }
                else { status = link.setupError ?? Self.chooseSources }
            }
        } catch { fail(error) }
        startMonitoring()
    }

    private static let chooseSources = "Connection saved in Keychain. Choose calendars or reminder lists to start syncing."
    func syncNow() async { if paired, let link = saved { await send(link) } }

    private func fail(_ error: Error) {
        syncFailed = true
        status = error.localizedDescription
    }

    func openPrivacy(_ kind: EKEntityType) {
        let pane = kind == .event ? "Calendars" : "Reminders"
        let path = "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane
        if let url = URL(string: path), NSWorkspace.shared.open(url) { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/System Settings.app"))
    }

    func allow(_ kind: EKEntityType) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        defer { refresh() }
        do {
            let granted: Bool
            if kind == .event { granted = try await store.requestFullAccessToEvents() }
            else { granted = try await store.requestFullAccessToReminders() }
            guard granted else { return }
            status = "Select the sources you want to show."
            syncFailed = false
        } catch { fail(error) }
    }

    func refresh() {
        func sources(_ kind: EKEntityType) -> [EKCalendar] {
            guard EKEventStore.authorizationStatus(for: kind) == .fullAccess else { return [] }
            return store.calendars(for: kind).sorted {
                ($0.source.title, $0.title, $0.calendarIdentifier) < ($1.source.title, $1.title, $1.calendarIdentifier)
            }
        }
        calendars = sources(.event)
        lists = sources(.reminder)
    }

    private func snapshot(_ link: ConnectionInfo) async throws -> Snapshot {
        refresh()
        let selected = calendars.filter { link.calendars[$0.calendarIdentifier] != nil }
        let shopping = lists.filter { link.lists.contains($0.calendarIdentifier) }
        let missing = selected.count != link.calendars.count || shopping.count != link.lists.count
        let now = Date()
        let until = link.calendars.compactMapValues { $0.until(now) }
        let visible = selected.filter { until[$0.calendarIdentifier] != nil }
        var events = [Appointment]()
        // EventKit treats an empty selection like all calendars. Never query it.
        if !visible.isEmpty, let end = Calendar.current.date(byAdding: .day, value: 7, to: now) {
            let query = store.predicateForEvents(withStart: now, end: end, calendars: visible)
            let upcoming = store.events(matching: query).filter {
                $0.status != .canceled && $0.endDate > now &&
                !($0.attendees ?? []).contains(where: { $0.isCurrentUser && $0.participantStatus == .declined })
            }.sorted { $0.startDate < $1.startDate }
            for event in upcoming.prefix(200) {
                guard let id = event.calendar?.calendarIdentifier, let cutoff = until[id] else { continue }
                events.append(Appointment(title: title(event.title), start: max(0,Int(event.startDate.timeIntervalSince1970)),
                    end: Int(event.endDate.timeIntervalSince1970), all_day: event.isAllDay,
                    visible_until: cutoff == .distantFuture ? nil : Int(cutoff.timeIntervalSince1970)))
            }
        }
        var items = [String]()
        if !shopping.isEmpty {
            let pending = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: shopping)
            let rows: [String]? = await withCheckedContinuation { continuation in
                store.fetchReminders(matching: pending) { rows in
                    continuation.resume(returning: rows?.filter { !$0.isCompleted }.prefix(200).map { title($0.title) })
                }
            }
            guard let rows else { throw Problem("Could not read Reminders. Check access and try again.") }
            items = rows
        }
        if missing { status = "Some sources are unavailable. Check the selections and permissions." }
        return Snapshot(groceries: items, events: events)
    }

    func connect() async {
        guard !busy else { return }
        form = form.normalized
        if let message = form.setupError {
            if form.keyBytes == nil || (try? form.destination()) == nil { tab = 0 }
            fail(Problem(message))
            return
        }
        if !form.hasSources && paired {
            fail(Problem("Select at least one source or disconnect to clear the dashboard."))
            return
        }
        // A saved setup can exist without access to either EventKit store.
        // Never send an empty snapshot or keep the Mac awake during setup.
        if !paired {
            do {
                var details = form
                details.calendars = [:]
                details.lists = []
                try Vault.save(details)
                saved = details
                syncFailed = false
                status = Self.chooseSources
                if !form.hasSources { return }
            } catch { fail(error); return }
        }
        await send(form, connect: true)
    }

    private func send(_ link: ConnectionInfo, connect: Bool = false, reuse: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            guard link.valid else { throw Problem("Check your sync key and calendar hours.") }
            if paired, let old = saved, try old.destination() != link.destination(), old.key == link.key {
                throw Problem("For a new server, copy its own key from Homebridge.")
            }
            let version = revision
            let active = windows(link)
            let data: Snapshot
            if reuse, let cached { data = cached }
            else { data = try await snapshot(link) }
            try await Transport.upload(data, to: link)
            if connect {
                try Vault.save(link)
                saved = link
                paired = true
                startMonitoring()
            }
            if !reuse && revision == version {
                cachedAt = Date()
                cachedWindows = active
                cached = data
            }
            lastSuccess = Date()
            let missing = !Set(link.calendars.keys).isSubset(of: Set(calendars.map(\.calendarIdentifier))) ||
                !link.lists.isSubset(of: Set(lists.map(\.calendarIdentifier)))
            syncFailed = missing
            status = missing ? "Synced available sources. Review missing selections." :
                "Synced " + Date().formatted(date: .omitted, time: .standard) +
                "  ·  \(data.events.count) events  ·  \(data.groceries.count) reminders"
        } catch { fail(error) }
    }

    func uninstall() async throws -> Bool {
        guard !busy else { throw Problem("Wait for the current sync to finish and try again.") }
        let bundle = Bundle.main.bundleURL
        guard Bundle.main.bundleIdentifier == AppFiles.identifier, bundle.pathExtension == "app",
              !bundle.path.contains("/AppTranslocation/") else {
            throw Problem("Move DashView Sync to Applications and reopen it before uninstalling.")
        }
        busy = true
        defer { busy = false }
        try changeLogin(false)
        guard !loginEnabled else { throw Problem("Remove DashView Sync from Login Items and try again.") }
        let link = saved
        try Vault.clear()
        stopSyncing()
        var cleared = true
        if let link, link.hasSources {
            status = "Clearing the dashboard…"
            do { try await Transport.upload(Snapshot(groceries: [], events: []), to: link) }
            catch { cleared = false }
        }
        UserDefaults.standard.removePersistentDomain(forName: AppFiles.identifier)
        UserDefaults.standard.synchronize()
        try AppFiles.removeData(in: URL.libraryDirectory.resolvingSymlinksInPath())
        try FileManager.default.trashItem(at: bundle, resultingItemURL: nil)
        return cleared
    }

    private func stopSyncing() {
        saved = nil
        paired = false
        preventIdle = false
        startMonitoring()
        lastSuccess = nil
        form = ConnectionInfo()
        syncFailed = false
        status = "Disconnected."
    }

    func disconnect() async {
        guard !busy, let old = saved else { return }
        busy = true
        defer { busy = false }
        do {
            try Vault.clear()
            stopSyncing()
            guard old.hasSources else {
                status = "Saved connection removed from Keychain."
                return
            }
            status = "Clearing the dashboard…"
            do {
                try await Transport.upload(Snapshot(groceries: [], events: []), to: old)
                syncFailed = false
                status = "Disconnected. Dashboard data cleared."
            } catch {
                throw Problem("Disconnected locally. Reset the key in Homebridge to clear the last update.")
            }
        } catch { fail(error) }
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
    private var updateTimer: Timer?
    private var updateTask: Task<Void, Never>?
    private var availableUpdate: MacUpdate?
    private let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as! String
    private var automaticChecks: Bool {
        UserDefaults.standard.object(forKey: "automaticUpdateChecks") as? Bool ?? true
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let glyph = Bundle.main.url(forResource: "DashViewTemplate", withExtension: "svg")
            .flatMap { NSImage(contentsOf: $0) } ?? NSImage(systemSymbolName: "rectangle.split.2x1.fill", accessibilityDescription: nil)
        glyph?.isTemplate = true
        statusItem.button?.image = glyph
        statusItem.button?.toolTip = "DashView Sync"
        statusItem.button?.setAccessibilityLabel("DashView Sync")
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        item = statusItem
        if !sync.paired { showSettings() }
        scheduleChecks()
    }

    private func scheduleChecks() {
        updateTimer?.invalidate()
        guard automaticChecks else { return }
        checkForUpdates(manual: false)
        updateTimer = Timer.scheduledTimer(withTimeInterval: 86_400, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.checkForUpdates(manual: false) }
        }
        updateTimer?.tolerance = 900
    }

    @objc private func toggleChecks() {
        UserDefaults.standard.set(!automaticChecks, forKey: "automaticUpdateChecks")
        scheduleChecks()
    }

    @objc private func checkNow() { checkForUpdates(manual: true) }

    private func checkForUpdates(manual: Bool) {
        guard updateTask == nil else { return }
        updateTask = Task {
            defer { updateTask = nil }
            let alert = NSAlert()
            do {
                let update = try await MacUpdate.check(current: version)
                guard !Task.isCancelled, manual || automaticChecks else { return }
                availableUpdate = update
                if let update {
                    let defaults = UserDefaults.standard
                    guard manual || defaults.string(forKey: "lastUpdatePrompt") != update.version else { return }
                    defaults.set(update.version, forKey: "lastUpdatePrompt")
                    offerDownload(update)
                    return
                }
                guard manual else { return }
                alert.messageText = "DashView Sync is up to date"
                alert.informativeText = "You’re running version \(version)."
            } catch {
                guard manual, !Task.isCancelled else { return }
                alert.messageText = "Couldn’t check for updates"
                alert.informativeText = error.localizedDescription
            }
            NSApp.activate()
            alert.runModal()
        }
    }

    private func offerDownload(_ update: MacUpdate) {
        let alert = NSAlert()
        alert.messageText = "DashView Sync \(update.version) is available"
        alert.informativeText = "You’re running version \(version). Download the update from GitHub, quit DashView Sync, then replace the app in Applications and reopen it."
        alert.addButton(withTitle: "Download from GitHub")
        alert.addButton(withTitle: "Later").keyEquivalent = "\u{1b}"
        NSApp.activate()
        if alert.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.open(update.download)
        }
    }

    @objc private func showUpdate() {
        if let availableUpdate { offerDownload(availableUpdate) }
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
        if let availableUpdate {
            add("Download DashView Sync \(availableUpdate.version)…", "arrow.down.circle", #selector(showUpdate))
        }
        add(updateTask == nil ? "Check for Updates…" : "Checking for Updates…", "arrow.clockwise",
            #selector(checkNow), enabled: updateTask == nil)
        let help = menu.addItem(withTitle: "Help", action: nil, keyEquivalent: "")
        help.image = NSImage(systemSymbolName: "questionmark.circle", accessibilityDescription: nil)
        let submenu = NSMenu(title: "Help")
        submenu.autoenablesItems = false
        let automatic = submenu.addItem(withTitle: "Automatically Check for Updates", action: #selector(toggleChecks), keyEquivalent: "")
        automatic.target = self
        automatic.state = automaticChecks ? .on : .off
        submenu.addItem(.separator())
        let remove = submenu.addItem(withTitle: "Uninstall DashView Sync…", action: #selector(uninstall), keyEquivalent: "")
        remove.target = self
        remove.isEnabled = !sync.busy
        help.submenu = submenu
        add("Quit DashView Sync", "power", #selector(quit), key: "q")
    }

    @objc private func uninstall() {
        NSApp.activate()
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Uninstall DashView Sync?"
        alert.informativeText = "This turns off Open at Login, deletes this Mac’s DashView Sync settings, cached data and Keychain connection, and moves this copy of the app to the Trash. It also asks Homebridge to clear the displayed events and reminders. Your calendars, reminders and Homebridge plugin stay intact."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Uninstall").hasDestructiveAction = true
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        updateTask?.cancel()
        updateTimer?.invalidate()
        Task {
            do {
                preferences?.orderOut(nil)
                if try await !sync.uninstall() {
                    let notice = NSAlert()
                    notice.messageText = "App removed. Dashboard could not be cleared."
                    notice.informativeText = "To clear the last update, use Calendar & Reminders → Connection settings → Reset key & clear data in Plugin Config."
                    notice.runModal()
                }
                NSApp.terminate(nil)
            } catch {
                let notice = NSAlert(error: error)
                notice.messageText = "Uninstall could not finish"
                notice.informativeText = error.localizedDescription + " Some settings may already have been removed. Resolve the issue and try again."
                notice.runModal()
                scheduleChecks()
                showSettings()
            }
        }
    }

    @objc private func syncNow() { Task { await sync.syncNow() } }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func showSettings() {
        sync.refreshSettings()
        if preferences == nil {
            let controller = NSHostingController(rootView: Connection(sync: sync))
            let window = NSWindow(contentViewController: controller)
            window.styleMask = [.titled, .closable, .resizable, .fullSizeContentView]
            window.setContentSize(NSSize(width: 574, height: 620))
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.title = "DashView Sync"
            window.isRestorable = false
            window.isReleasedWhenClosed = false
            window.center()
            preferences = window
        }
        NSApp.activate()
        preferences?.makeKeyAndOrderFront(nil)
    }
}

private struct Schedule: View {
    @Binding var visibility: Visibility

    private func clock(_ minute: Int) -> String {
        if minute == 1440 { return "Midnight" }
        return (Calendar.current.date(from: DateComponents(hour: minute/60, minute: minute%60)) ?? Date())
            .formatted(date: .omitted, time: .shortened)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Picker("Visibility", selection: $visibility.scheduled) {
                Text("Always").tag(false)
                Text("Scheduled").tag(true)
            }.pickerStyle(.segmented).frame(maxWidth: 320)
            if visibility.scheduled {
                ForEach($visibility.periods) { $period in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 5) {
                            ForEach([2,3,4,5,6,7,1], id: \.self) { day in
                                let on = period.days.contains(day)
                                Button {
                                    if on { period.days.remove(day) } else { period.days.insert(day) }
                                } label: {
                                    Text(Calendar.current.shortWeekdaySymbols[day-1]).font(.callout.weight(.medium))
                                        .frame(maxWidth: .infinity, minHeight: 26)
                                        .background(on ? Color.accentColor.opacity(0.19) : Color.secondary.opacity(0.08),
                                                    in: RoundedRectangle(cornerRadius: 7))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(Calendar.current.weekdaySymbols[day-1])
                                .accessibilityValue(on ? "Selected" : "Off")
                            }
                        }
                        HStack {
                            Picker("From", selection: $period.start) {
                                ForEach(0..<96, id: \.self) { Text(clock($0*15)).tag($0*15) }
                            }
                            Picker("To", selection: $period.end) {
                                ForEach(1..<97, id: \.self) { Text(clock($0*15)).tag($0*15) }
                            }
                            if visibility.periods.count > 1 {
                                Button {
                                    let id = period.id
                                    visibility.periods.removeAll { $0.id == id }
                                } label: { Image(systemName: "minus.circle") }.buttonStyle(.borderless)
                                    .accessibilityLabel("Remove hours")
                            }
                        }
                        if !period.valid {
                            Text("Select days and an end time later than the start. Split overnight hours at midnight.")
                                .font(.callout).foregroundStyle(.red)
                        }
                    }
                }
                Button("Add hours", systemImage: "plus") { visibility.periods.append(Hours()) }
            }
        }.padding(.vertical, 6)
    }
}

private struct Connection: View {
    @ObservedObject var sync: Sync

    @ViewBuilder private var server: some View {
        Form {
            Section {
                TextField("Server address", text: $sync.form.address, prompt: Text(verbatim: "http://homebridge.local:8789"))
                    .autocorrectionDisabled()
                SecureField("Sync key", text: $sync.form.key, prompt: Text("Paste the key from Homebridge"))
                if !sync.form.address.isEmpty && (try? sync.form.normalized.destination()) == nil {
                    Text("Use a local IP address or .local hostname with its port, or an HTTPS address.")
                        .foregroundStyle(.secondary)
                }
                if !sync.form.key.isEmpty && sync.form.normalized.keyBytes == nil {
                    Text("Paste all 43 characters of your sync key.").foregroundStyle(.secondary)
                }
            } header: {
                Label("Homebridge", systemImage: "house").font(.headline)
            } footer: {
                Text("Copy both values from Calendar & Reminders in DashView Plugin Config. The payload is encrypted and the connection is stored in Keychain.")
            }
            Section {
                Toggle("Open at Login", isOn: Binding(get: { sync.loginEnabled }, set: sync.setLogin))
                    .toggleStyle(.switch)
                if sync.loginStatus == .requiresApproval {
                    Button("Approve in Login Items…") { SMAppService.openSystemSettingsLoginItems() }
                }
                if let error = sync.loginError {
                    Text(error).foregroundStyle(.secondary)
                    Button("Open Login Items…") { SMAppService.openSystemSettingsLoginItems() }
                }
                Toggle("Keep Mac awake on external power", isOn: $sync.preventIdle).toggleStyle(.switch)
                if sync.preventIdle {
                    Text(sync.powerStatus + " The display can sleep. Closing the lid or choosing Sleep can still pause sync. Uses more energy.")
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            } footer: {
                Text("Closing this window keeps DashView Sync running in the menu bar.")
            }
            Section {
                Text("Only selected sources are shared. Up to 200 upcoming event titles and times and 200 open reminder titles are visible to anyone who can see the camera.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }.formStyle(.grouped)
    }

    private func sources(_ kind: EKEntityType) -> some View {
        let events = kind == .event
        let choices = events ? sync.calendars : sync.lists
        let selected = events ? Set(sync.form.calendars.keys) : sync.form.lists
        let missing = selected.subtracting(choices.map(\.calendarIdentifier))
        let permission = EKEventStore.authorizationStatus(for: kind)
        let allowed = permission == .fullAccess
        let category = events ? "Calendars" : "Reminders"
        return VStack(spacing: 0) {
            HStack {
                Text(events ? "Agenda" : "Reminders").font(.headline)
                Text("\(selected.count) selected").font(.callout).foregroundStyle(.secondary)
                Spacer()
                Button("Refresh", systemImage: "arrow.clockwise") { sync.refresh() }
            }.padding(.horizontal, 20).padding(.vertical, 10)
            if allowed && choices.count > 6 {
                TextField("Search by name or account", text: $sync.search).textFieldStyle(.roundedBorder)
                    .padding(.horizontal, 20).padding(.bottom, 8)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(events ? "Visible calendars share one agenda. Hours follow this Mac’s local time. Add another window for days with different hours." :
                        "Incomplete items from all selected lists appear together in one widget.")
                        .foregroundStyle(.secondary).font(.callout).fixedSize(horizontal: false, vertical: true)
                    if !allowed {
                        VStack(spacing: 12) {
                            Image(systemName: events ? "calendar" : "checklist").font(.largeTitle).foregroundStyle(.secondary)
                            Text(events ? "Choose calendars to share" : "Choose reminder lists to share").font(.headline)
                            if permission == .restricted {
                                Text("Access is restricted on this Mac. Check Screen Time or contact your administrator.")
                            } else if permission == .denied {
                                Text("In System Settings → Privacy & Security → " + category + ", enable Full Access for DashView Sync. Come back here to choose what to share.")
                                    .foregroundStyle(.secondary).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                                Button("Open " + category + " Settings…") { sync.openPrivacy(kind) }
                                    .buttonStyle(.borderedProminent)
                            } else {
                                Text("macOS requires full access to read these items. DashView Sync never edits them.")
                                    .foregroundStyle(.secondary).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                                Button(events ? "Allow Calendar Access…" : "Allow Reminders Access…") {
                                    Task { await sync.allow(kind) }
                                }.buttonStyle(.borderedProminent)
                                Button("Open Privacy Settings…") { sync.openPrivacy(kind) }
                            }
                        }.frame(maxWidth: .infinity).padding(24)
                    } else if choices.isEmpty { Text("No sources available on this Mac.") }
                    if !missing.isEmpty {
                        HStack {
                            Text("\(missing.count) unavailable. Check accounts and permissions.")
                            Spacer()
                            Button("Remove unavailable") {
                                for id in missing { select(id, events, false) }
                            }
                        }
                    }
                    ForEach(choices.filter { sync.search.isEmpty || ($0.title + " " + $0.source.title)
                        .localizedCaseInsensitiveContains(sync.search) }, id: \.calendarIdentifier) { item in
                        let id = item.calendarIdentifier
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 10) {
                                Toggle(isOn: Binding(get: { selected.contains(id) }, set: { select(id, events, $0) })) {
                                    HStack {
                                        Circle().fill(Color(cgColor: item.cgColor)).frame(width: 9, height: 9)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.title).fontWeight(.medium)
                                            Text(item.source.title).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }.toggleStyle(.checkbox)
                                Spacer()
                                if events && selected.contains(id) {
                                    Button {
                                        sync.expanded = sync.expanded == id ? nil : id
                                    } label: {
                                        HStack {
                                            Text(sync.form.calendars[id]?.scheduled == true ? "Scheduled" : "Always")
                                            Image(systemName: sync.expanded == id ? "chevron.up" : "chevron.down")
                                        }
                                    }.help("Set visibility for this calendar")
                                }
                            }
                            if events && selected.contains(id) && sync.expanded == id {
                                Divider()
                                Schedule(visibility: Binding(get: { sync.form.calendars[id] ?? Visibility() },
                                    set: { sync.form.calendars[id] = $0 }))
                            }
                        }.padding(12).background(.background, in: RoundedRectangle(cornerRadius: 12))
                    }
                }.padding(.horizontal, 20).padding(.bottom, 14)
            }
        }
    }

    private func select(_ id: String, _ calendar: Bool, _ enabled: Bool) {
        if calendar {
            sync.form.calendars[id] = enabled ? Visibility() : nil
            if !enabled && sync.expanded == id { sync.expanded = nil }
        } else if enabled { sync.form.lists.insert(id) }
        else { sync.form.lists.remove(id) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Image(nsImage: NSApplication.shared.applicationIconImage)
                    .resizable().frame(width: 58, height: 58).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("DashView Sync").font(.title2.bold())
                    Text("Syncs changes automatically and catches up on wake.").foregroundStyle(.secondary)
                }
                Spacer()
                if sync.busy { ProgressView().controlSize(.small) }
            }.padding(.horizontal, 17).padding(.top, 12)
            Picker("Settings", selection: $sync.tab) {
                Text("Connection").tag(0)
                Text("Calendars (\(sync.form.calendars.count))").tag(1)
                Text("Reminders (\(sync.form.lists.count))").tag(2)
            }.labelsHidden().pickerStyle(.segmented).padding(.horizontal, 20).padding(.vertical, 12)
                .onChange(of: sync.tab) { sync.search = "" }
            Group {
                if sync.tab == 0 { server }
                else if sync.tab == 1 { sources(.event) }
                else { sources(.reminder) }
            }.frame(maxWidth: .infinity, maxHeight: .infinity).disabled(sync.busy)
            Divider()
            HStack(spacing: 12) {
                if sync.savedDetails {
                    Button(sync.paired ? "Disconnect…" : "Forget…", role: .destructive) { sync.confirmDisconnect = true }.disabled(sync.busy)
                }
                Text(sync.hasChanges && !sync.syncFailed ? "Save to apply your changes." : sync.status)
                    .font(.callout).foregroundStyle(sync.syncFailed ? Color.red : Color.secondary)
                    .textSelection(.enabled).lineLimit(4).help(sync.status)
                Spacer()
                Button(sync.saveLabel) { Task { await sync.connect() } }
                    .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(sync.busy)
            }.padding(16)
        }
        .frame(minWidth: 510, minHeight: 510)
        .background(Color(nsColor: .windowBackgroundColor).ignoresSafeArea())
        .tint(Color(red: 0.76, green: 0.16, blue: 0.21))
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            sync.refreshSettings()
        }
        .alert(sync.paired ? "Disconnect this Mac?" : "Forget this connection?", isPresented: $sync.confirmDisconnect) {
            Button("Cancel", role: .cancel) {}
            Button(sync.paired ? "Disconnect" : "Forget", role: .destructive) { Task { await sync.disconnect() } }
        } message: {
            Text(sync.paired ? "This removes the saved connection and asks Homebridge to clear the displayed events and reminders. Your originals are unchanged." : "Remove the saved server address and key from Keychain?")
        }
    }
}
