import CryptoKit
import Foundation
@testable import OrdewellKit

/// A computer as ADR-0088 has the daemon behave, on the shared vectors' test
/// keys: one pending pairing, a phone listed only once its confirmation
/// decrypts, and nothing acted on before a phone's first transport frame. It
/// reads DATA payloads and answers with the frames it would put on its own
/// relay socket, so it sits behind the in-memory relay below or the real one.
final class FakeComputer: @unchecked Sendable {
    let room: String
    let relayKey: RelayKey
    private let noise: Data
    private let noisePublic: String
    private let lock = NSRecursiveLock()
    private var pending: (id: String, secret: Data)?
    private var pairings: [String: (id: String, session: NoiseSession)] = [:]
    private var sessions: [String: NoiseSession] = [:]
    private var phones: [String: (name: String, noise: Data)] = [:]
    private var inbox: [Data] = []
    private var isSilent = false
    private var unread = 0
    /// Speaks the channel on each session, when a test sets it.
    var daemon: FakeDaemon?

    init() throws {
        struct File: Decodable { let keys: WireKeys }
        let keys = try Fixtures.load(File.self, "protocol/vectors/wire.json").keys
        room = keys.computerRelay.public
        relayKey = try RelayKey(seed: Base64URL.decode(keys.computerRelay.private)!)
        noise = Base64URL.decode(keys.computerNoise.private)!
        noisePublic = keys.computerNoise.public
    }

    /// The phones it lists, by relay key.
    var listed: [String: String] { lock.withLock { phones.mapValues(\.name) } }
    /// The phones it counts as connected: a transport frame of theirs decrypted.
    var confirmed: [String] { lock.withLock { sessions.filter(\.value.peerConfirmed).map(\.key) } }
    /// Whole messages phones sent it.
    var messages: [Data] { lock.withLock { inbox } }
    /// On, it reads and says nothing, as a hung daemon would.
    var silent: Bool {
        get { lock.withLock { isSilent } }
        set { lock.withLock { isSilent = newValue } }
    }

    /// Messages it read and said nothing to.
    var unanswered: Int { lock.withLock { unread } }

    /// Shows a pairing code, which replaces the last.
    func showCode(relay: String = PairingInvite.officialRelay, name: String? = "Alex’s Mac Studio") -> PairingInvite {
        let id = Data((0..<16).map { _ in UInt8.random(in: .min ... .max) })
        let secret = Data((0..<32).map { _ in UInt8.random(in: .min ... .max) })
        lock.withLock { pending = (Base64URL.encode(id), secret) }
        return PairingInvite(
            relay: relay, room: room, noise: noisePublic, pairing: Base64URL.encode(id), secret: Base64URL.encode(secret),
            expires: Int(Date().timeIntervalSince1970) + RelayLimits.pairingTTLSeconds, name: name
        )
    }

    /// *Remove*: the phone is no longer listed and its session is gone.
    func remove(_ phone: String) -> [RelayFrame] {
        lock.withLock {
            phones[phone] = nil
            sessions[phone] = nil
        }
        return [.control(.revoke(phone: phone))]
    }

    /// A phone's socket, or the computer's own, is new.
    func forgetSessions(of phone: String? = nil) {
        lock.withLock {
            if let phone { sessions[phone] = nil } else { sessions = [:] }
        }
    }

    func say(_ message: Data, to phone: String) throws -> [RelayFrame] {
        try lock.withLock {
            try sessions[phone]?.send(message).map { .data(peer: phone, payload: $0) } ?? []
        }
    }

    func receive(_ payload: Data, from phone: String) -> [RelayFrame] {
        lock.withLock {
            let reply = isSilent ? [] : (try? answer(payload, from: phone)) ?? []
            if reply.isEmpty { unread += 1 }
            return reply
        }
    }

    private func answer(_ payload: Data, from phone: String) throws -> [RelayFrame] {
        if let (id, session) = pairings.removeValue(forKey: phone) {
            guard let message = try session.receive(payload),
                  case .object(let members) = try JSONReader.parse(String(decoding: message, as: UTF8.self)).get(),
                  members["v"] == .number(1), let name = members["name"]?.string else { return [] }
            phones[phone] = (name, session.remoteStatic!)
            return [.control(.allow(phone: phone)), .control(.pairingClose(pairing: id))]
        }
        if let session = sessions[phone] {
            guard let message = try session.receive(payload) else { return [] }
            inbox.append(message)
            return try (daemon?.receive(message) ?? []).flatMap { try session.send($0).map { .data(peer: phone, payload: $0) } }
        }
        if phones[phone] == nil || pending != nil, let (id, secret) = pending,
           let reply = try? respond(.pair, payload, phone: phone, bound: Base64URL.decode(id)!, psks: [secret]) {
            pending = nil
            pairings[phone] = (id, reply.session)
            return [.data(peer: phone, payload: reply.message)]
        }
        guard let listed = phones[phone] else { return [] }
        let reply = try respond(.connect, payload, phone: phone, bound: Base64URL.decode(phone)!, psks: [])
        guard reply.session.remoteStatic == listed.noise else { return [] }
        sessions[phone] = reply.session
        daemon?.connected()
        return [.data(peer: phone, payload: reply.message)]
    }

    private func respond(
        _ use: NoiseUse, _ message: Data, phone: String, bound: Data, psks: [Data]
    ) throws -> (message: Data, session: NoiseSession) {
        let state = try HandshakeState(
            protocolName: use.protocolName, initiator: false,
            prologue: try noisePrologue(use, room: Base64URL.decode(room)!, bound: bound), staticKey: noise, psks: psks
        )
        guard try state.readMessage(message) == Base64URL.decode(phone)! else { throw NoiseError(.state, "another relay key") }
        let reply = try state.writeMessage(Data())
        return (reply, NoiseSession(try state.finish()))
    }
}

/// One computer's room, in memory, as relay/src/room.ts runs it.
final class FakeRelay: RelaySocketFactory, @unchecked Sendable {
    let computer: FakeComputer
    private let lock = NSRecursiveLock()
    private var allowed: Set<String> = []
    private var pairing: String?
    private var online = true
    private var up = true
    private var refusal: RelayConnectionError?
    private var opened: [FakeSocket] = []
    private var phones: [String: FakeSocket] = [:]

    init(computer: FakeComputer) {
        self.computer = computer
    }

    var sockets: [FakeSocket] { lock.withLock { opened } }

    func showCode(name: String? = "Alex’s Mac Studio") -> PairingInvite {
        let invite = computer.showCode(name: name)
        lock.withLock { pairing = invite.pairing }
        return invite
    }

    /// The computer's daemon stops, or comes back with a new connection.
    func setComputerOnline(_ value: Bool) {
        lock.withLock {
            online = value
            computer.forgetSessions()
            for socket in phones.values { socket.deliver(presence(value)) }
        }
    }

    /// Every connect is refused with this, while it is set.
    func refuseAll(with refusal: RelayConnectionError?) {
        lock.withLock {
            self.refusal = refusal
            if refusal != nil { dropSockets() }
        }
    }

    /// The relay goes away with every socket, or comes back.
    func setUp(_ value: Bool) {
        lock.withLock {
            up = value
            if !value { dropSockets() }
        }
    }

    /// The network drops every phone's socket.
    func dropSockets() {
        lock.withLock {
            for socket in phones.values { socket.fail(URLError(.networkConnectionLost)) }
            phones = [:]
        }
    }

    func remove(_ phone: String) {
        lock.withLock { for frame in computer.remove(phone) { fromComputer(frame) } }
    }

    func say(_ message: Data, to phone: String) throws {
        try lock.withLock { for frame in try computer.say(message, to: phone) { fromComputer(frame) } }
    }

    func open(_ request: URLRequest) -> RelaySocket {
        lock.withLock {
            let socket = FakeSocket(request: request)
            opened.append(socket)
            guard up else {
                socket.refuse(URLError(.cannotConnectToHost))
                return socket
            }
            if let refusal {
                socket.refuse(refusal)
                return socket
            }
            guard let header = request.value(forHTTPHeaderField: RelayAuth.header), let auth = try? RelayAuth.decode(header).get(),
                  let key = try? Curve25519.Signing.PublicKey(rawRepresentation: Base64URL.decode(auth.key)!),
                  key.isValidSignature(Base64URL.decode(auth.sig)!, for: Data(auth.signingString(host: request.url!.host()!).utf8)) else {
                socket.refuse(RelayConnectionError.refused(status: 401))
                return socket
            }
            guard allowed.contains(auth.key) || (pairing != nil && auth.pairing == pairing) else {
                socket.refuse(RelayConnectionError.refused(status: 403))
                return socket
            }
            phones[auth.key]?.end(code: RelayClose.replaced)
            phones[auth.key] = socket
            computer.forgetSessions(of: auth.key)
            socket.onSend = { [weak self, weak socket] in
                guard let self, let socket else { return }
                fromPhone($0, key: auth.key, on: socket)
            }
            socket.deliver(presence(online))
            socket.accept()
            return socket
        }
    }

    private func fromPhone(_ bytes: Data, key: String, on socket: FakeSocket) {
        lock.withLock {
            guard phones[key] === socket else { return }
            guard case .success(.data(computer.room, let payload)) = RelayFrame.decode(bytes, from: .phone) else {
                return socket.end(code: RelayClose.badFrame)
            }
            guard online else {
                return socket.deliver(try! RelayFrame.control(.error(code: "computer-offline", detail: nil)).encoded())
            }
            for frame in computer.receive(payload, from: key) { fromComputer(frame) }
        }
    }

    private func fromComputer(_ frame: RelayFrame) {
        switch frame {
        case .data(let phone, let payload):
            phones[phone]?.deliver(try! RelayFrame.data(peer: computer.room, payload: payload).encoded())
        case .control(.allow(let phone)): allowed.insert(phone)
        case .control(.revoke(let phone)):
            allowed.remove(phone)
            phones.removeValue(forKey: phone)?.end(code: RelayClose.revoked)
        case .control(.pairingClose): pairing = nil
        default: break
        }
    }

    private func presence(_ online: Bool) -> Data {
        try! RelayFrame.control(.presence(peer: computer.room, online: online)).encoded()
    }
}

/// A phone's socket: what the test or the fake relay delivers comes out of
/// `receive`, which otherwise waits until the socket fails or closes.
final class FakeSocket: RelaySocket, @unchecked Sendable {
    let request: URLRequest
    var onSend: ((Data) -> Void)?
    private let failPings: Bool
    private let lock = NSLock()
    private var upgrade: Result<Void, Error>?
    private var upgrading: CheckedContinuation<Void, Error>?
    private var inbox: [Data] = []
    private var pending: CheckedContinuation<Data, Error>?
    private var failure: Error?
    private var closedCode: Int?
    private var pingCount = 0
    private var sentFrames: [Data] = []
    private var holds = false
    private var held: [CheckedContinuation<Void, Never>] = []

    init(request: URLRequest, failPings: Bool = false) {
        self.request = request
        self.failPings = failPings
    }

    /// The code this side closed it with.
    var closedWith: Int? { lock.withLock { closedCode } }
    var pings: Int { lock.withLock { pingCount } }
    var sent: [Data] { lock.withLock { sentFrames } }
    var auth: RelayAuth? { request.value(forHTTPHeaderField: RelayAuth.header).flatMap { try? RelayAuth.decode($0).get() } }

    func accept() { answerUpgrade(.success(())) }
    func refuse(_ error: Error) { answerUpgrade(.failure(error)) }

    func opened() async throws {
        try await withCheckedThrowingContinuation { continuation in
            let ready = lock.withLock { () -> Result<Void, Error>? in
                if upgrade == nil { upgrading = continuation }
                return upgrade
            }
            if let ready { continuation.resume(with: ready) }
        }
    }

    func send(_ frame: Data) async throws {
        try lock.withLock {
            if let failure { throw failure }
            sentFrames.append(frame)
        }
        await withCheckedContinuation { continuation in
            let goes = lock.withLock {
                if holds { held.append(continuation) }
                return !holds
            }
            if goes { continuation.resume() }
        }
        onSend?(frame)
    }

    /// Frames that wait for `release`, as on a slow network.
    var holding: Int { lock.withLock { held.count } }
    func hold() { lock.withLock { holds = true } }
    func release() {
        let waiting = lock.withLock {
            holds = false
            defer { held = [] }
            return held
        }
        for one in waiting { one.resume() }
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            lock.withLock {
                if !inbox.isEmpty {
                    continuation.resume(returning: inbox.removeFirst())
                } else if let failure {
                    continuation.resume(throwing: failure)
                } else {
                    pending = continuation
                }
            }
        }
    }

    func ping() async throws {
        lock.withLock { pingCount += 1 }
        if failPings { throw RelayConnectionError.closed(code: RelayClose.goingAway) }
    }

    func close(code: Int) {
        lock.withLock { closedCode = closedCode ?? code }
        fail(RelayConnectionError.closed(code: code))
    }

    /// The relay sends a frame.
    func deliver(_ frame: Data) {
        let waiting = lock.withLock { () -> CheckedContinuation<Data, Error>? in
            if pending == nil { inbox.append(frame) }
            defer { pending = nil }
            return pending
        }
        waiting?.resume(returning: frame)
    }

    /// The relay closes the socket.
    func end(code: Int) { fail(RelayConnectionError.closed(code: code)) }

    /// The network drops the socket.
    func fail(_ error: Error) {
        let waiting = lock.withLock { () -> CheckedContinuation<Data, Error>? in
            failure = failure ?? error
            defer { pending = nil }
            return pending
        }
        waiting?.resume(throwing: error)
        answerUpgrade(.failure(error))
    }

    private func answerUpgrade(_ result: Result<Void, Error>) {
        let waiting = lock.withLock { () -> CheckedContinuation<Void, Error>? in
            guard upgrade == nil else { return nil }
            upgrade = result
            defer { upgrading = nil }
            return upgrading
        }
        waiting?.resume(with: result)
    }
}

/// A sleep that returns at once for reconnects and records each delay, lets
/// `pingRounds` ping intervals pass, and never reaches a deadline unless told to.
actor Sleeps {
    private(set) var reconnectDelays: [Double] = []
    private var pingRounds: Int
    private var deadlines: Int
    /// What passes a deadline while it is set, and how much of it has.
    private var unanswered: (@Sendable () -> Int)?
    private var passed = 0

    /// A wait the relay asked for goes on for good, where a usual one passes at once.
    private let holdsRests: Bool

    init(pingRounds: Int = 0, deadlines: Int = 0, holdsRests: Bool = false) {
        self.holdsRests = holdsRests
        self.pingRounds = pingRounds
        self.deadlines = deadlines
    }

    /// From now on one deadline passes for each message the computer leaves unanswered, by `unanswered`'s
    /// count, and none before: a relay slow to answer is never what a deadline ends here.
    func passDeadlines(for unanswered: @escaping @Sendable () -> Int) {
        self.unanswered = unanswered
        passed = unanswered()
    }

    func holdDeadlines() { unanswered = nil }

    func sleep(_ seconds: Double, _ reason: RelayConnection.SleepReason) async throws {
        switch reason {
        case .reconnect:
            reconnectDelays.append(seconds)
            if holdsRests, seconds > 45 { break }
            // Room for the test to look, and for a relay that is down to come back.
            try await Task.sleep(for: .milliseconds(2))
            return
        case .ping where pingRounds > 0:
            pingRounds -= 1
            return
        case .deadline where deadlines > 0:
            deadlines -= 1
            try await Task.sleep(for: .milliseconds(20))
            return
        case .deadline:
            while let unanswered {
                if unanswered() > passed {
                    passed += 1
                    return
                }
                try await Task.sleep(for: .milliseconds(2))
            }
        case .ping:
            break
        }
        try await Task.sleep(for: .seconds(3600))
    }
}

/// A keychain in memory that records how each item was stored.
final class MockKeychain: KeychainBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [String: (item: KeychainItem, data: Data)] = [:]
    private var deleted: [String] = []
    private var refusesGated = false
    private var refused: Set<String> = []
    private var silently = false
    /// Whether it was read in a way that shows the person nothing.
    var askedSilently: Bool { lock.withLock { silently } }

    var items: [String: (item: KeychainItem, data: Data)] { lock.withLock { stored } }
    var deletes: [String] { lock.withLock { deleted } }
    /// Every write of these accounts fails, and leaves what was there.
    func refuseWrites(of accounts: Set<String>) { lock.withLock { refused = accounts } }
    func refuseGatedWrites() { lock.withLock { refusesGated = true } }

    func write(_ data: Data, as item: KeychainItem) throws {
        try lock.withLock {
            if refused.contains(item.account) { throw KeyStoreError.keychain(-34018) }
            // As the system one: it deletes, then adds.
            stored[item.account] = nil
            if refusesGated && item.requiresBiometry { throw KeyStoreError.keychain(-25293) }
            stored[item.account] = (item, data)
        }
    }

    func read(_ item: KeychainItem, authentication: DeviceAuthentication?) throws -> Data? {
        lock.withLock {
            if authentication?.isSilent == true { silently = true }
            guard let found = stored[item.account], found.item.accessGroup == item.accessGroup else { return nil }
            return found.data
        }
    }

    func delete(_ item: KeychainItem) throws {
        lock.withLock {
            deleted.append(item.account)
            stored[item.account] = nil
        }
    }

    /// What iOS does to a Face ID-gated item when a face is added.
    func enrolAnotherFace() {
        lock.withLock { stored = stored.filter { !$0.value.item.requiresBiometry } }
    }
}

/// Waits for `condition` on a machine that may be busy; returns whether it came true.
@MainActor @discardableResult
func waitUntil(_ condition: @MainActor () async -> Bool) async -> Bool {
    for _ in 0..<2000 {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return false
}
