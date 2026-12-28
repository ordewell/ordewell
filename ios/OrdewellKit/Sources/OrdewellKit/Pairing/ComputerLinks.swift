// Every paired computer's link, and what the app does with them: pair, remove,
// start and stop with the app. The one place that holds the phone's keys, and
// only while the app is in front and unlocked.
import Foundation

@MainActor
public final class ComputerLinks: ObservableObject {
    public enum KeyProblem: Equatable, Sendable {
        /// The keys the computers know are gone. Only starting over helps.
        case lost
        /// The Keychain did not give them. Trying again may help.
        case unreadable
    }

    /// By room. A computer with no entry is `idle`.
    @Published public private(set) var states: [String: ComputerLink.State] = [:] {
        didSet { push?.connectedChanged(states.values.contains(.connected)) }
    }
    @Published public private(set) var keyProblem: KeyProblem?

    private let store: ComputerStore
    private let keys: PhoneKeyStore
    private let sockets: RelaySocketFactory
    private let backoff: ReconnectBackoff
    private let sleep: RelayConnection.Sleep
    private var links: [String: ComputerLink] = [:]
    /// By room, kept while links come and go: a screen holds on to its own.
    private var channels: [String: ComputerChannel] = [:]
    /// By room, kept while links come and go: opening the app again does not end a wait the relay asked for.
    private var rests: [String: RelayRest] = [:]
    private var identity: PhoneIdentity? {
        didSet { if identity?.relayKey.publicKey != oldValue?.relayKey.publicKey { push?.identityChanged(identity) } }
    }
    private var push: PushNotifications?
    private var demoing: DemoComputer?
    private var active = false
    private var authentication: DeviceAuthentication?
    private var loading: Task<Void, Never>?
    /// The room being paired again, whose own link must keep off: the relay
    /// holds one socket per phone, so the two would replace each other.
    private var pairingRoom: String?

    public init(
        store: ComputerStore, keys: PhoneKeyStore, sockets: RelaySocketFactory = URLSessionRelaySockets(),
        backoff: ReconnectBackoff = ReconnectBackoff(), sleep: @escaping RelayConnection.Sleep = RelayConnection.realSleep
    ) {
        self.store = store
        self.keys = keys
        self.sockets = sockets
        self.backoff = backoff
        self.sleep = sleep
    }

    /// Notifications, which need the phone's keys and each computer's channel.
    public func attach(_ push: PushNotifications) {
        self.push = push
        push.attach { [weak self] room in self?.store.computers.first { $0.room == room }.flatMap { self?.channel(to: $0) } }
        if let identity { push.identityChanged(identity) }
    }

    /// The demo's computer, begun the first time it is asked for: it looks connected to every screen, and has no link.
    public var demo: DemoComputer? {
        if demoing == nil { demoing = (try? DemoRecording.bundled()).map { DemoComputer($0) } }
        return demoing
    }

    /// Ends the demo, with everything done in it. The next one starts from the beginning.
    public func endDemo() {
        demoing?.end()
        demoing = nil
    }

    public func state(of computer: PairedComputer) -> ComputerLink.State {
        if computer.room == DemoComputer.room { return .connected }
        if computer.removedAt != nil { return .removed }
        return states[computer.room] ?? .idle
    }

    public func link(to computer: PairedComputer) -> ComputerLink? { links[computer.room] }

    /// The computer's calls and streams (ADR-0090), opened with its link from the first time a screen asks.
    public func channel(to computer: PairedComputer) -> ComputerChannel {
        if computer.room == DemoComputer.room, let demo { return demo.channel }
        if let channel = channels[computer.room] { return channel }
        let channel = ComputerChannel(sleep: sleep)
        channels[computer.room] = channel
        if let link = links[computer.room] { channel.linkChanged(link, link.state) }
        return channel
    }

    /// Whether a screen of the computer hears what happens there now.
    public func isLive(room: String) -> Bool { channels[room]?.state == .open }

    /// Connects while the app is in front and unlocked, and holds neither a
    /// socket nor a key otherwise. `authentication` is the check that unlocked it.
    public func setActive(_ active: Bool, authentication: DeviceAuthentication? = nil) {
        self.authentication = authentication
        try? readComputers()
        guard active != self.active else { return }
        self.active = active
        if active {
            connectAll()
        } else {
            loading?.cancel()
            loading = nil
            for link in links.values { link.setForeground(false) }
            links = [:]
            states = [:]
            identity = nil
        }
    }

    /// Reads the list of computers if it could not be read when the app started, and connects to those on it.
    public func readComputers() throws {
        guard store.isUnread else { return }
        try store.readIfUnread()
        connectAll()
    }

    public func networkChanged() {
        for link in links.values { link.networkChanged() }
    }

    /// Tries again now: one computer, one that removed this phone included.
    public func retry(_ computer: PairedComputer) {
        try? store.setRemoved(room: computer.room, at: nil)
        rests[computer.room]?.end()
        if let link = links[computer.room] { link.retry() } else { connectAll() }
    }

    /// Reads the keys again after `keyProblem`.
    public func retryKeys() {
        connectAll()
    }

    /// Pairs with the computer that showed `invite`, saves it under `name` and connects to it.
    @discardableResult
    public func pair(_ invite: PairingInvite, name: String, phoneName: String, gated: Bool) async throws -> PairedComputer {
        // Ahead of the pairing: one that could not be saved would use the code up.
        try readComputers()
        // A computer makes both its keys once, together.
        if store.computers.contains(where: { $0.room == invite.room && $0.noise != invite.noise }) { throw PairingError.imposter }
        let identity = try await identityForPairing(gated: gated)
        pairingRoom = invite.room
        drop(room: invite.room)
        defer {
            pairingRoom = nil
            if active { connectAll() }
        }
        let computer = try await PhonePairing.pair(
            invite: invite, name: name, identity: identity, phoneName: phoneName, sockets: sockets, sleep: sleep
        )
        try store.add(computer)
        // The relay just let this phone in.
        rests[computer.room] = nil
        keyProblem = nil
        pairingRoom = nil
        if active {
            self.identity = identity
            connect(computer, identity: identity, pairing: invite.pairing)
        }
        return computer
    }

    /// Forgets the computer on this phone. The computer still lists the phone until it is removed there.
    public func remove(_ computer: PairedComputer) throws {
        try store.remove(room: computer.room)
        drop(room: computer.room)
        channels[computer.room] = nil
        rests[computer.room] = nil
    }

    /// Forgets every computer and this phone's keys: the way on once the keys are lost.
    public func startOver(lock: AppLock) async throws {
        try readComputers()
        await push?.takeBackAll()
        try keys.deleteIdentity()
        try push?.forgetAll()
        for computer in store.computers { try remove(computer) }
        identity = nil
        keyProblem = nil
        lock.reset()
    }

    private func identityForPairing(gated: Bool) async throws -> PhoneIdentity {
        if let identity { return identity }
        let keys = keys, authentication = authentication
        // Paired computers know keys this phone had. With none stored it would
        // make new ones, and look to them like a phone they never met.
        let first = store.computers.isEmpty
        do {
            return try await Task.detached {
                if first {
                    let identity = try keys.loadOrCreateIdentity(gated: gated, authentication: authentication)
                    // Keys outlive a deleted app and its settings: store them as this install says.
                    try keys.setConnectionKeyGated(gated, authentication: authentication)
                    return identity
                }
                guard let identity = try keys.identity(authentication: authentication) else { throw KeyStoreError.lost }
                return identity
            }.value
        } catch {
            keyProblem = Self.problem(error)
            throw error
        }
    }

    private func connectAll() {
        // With no computer left, a credential may still be to take back.
        guard active, !store.isUnread, !store.computers.isEmpty || push?.owes == true else { return }
        if let identity {
            for computer in store.computers { connect(computer, identity: identity) }
            return
        }
        guard loading == nil else { return }
        // Face ID is not asked for what a deleted app left behind: the next pairing reads the keys anyway.
        let keys = keys, authentication = authentication ?? (store.computers.isEmpty ? .silent : nil)
        loading = Task {
            // Off the main thread: the Keychain may wait for Face ID.
            let read = await Task.detached { Result { try keys.identity(authentication: authentication) } }.value
            if Task.isCancelled { return }
            loading = nil
            switch read {
            case .success(let found?):
                keyProblem = nil
                identity = found
                connectAll()
            // Keys no computer knows are no problem to anyone.
            case .success(nil), .failure:
                guard !store.computers.isEmpty else { return }
                if case .failure(let error) = read { keyProblem = Self.problem(error) } else { keyProblem = .lost }
            }
        }
    }

    private static func problem(_ error: Error) -> KeyProblem {
        switch error {
        case KeyStoreError.lost, KeyStoreError.damaged: return .lost
        default: return .unreadable
        }
    }

    private func connect(_ computer: PairedComputer, identity: PhoneIdentity, pairing: String? = nil) {
        let room = computer.room
        guard links[room] == nil, room != pairingRoom, computer.removedAt == nil else { return }
        let rest = rests[room] ?? RelayRest()
        rests[room] = rest
        guard let link = try? ComputerLink(
            computer: computer, identity: identity, pairing: pairing, sockets: sockets, backoff: backoff, rest: rest, sleep: sleep
        ) else { return }
        links[room] = link
        link.onState = { [weak self, weak link] state in
            guard let self, let link, links[room] === link else { return }
            states[room] = state
            channels[room]?.linkChanged(link, state)
            if state == .removed { try? store.setRemoved(room: room, at: Date()) }
        }
        link.setForeground(true)
    }

    private func drop(room: String) {
        let link = links.removeValue(forKey: room)
        states[room] = nil
        link?.setForeground(false)
        channels[room]?.linkChanged(nil, .idle)
    }
}
