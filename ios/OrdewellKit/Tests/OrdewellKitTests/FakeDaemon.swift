import Foundation
@testable import OrdewellKit

/// The computer's end of ADR-0090: records what the phone asks and answers it
/// with the test's words, or with nothing while `answers` returns nil.
final class FakeDaemon: @unchecked Sendable {
    struct Call: Equatable {
        var method: ChannelMethod
        var path: String
        var body: String
    }

    private let lock = NSRecursiveLock()
    private let contract: Int
    private let since: Int
    private var channel: PhoneChannel
    private var made: [Call] = []
    private var opened: [(id: UInt32, path: String)] = []
    private var closed: [UInt32] = []
    private var isDeaf = false
    private var started = 0
    private var held: [Data] = []
    var answers: (Call) -> (status: Int, body: String)? = { _ in (200, "{}") }
    /// The calls whose answer goes out one message at a time, as the test takes them with `nextPiece`.
    var holds: (Call) -> Bool = { _ in false }

    init(contract: Int = SessionRoutes.bundled.contract, since: Int = SessionRoutes.bundled.since) {
        self.contract = contract
        self.since = since
        channel = PhoneChannel(party: .computer, contract: contract, since: since)
    }

    var calls: [Call] { lock.withLock { made } }
    var streams: [String] { lock.withLock { opened.map(\.path) } }
    /// Streams the phone let go of.
    var letGo: Int { lock.withLock { closed.count } }
    /// How many sessions the phone has begun.
    var sessions: Int { lock.withLock { started } }
    /// Reads and says nothing: a daemon that hangs behind a link that stands.
    var deaf: Bool {
        get { lock.withLock { isDeaf } }
        set { lock.withLock { isDeaf = newValue } }
    }

    /// A phone's new session starts a channel of its own.
    func connected() {
        lock.withLock {
            channel = PhoneChannel(party: .computer, contract: contract, since: since)
            opened = []
            started += 1
        }
    }

    func receive(_ message: Data) -> [Data] {
        lock.withLock {
            guard !isDeaf else { return [] }
            var holding = false
            for event in channel.receive(message) {
                switch event {
                case .call(let id, let method, let path, let body):
                    let call = Call(method: method, path: path, body: String(decoding: body, as: UTF8.self))
                    made.append(call)
                    holding = holds(call)
                    if let (status, answer) = answers(call) { channel.answer(id, status: status, body: Data(answer.utf8)) }
                case .stream(let id, let path): opened.append((id, path))
                case .close(let id, _): closed.append(id)
                default: break
                }
            }
            guard holding else { return drain() }
            held += drain()
            return []
        }
    }

    /// How much of a held answer is still to go.
    var piecesHeld: Int { lock.withLock { held.count } }
    func nextPiece() -> [Data] { lock.withLock { held.isEmpty ? [] : [held.removeFirst()] } }

    /// A frame on the newest stream, as the messages to send for it.
    func frame(_ text: String) -> [Data] {
        lock.withLock {
            guard let id = opened.last?.id else { return [] }
            _ = channel.frame(id, Data(text.utf8))
            return drain()
        }
    }

    private func drain() -> [Data] {
        var out: [Data] = []
        while let message = channel.take() { out.append(message) }
        return out
    }
}

/// A phone paired with a computer whose daemon is a `FakeDaemon`.
@MainActor
struct PairedPhone {
    let computer: FakeComputer
    let relay: FakeRelay
    let daemon: FakeDaemon
    let sleeps = Sleeps()
    let links: ComputerLinks
    let paired: PairedComputer
    let channel: ComputerChannel
    private let phone: String

    init(daemon: FakeDaemon = FakeDaemon()) async throws {
        self.daemon = daemon
        computer = try FakeComputer()
        computer.daemon = daemon
        relay = FakeRelay(computer: computer)
        let keys = PhoneKeyStore(backend: MockKeychain(), sharedAccessGroup: nil)
        let store = ComputerStore(file: scratchFile("phone-\(UUID().uuidString)/computers.json"))
        let sleeps = sleeps
        links = ComputerLinks(store: store, keys: keys, sockets: relay, sleep: { try await sleeps.sleep($0, $1) })
        links.setActive(true)
        let invite = relay.showCode()
        paired = try await links.pair(invite, name: invite.name!, phoneName: "iPhone", gated: false)
        channel = links.channel(to: paired)
        phone = try keys.identity()!.relayKey.publicKey
    }

    func say(_ messages: [Data]) throws {
        for message in messages { try relay.say(message, to: phone) }
    }
}
