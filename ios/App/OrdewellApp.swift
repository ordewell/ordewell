import OrdewellKit
import SwiftUI

@main
struct OrdewellApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate
    @StateObject private var computers: ComputerStore
    @StateObject private var links: ComputerLinks
    @StateObject private var lock: AppLock
    @StateObject private var push: PushNotifications

    init() {
        // The group project.yml entitles the app to, filled in with the team that signed it.
        let group = Bundle.main.object(forInfoDictionaryKey: "OrdewellSharedKeychainGroup") as? String
        let keys = PhoneKeyStore(sharedAccessGroup: group)
        let store = ComputerStore.standard()
        let links = ComputerLinks(store: store, keys: keys)
        let lock = AppLock { gated, passed in
            // Off the main thread: the Keychain may wait for Face ID.
            try await Task.detached { try keys.setConnectionKeyGated(gated, authentication: passed, notices: .app) }.value
        }
        let push = PushNotifications(
            environment: PushBuild.environment, system: SystemPush.shared, store: .app, computers: store, endpoint: PushBuild.endpoint,
            hides: { lock.isEnabled }
        )
        links.attach(push)
        SystemPush.shared.isLive = { links.isLive(room: $0) }
        SystemPush.shared.tokenCame = { Task { await push.refresh() } }
        _computers = StateObject(wrappedValue: store)
        _links = StateObject(wrappedValue: links)
        _lock = StateObject(wrappedValue: lock)
        _push = StateObject(wrappedValue: push)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(computers)
                .environmentObject(links)
                .environmentObject(lock)
                .environmentObject(push)
                .environmentObject(SystemPush.shared)
        }
    }
}

/// Where the app is: the computers list, one computer's sessions, a session or a pairing in progress. The demo is a computer too.
enum Route: Hashable {
    case computer(room: String)
    case computerDetails(room: String)
    case session(room: String, SessionRef, title: String)
    case newSession(room: String)
    case scan
    case typeCode
    /// A pairing link; `typed` when a typed code stood for it.
    case invite(String, typed: Bool = false)
    case demoSettings
    case settings

    /// The computer it is of, if any.
    var room: String? {
        switch self {
        case .computer(let room), .computerDetails(let room), .session(let room, _, _), .newSession(let room): return room
        case .demoSettings: return DemoComputer.room
        case .scan, .typeCode, .invite, .settings: return nil
        }
    }
}

struct RootView: View {
    @EnvironmentObject private var computers: ComputerStore
    @EnvironmentObject private var links: ComputerLinks
    @EnvironmentObject private var lock: AppLock
    @EnvironmentObject private var push: PushNotifications
    @EnvironmentObject private var system: SystemPush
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
                Task { await push.refresh() }
            case .background: lock.appDidEnterBackground()
            default: lock.appDidBecomeInactive()
            }
            connect()
            noteCalm()
        }
        .onChange(of: path) {
            kept.keep(only: path)
            if !path.contains(where: { $0.room == DemoComputer.room }) { endDemo() }
            noteFront()
            noteCalm()
        }
        .onChange(of: system.tapped, initial: true) { openTapped() }
        // Started over from the lock screen: nothing of a forgotten computer stays open.
        .onChange(of: computers.computers) {
            if let gone = path.firstIndex(where: { route in route.room.map { paired($0) == nil } ?? false }) { path.removeSubrange(gone...) }
            drafts.keep(only: computers.computers.map(\.room))
            memory.keep(only: computers.computers.map(\.room))
        }
        .onChange(of: lock.isLocked) { _, locked in
            if locked { memory.lock() } else { memory.unlock() }
            connect()
            noteFront()
            noteCalm()
            openTapped()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in memory.empty() }
        .onChange(of: lock.isEnabled) {
            connect()
            push.lockChanged()
            if lock.isEnabled { system.removeShown() }
        }
        .task {
            for await _ in NetworkChanges.stream() { links.networkChanged() }
        }
    }

    /// Connected while the app is in front, Control Center over it included, and unlocked.
    private func connect() {
        links.setActive(scenePhase != .background && !lock.isLocked, authentication: lock.authentication)
    }

    /// Goes where a tapped notice leads, once the app is unlocked.
    private func openTapped() {
        guard !lock.isLocked, let target = system.tapped else { return }
        system.tapped = nil
        try? links.readComputers()
        guard paired(target.room) != nil else { return }
        guard let session = target.session else { return path = [.computer(room: target.room)] }
        // One already open stays as it is, with what was typed in it.
        if let at = path.lastIndex(where: { system.isOpen(target, on: $0) }) {
            path.removeSubrange((at + 1)...)
        } else {
            path = [.computer(room: target.room), .session(room: target.room, session, title: target.title)]
        }
        if target.waits { system.waiting = target }
    }

    private func noteFront() {
        system.front = lock.isLocked ? nil : path.last
        system.begun = system.begun.filter { room, _ in path.contains(.newSession(room: room)) }
    }

    /// The offer comes over a list alone: any other screen is something the person is in the middle of.
    private func noteCalm() {
        // Control Center over the app, or Face ID's prompt: neither brings the offer nor takes it away.
        guard scenePhase != .inactive || lock.isLocked else { return }
        let isList = switch path.last {
        case nil: true
        case .computer(let room): room != DemoComputer.room
        default: false
        }
        push.calmChanged(scenePhase == .active && !lock.isLocked && isList)
    }

    /// What was typed in it goes with it.
    private func endDemo() {
        links.endDemo()
        drafts.forget(room: DemoComputer.room)
        memory.forget(room: DemoComputer.room)
    }

    private func paired(_ room: String) -> PairedComputer? {
        room == DemoComputer.room ? links.demo?.computer : computers.computers.first { $0.room == room }
    }

    private var screens: some View {
        NavigationStack(path: $path) {
            ComputersView(path: $path)
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .computer(let room):
                        if let computer = paired(room) { SessionsView(computer: computer, channel: links.channel(to: computer), path: $path).id(ObjectIdentifier(links.channel(to: computer))) }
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
                    case .demoSettings:
                        if let demo = paired(DemoComputer.room) {
                            DemoSettingsView(computer: demo) {
                                endDemo()
                                path = [.demo]
                            }
                        }
                    case .settings: SettingsView(path: $path)
                    }
                }
        }
        // Gone with the screens while locked, which is no answer.
        .alert("Get notified?", isPresented: Binding(get: { push.offers }, set: { _ in })) {
            Button("Turn on") { push.answerOffer(turnsOn: true) }
            Button("Not now", role: .cancel) { push.answerOffer(turnsOn: false) }
        } message: {
            Text("Ordewell tells you when a run needs you or has ended.")
        }
    }
}
