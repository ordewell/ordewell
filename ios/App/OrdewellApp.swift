import OrdewellKit
import SwiftUI

@main
struct OrdewellApp: App {
    @StateObject private var computers: ComputerStore
    @StateObject private var links: ComputerLinks
    @StateObject private var lock: AppLock

    init() {
        // The group project.yml entitles the app to, filled in with the team that signed it.
        let group = Bundle.main.object(forInfoDictionaryKey: "OrdewellSharedKeychainGroup") as? String
        let keys = PhoneKeyStore(sharedAccessGroup: group)
        let store = ComputerStore.standard()
        _computers = StateObject(wrappedValue: store)
        _links = StateObject(wrappedValue: ComputerLinks(store: store, keys: keys))
        _lock = StateObject(wrappedValue: AppLock { gated, passed in
            // Off the main thread: the Keychain may wait for Face ID.
            try await Task.detached { try keys.setConnectionKeyGated(gated, authentication: passed) }.value
        })
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(computers)
                .environmentObject(links)
                .environmentObject(lock)
        }
    }
}

/// Where the app is: the computers list, one computer's sessions, a session, a pairing in progress, or the demo.
enum Route: Hashable {
    case computer(room: String)
    case computerDetails(room: String)
    case session(room: String, SessionRef, title: String)
    case newSession(room: String)
    case scan
    case typeCode
    /// A pairing link; `typed` when a typed code stood for it.
    case invite(String, typed: Bool = false)
    case demo
    case demoSession(String)
    case settings

    /// The computer it is of, if any.
    var room: String? {
        switch self {
        case .computer(let room), .computerDetails(let room), .session(let room, _, _), .newSession(let room): return room
        case .scan, .typeCode, .invite, .demo, .demoSession, .settings: return nil
        }
    }
}

struct RootView: View {
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var lock: AppLock
    @Environment(\.scenePhase) private var scenePhase
    @State private var path: [Route] = []
    @StateObject private var kept = ScreenKeeper<Route>()
    @StateObject private var drafts = SessionDrafts()
    @StateObject private var memory = SessionMemory()

    var body: some View {
        ZStack {
            // Taken away, not covered, while locked: a dialog would stay above a cover.
            if lock.isLocked { LockView() } else { screens }
            if lock.isCovered { CoverView() }
        }
        .onOpenURL { url in
            // An ordewell://pair link, from the Camera app or anywhere else: it only opens the question.
            path = [.invite(url.absoluteString)]
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .active:
                lock.appDidBecomeActive()
                Task { await lock.unlockOnReturn() }
            case .background: lock.appDidEnterBackground()
            default: lock.appDidBecomeInactive()
            }
            connect()
        }
        .onChange(of: path) { kept.keep(only: path) }
        // Started over from the lock screen: nothing of a forgotten computer stays open.
        .onChange(of: computers.computers) {
            if let gone = path.firstIndex(where: { route in route.room.map { paired($0) == nil } ?? false }) { path.removeSubrange(gone...) }
            drafts.keep(only: computers.computers.map(\.room))
            memory.keep(only: computers.computers.map(\.room))
        }
        .onChange(of: lock.isLocked) { _, locked in
            if locked { memory.lock() } else { memory.unlock() }
            connect()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in memory.empty() }
        .onChange(of: lock.isEnabled) { connect() }
        .task {
            for await _ in NetworkChanges.stream() { links.networkChanged() }
        }
    }

    /// Connected while the app is in front, Control Center over it included, and unlocked.
    private func connect() {
        links.setActive(scenePhase != .background && !lock.isLocked, authentication: lock.authentication)
    }

    private func paired(_ room: String) -> PairedComputer? {
        computers.computers.first { $0.room == room }
    }

    private var screens: some View {
        NavigationStack(path: $path) {
            ComputersView(path: $path)
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .computer(let room):
                        if let computer = paired(room) { SessionsView(computer: computer, channel: links.channel(to: computer), path: $path).id(room) }
                    case .computerDetails(let room): ComputerView(room: room, path: $path)
                    case .session(let room, let session, let title):
                        if let computer = paired(room) {
                            SessionScreen(computer: computer, session: session, title: title, channel: links.channel(to: computer), route: route, kept: kept, drafts: drafts, memory: memory, path: $path).id(session)
                        }
                    case .newSession(let room):
                        if let computer = paired(room) { NewSessionScreen(computer: computer, channel: links.channel(to: computer), kept: kept, drafts: drafts, memory: memory, path: $path) }
                    case .scan: ScannerView(path: $path)
                    case .typeCode: TypeCodeView(path: $path)
                    // A second link is a new question, not the first one's answer.
                    case .invite(let uri, let typed): InviteView(uri: uri, typed: typed, path: $path).id(uri)
                    case .demo: DemoSessionsView(path: $path)
                    case .demoSession(let id): DemoSessionView(sessionID: id)
                    case .settings: SettingsView(path: $path)
                    }
                }
        }
    }
}
